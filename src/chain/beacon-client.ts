import { ssz, type fulu } from '@lodestar/types';
import { z } from 'zod';
import { BEACON, type BeaconSnapshot, type BeaconValidator, type Hex } from '../report/types.ts';
import { describeError } from './errors.ts';
import { toHex } from './hex.ts';

/** The only fork this version can decode and has the penalty formula for. */
const SUPPORTED_FORK = 'fulu';
/** Limit for walking over empty slots. All members need the same value. */
const MAX_EMPTY_SLOTS = 900;
const JSON_TIMEOUT_MS = 10_000;
const STATE_TIMEOUT_MS = 120_000;
const HTTP_NOT_FOUND = 404;
const MS_PER_SECOND = 1_000;

const unsigned = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .refine(Number.isSafeInteger, 'is too large');
const root = z.string().regex(/^0x[0-9a-f]{64}$/);

const genesisResponse = z.object({ data: z.object({ genesis_time: unsigned }) });
const specResponse = z.object({ data: z.record(z.string(), z.unknown()) });
const syncingResponse = z.object({
  data: z.object({
    is_syncing: z.boolean(),
    is_optimistic: z.boolean(),
    el_offline: z.boolean(),
  }),
});
// `false` only: an optimistic node has not checked the execution payloads yet.
const verified = z.literal(false, 'the beacon node has not verified this block yet');
const finalityResponse = z.object({
  execution_optimistic: verified,
  data: z.object({ finalized: z.object({ epoch: unsigned }) }),
});
const headerResponse = z.object({
  execution_optimistic: verified,
  data: z.object({
    root,
    canonical: z.literal(true),
    header: z.object({
      message: z.object({ slot: unsigned, parent_root: root, state_root: root }),
    }),
  }),
});

interface Header {
  root: string;
  slot: number;
  parentRoot: string;
  stateRoot: string;
}

/** The chain runs rules this version does not know. Only a new release helps. */
export class UnsupportedForkError extends Error {}

export interface FinalizedState {
  beacon: BeaconSnapshot;
  /** The execution block to read the pools at. */
  executionBlockHash: Hex;
}

/** Reads one beacon node. Errors name the request path, never the node's URL. */
export class BeaconClient {
  readonly #baseUrl: string;

  constructor(baseUrl: string) {
    this.#baseUrl = baseUrl;
  }

  async genesisTime(): Promise<number> {
    const { data } = await this.#getJson('/eth/v1/beacon/genesis', genesisResponse);
    return data.genesis_time;
  }

  /** The node's chain settings, as in the consensus specs' config and preset files. */
  async spec(): Promise<Record<string, unknown>> {
    return (await this.#getJson('/eth/v1/config/spec', specResponse)).data;
  }

  async secondsPerSlot(): Promise<number> {
    const spec = await this.spec();
    // Newer clients only have the value in milliseconds.
    const seconds =
      spec['SLOT_DURATION_MS'] === undefined
        ? Number(spec['SECONDS_PER_SLOT'])
        : Number(spec['SLOT_DURATION_MS']) / MS_PER_SECOND;
    if (!Number.isSafeInteger(seconds) || seconds <= 0) {
      throw new Error('beacon node: no slot length in whole seconds in the chain settings');
    }
    return seconds;
  }

  async isReady(): Promise<boolean> {
    const { data } = await this.#getJson('/eth/v1/node/syncing', syncingResponse);
    return !data.is_syncing && !data.is_optimistic && !data.el_offline;
  }

  /** The last slot that can no longer change. */
  async finalizedSlot(): Promise<number> {
    const path = '/eth/v1/beacon/states/head/finality_checkpoints';
    const { data } = await this.#getJson(path, finalityResponse);
    return data.finalized.epoch * Number(BEACON.SLOTS_PER_EPOCH);
  }

  /**
   * Loads the state a report for `refSlot` describes (spec 5.8 rule 1) and checks it against the
   * state root in the block header.
   */
  async snapshot(refSlot: number): Promise<FinalizedState> {
    const finalized = await this.finalizedSlot();
    if (refSlot > finalized) {
      throw new Error(
        `slot ${String(refSlot)} is not final, the last final slot is ${String(finalized)}`,
      );
    }
    const header = await this.#headerAtOrBefore(refSlot);
    // By the block's own slot: for an empty slot the node would return a later state.
    const state = await this.#state(header.slot);
    // Hashing the decoded value also catches a number that decoding could not represent exactly.
    const actualRoot = toHex(ssz.fulu.BeaconState.hashTreeRoot(state));
    if (actualRoot !== header.stateRoot) {
      throw new Error(
        `state root mismatch at slot ${String(header.slot)}: block has ${header.stateRoot}, state has ${actualRoot}`,
      );
    }
    return {
      beacon: toSnapshot(state),
      executionBlockHash: toHex(state.latestExecutionPayloadHeader.blockHash),
    };
  }

  async #headerAtOrBefore(refSlot: number): Promise<Header> {
    const header = await this.#findHeader(refSlot, -1);
    if (header.slot === refSlot) return header;
    // A block missing from the node's history looks like an empty slot. The next block shows which.
    const next = await this.#findHeader(refSlot + 1, 1);
    if (next.parentRoot !== header.root) {
      throw new Error(
        `the beacon node lacks blocks between slots ${String(header.slot)} and ${String(next.slot)}`,
      );
    }
    return header;
  }

