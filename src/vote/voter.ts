import { FetchRequest, Interface, isError, JsonRpcProvider, Network, type Wallet } from 'ethers';
import { z } from 'zod';
import { oracleCommitteeAbi } from '../abi/oracle-committee.ts';
import { poolInterface, readCommittee } from '../chain/contracts.ts';
import { ExecutionClient } from '../chain/execution-client.ts';
import { hexSchema } from '../chain/hex.ts';
import type { OracleReport } from '../report/build.ts';
import type { Hex } from '../report/types.ts';
import { guard, Sender, type SendTiming } from './sender.ts';

const REQUEST_TIMEOUT_MS = 30_000;
/** Ten slots of 6 seconds before a vote is sent again with a higher fee. */
const DEFAULT_TIMING: SendTiming = { pollMs: 2_000, replaceAfterMs: 60_000 };
/** 100 gwei: a vote with the largest gas limit then costs at most 1.7 CMU. */
const DEFAULT_MAX_FEE_PER_GAS_CAP = 100_000_000_000n;
/** What the committee itself uses at most: two new storage slots, two events, the pool lookup. */
const COMMITTEE_GAS = 300_000n;
/** EIP-7825: no transaction may ask for more. */
const MAX_TRANSACTION_GAS = 2n ** 24n;

const committeeInterface = new Interface(oracleCommitteeAbi);

export interface VoterOptions {
  executionUrl: string;
  chainId: number;
  committee: Hex;
  wallet: Wallet;
  timing?: SendTiming;
  /** The most a vote may offer, in wei per gas, whatever the node suggests. 100 gwei by default. */
  maxFeePerGasCap?: bigint;
}

export type SkipReason = 'not-a-member' | 'already-voted' | 'already-landed';

export type VoteResult =
  | { status: 'voted'; transactionHash: Hex }
  | { status: 'skipped'; reason: SkipReason }
  /** The pool would revert. Nothing was sent, so the vote for this slot is not spent. */
  | { status: 'rejected'; error: string };

/** Votes on the committee with one member's key. */
export class Voter {
  readonly address: Hex;
  readonly #committee: Hex;
  readonly #execution: ExecutionClient;
  readonly #provider: JsonRpcProvider;
  readonly #sender: Sender;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: VoterOptions) {
    const { executionUrl, chainId, committee, wallet, timing = DEFAULT_TIMING } = options;
    const { maxFeePerGasCap = DEFAULT_MAX_FEE_PER_GAS_CAP } = options;
    const request = new FetchRequest(executionUrl);
    request.timeout = REQUEST_TIMEOUT_MS;
    const network = Network.from(chainId);
    // No cache: the sender polls the same values until they change.
    this.#provider = new JsonRpcProvider(request, network, {
      staticNetwork: network,
      cacheTimeout: -1,
    });
    this.#execution = new ExecutionClient(executionUrl, chainId);
    this.#sender = new Sender({
      provider: this.#provider,
      wallet,
      chainId,
      timing,
      maxFeePerGasCap,
    });
    this.#committee = committee;
    this.address = hexSchema.parse(wallet.address);
  }

  close(): void {
    this.#provider.destroy();
    this.#execution.close();
  }

  /**
   * Votes for `report`, after the votes asked for before it. Throws when the vote could not be sent
   * or was not mined in time. Calling again is always safe: a vote that was mined is not repeated.
   */
  async vote(pool: Hex, report: OracleReport): Promise<VoteResult> {
    const result = this.#queue.then(() => this.#vote(pool, report));
    // The caller gets the error. The next vote must run all the same.
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #vote(pool: Hex, report: OracleReport): Promise<VoteResult> {
    await this.#sender.settle();
    const reason = await this.#skipReason(pool, report.refSlot);
    if (reason) return { status: 'skipped', reason };
    const simulation = await this.#simulate(pool, report);
    if ('error' in simulation) return refused(simulation.error);
    const data = committeeInterface.encodeFunctionData('submitReport', [pool, report]);
    const transactionHash = await this.#sender.send({
      to: this.#committee,
      data,
      gasLimit: simulation.gasLimit,
    });
    return { status: 'voted', transactionHash };
  }

  async #skipReason(pool: Hex, refSlot: bigint): Promise<SkipReason | null> {
    const block = await guard('block', this.#provider.getBlock('latest'));
    const blockHash = hexSchema.parse(block?.hash);
    const committee = { address: this.#committee, abi: committeeInterface, blockHash };
    const [{ members }, hasVoted] = await Promise.all([
      readCommittee(this.#execution, this.#committee, blockHash),
      this.#execution.call(committee, 'hasVoted', [pool, refSlot, this.address], z.boolean()),
    ]);
    if (!members.includes(this.address)) return 'not-a-member';
    return hasVoted ? 'already-voted' : null;
  }

  /**
   * Tries the report on the pool as the committee would send it. The gas limit comes from this call
   * and not from the vote: other votes may be mined first, and then this one forwards the report.
   */
  async #simulate(
    pool: Hex,
    report: OracleReport,
  ): Promise<{ gasLimit: bigint } | { error: string | null }> {
    const data = poolInterface.encodeFunctionData('submitReport', [report]);
    const call = { from: this.#committee, to: pool, data };
    try {
      await this.#provider.call({ ...call, blockTag: 'latest' });
      const poolGas = await this.#provider.estimateGas(call);
      // A quarter more, because the pool's state may change before the vote is mined.
      const gasLimit = (poolGas * 5n) / 4n + COMMITTEE_GAS;
      return { gasLimit: gasLimit < MAX_TRANSACTION_GAS ? gasLimit : MAX_TRANSACTION_GAS };
    } catch (error) {
      if (isError(error, 'CALL_EXCEPTION')) return { error: error.data };
      return guard('simulation', Promise.reject(error as Error));
    }
  }
}

/** What the revert data of the pool means for the vote. */
function refused(data: string | null): VoteResult {
  if (data === null || data === '0x') return { status: 'rejected', error: 'no reason given' };
  const parsed = poolInterface.parseError(data);
  if (!parsed) return { status: 'rejected', error: `unknown error ${data}` };
  // The pool already has a report for this slot or a later one.
  if (parsed.name === 'StaleReport') return { status: 'skipped', reason: 'already-landed' };
  return { status: 'rejected', error: `${parsed.name}(${parsed.args.map(String).join(', ')})` };
}