  async #findHeader(start: number, step: 1 | -1): Promise<Header> {
    for (let i = 0; i <= MAX_EMPTY_SLOTS && start + i * step >= 0; i++) {
      const header = await this.#header(start + i * step);
      if (header) return header;
    }
    throw new Error(`no block within ${String(MAX_EMPTY_SLOTS)} slots of slot ${String(start)}`);
  }

  async #header(slot: number): Promise<Header | null> {
    const path = `/eth/v1/beacon/headers/${String(slot)}`;
    const response = await this.#request(path, 'application/json', JSON_TIMEOUT_MS);
    if (response.status === HTTP_NOT_FOUND) return null;
    const { data } = await parseJson(path, response, headerResponse);
    const { message } = data.header;
    if (message.slot !== slot) {
      throw new Error(`beacon node: ${path} returned slot ${String(message.slot)}`);
    }
    return {
      root: data.root,
      slot,
      parentRoot: message.parent_root,
      stateRoot: message.state_root,
    };
  }

  async #state(slot: number): Promise<fulu.BeaconState> {
    const path = `/eth/v2/debug/beacon/states/${String(slot)}`;
    const response = await this.#request(path, 'application/octet-stream', STATE_TIMEOUT_MS);
    if (!response.ok) throw statusError(path, response);
    const fork = response.headers.get('eth-consensus-version');
    if (fork !== SUPPORTED_FORK) {
      throw new UnsupportedForkError(
        `unsupported fork ${String(fork)} at slot ${String(slot)}, expected ${SUPPORTED_FORK}`,
      );
    }
    try {
      return ssz.fulu.BeaconState.deserialize(new Uint8Array(await response.arrayBuffer()));
    } catch (error) {
      throw new Error(`beacon node: ${path}: cannot decode the state`, { cause: error });
    }
  }

  async #getJson<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    return parseJson(path, await this.#request(path, 'application/json', JSON_TIMEOUT_MS), schema);
  }

  async #request(path: string, accept: string, timeoutMs: number): Promise<Response> {
    // No `cause`: the original error can contain the node's URL.
    return fetch(this.#baseUrl + path, {
      headers: { accept },
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((error: unknown) => {
      throw new Error(`beacon node: ${path}: ${describeError(error)}`);
    });
  }
}

/** Lodestar decodes epochs as numbers, with `Infinity` for `FAR_FUTURE_EPOCH`. */
function toEpoch(epoch: number): bigint {
  return epoch === Infinity ? BEACON.FAR_FUTURE_EPOCH : BigInt(epoch);
}

function toSnapshot(state: fulu.BeaconState): BeaconSnapshot {
  const validators = new Map<Hex, BeaconValidator>();
  for (const [index, validator] of state.validators.entries()) {
    const balance = state.balances[index];
    if (balance === undefined) throw new Error(`validator ${String(index)} has no balance`);
    validators.set(toHex(validator.pubkey), {
      withdrawalCredentials: toHex(validator.withdrawalCredentials),
      balanceGwei: BigInt(balance),
      effectiveBalanceGwei: BigInt(validator.effectiveBalance),
      slashed: validator.slashed,
      activationEpoch: toEpoch(validator.activationEpoch),
      exitEpoch: toEpoch(validator.exitEpoch),
      withdrawableEpoch: toEpoch(validator.withdrawableEpoch),
    });
  }
  return {
    blockSlot: BigInt(state.slot),
    timestamp: BigInt(state.latestExecutionPayloadHeader.timestamp),
    validators,
    slashingsGwei: Array.from(state.slashings, BigInt),
    pendingDeposits: state.pendingDeposits.map((deposit) => ({
      pubkey: toHex(deposit.pubkey),
      withdrawalCredentials: toHex(deposit.withdrawalCredentials),
      amountGwei: BigInt(deposit.amount),
      slot: BigInt(deposit.slot),
    })),
  };
}

function statusError(path: string, response: Response): Error {
  return new Error(`beacon node: ${path}: HTTP ${String(response.status)}`);
}

async function parseJson<T>(path: string, response: Response, schema: z.ZodType<T>): Promise<T> {
  if (!response.ok) throw statusError(path, response);
  const result = schema.safeParse(await response.json());
  if (!result.success) {
    const problems = result.error.issues.map(
      (issue) => `${issue.path.join('.')}: ${issue.message}`,
    );
    throw new Error(`beacon node: ${path}: unexpected response: ${problems.join('; ')}`);
  }
  return result.data;
}
