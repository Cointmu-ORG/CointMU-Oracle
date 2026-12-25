import { BeaconClient, type FinalizedState } from './chain/beacon-client.ts';
import { readCommittee, readPoolImplementation, readPools } from './chain/contracts.ts';
import { ExecutionClient } from './chain/execution-client.ts';
import { expectEqual, loadFinalizedState, type SlotClock } from './chain/finalized-state.ts';
import { readPoolSnapshot } from './chain/pool-snapshot.ts';
import { loadWebhookUrl, type Config } from './ops/config.ts';
import { BEACON } from './report/types.ts';
import { loadMemberKey } from './vote/member-key.ts';

/**
 * How far back both nodes must keep state: a continuation reads its opening report's slot again, up
 * to one frame (7 200 slots) after it, and may itself be 900 slots old when it lands.
 */
const HISTORY_SLOTS = 8_100;

const DEPOSIT_CONTRACT = '0x00000000219ab540356cbb839cbe05303d7705fa';

/** Chain settings the report rules are written for. Another value needs a reviewed release. */
const EXPECTED_SPEC = {
  PRESET_BASE: 'mainnet',
  SLOTS_PER_EPOCH: String(BEACON.SLOTS_PER_EPOCH),
  EPOCHS_PER_SLASHINGS_VECTOR: String(BEACON.EPOCHS_PER_SLASHINGS_VECTOR),
  PROPORTIONAL_SLASHING_MULTIPLIER_BELLATRIX: String(
    BEACON.PROPORTIONAL_SLASHING_MULTIPLIER_BELLATRIX,
  ),
  EFFECTIVE_BALANCE_INCREMENT: String(BEACON.EFFECTIVE_BALANCE_INCREMENT),
  DEPOSIT_CONTRACT_ADDRESS: DEPOSIT_CONTRACT,
};

export interface CheckResult {
  name: string;
  isOk: boolean;
  detail: string;
}

/** Tests both nodes and the contracts against the configuration. Sends no transaction. */
export async function runChecks(config: Config): Promise<CheckResult[]> {
  const execution = new ExecutionClient(config.executionUrl, config.chainId);
  try {
    return await new Checks(config, new BeaconClient(config.beaconUrl), execution).run();
  } finally {
    execution.close();
  }
}

class Checks {
  readonly #config: Config;
  readonly #beacon: BeaconClient;
  readonly #execution: ExecutionClient;
  readonly #results: CheckResult[] = [];

  constructor(config: Config, beacon: BeaconClient, execution: ExecutionClient) {
    this.#config = config;
    this.#beacon = beacon;
    this.#execution = execution;
  }

  async run(): Promise<CheckResult[]> {
    await this.#check('execution chain id', () => this.#chainId());
    await this.#check('beacon genesis time', () => this.#genesisTime());
    await this.#check('beacon chain settings', () => this.#spec());
    await this.#check('beacon node ready', () => this.#ready());
    const state = await this.#check('finalized state', () => this.#finalizedState());
    await this.#check('history', () => this.#history());
    await this.#check('discord webhook', () => this.#webhook());
    await this.#check('member key', () => this.#memberKey());
    if (state) await this.#check('contracts', () => this.#contracts(state.finalized));
    return this.#results;
  }

  /** Records one result. A failed check does not stop the ones after it. */
  async #check<T extends { detail: string }>(
    name: string,
    test: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      const result = await test();
      this.#results.push({ name, isOk: true, detail: result.detail });
      return result;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.#results.push({ name, isOk: false, detail });
      return undefined;
    }
  }

  async #chainId(): Promise<{ detail: string }> {
    const chainId = await this.#execution.chainId();
    expectEqual('chain id', chainId, this.#config.chainId);
    return { detail: String(chainId) };
  }

  async #genesisTime(): Promise<{ detail: string }> {
    const genesisTime = await this.#beacon.genesisTime();
    expectEqual('genesis time', genesisTime, this.#config.genesisTime);
    return { detail: String(genesisTime) };
  }

  async #spec(): Promise<{ detail: string }> {
    const spec = await this.#beacon.spec();
    const expected = { ...EXPECTED_SPEC, DEPOSIT_CHAIN_ID: String(this.#config.chainId) };
    for (const [name, value] of Object.entries(expected)) {
      expectEqual(name, String(spec[name]).toLowerCase(), value);
    }
    return { detail: `${String(Object.keys(expected).length)} values match` };
  }

  async #ready(): Promise<{ detail: string }> {
    if (!(await this.#beacon.isReady())) {
      throw new Error('the beacon node is syncing, or its execution node is offline');
    }
    return { detail: 'synced' };
  }

  async #finalizedState(): Promise<{ detail: string; finalized: FinalizedState }> {
    const finalized = await this.#load(await this.#beacon.finalizedSlot());
    const { blockSlot, validators } = finalized.beacon;
    return {
      detail: `slot ${String(blockSlot)}, ${String(validators.size)} validators, state root matches`,
      finalized,
    };
  }

  async #history(): Promise<{ detail: string }> {
    const oldest = Math.max(0, (await this.#beacon.finalizedSlot()) - HISTORY_SLOTS);
    const { beacon } = await this.#load(oldest);
    return { detail: `both nodes have the state of slot ${String(beacon.blockSlot)}` };
  }

  async #webhook(): Promise<{ detail: string }> {
    const url = await loadWebhookUrl(this.#config);
    return {
      detail: url === null ? 'not configured, alerts go to the log only' : 'file is private',
    };
  }

  async #memberKey(): Promise<{ detail: string }> {
    const { keyFiles } = this.#config;
    if (keyFiles === null) return { detail: 'not configured, this instance cannot vote' };
    return { detail: (await loadMemberKey(keyFiles)).address };
  }

  /** Loads a state and checks that the execution node has the state of the same block. */
  async #load(refSlot: number): Promise<FinalizedState> {
    const nodes = { beacon: this.#beacon, execution: this.#execution, clock: await this.#clock() };
    const finalized = await loadFinalizedState(nodes, refSlot);
    await this.#execution.balance(this.#config.committee, finalized.executionBlockHash);
    return finalized;
  }

  async #clock(): Promise<SlotClock> {
    const secondsPerSlot = await this.#beacon.secondsPerSlot();
    return { genesisTime: this.#config.genesisTime, secondsPerSlot };
  }

  async #contracts(finalized: FinalizedState): Promise<{ detail: string }> {
    const { committee } = this.#config;
    const { executionBlockHash: blockHash } = finalized;
    const execution = this.#execution;
    const { registry, members, quorum } = await readCommittee(execution, committee, blockHash);
    const implementation = await readPoolImplementation(execution, registry, blockHash);
    expectEqual('pool implementation', implementation, this.#config.poolImplementation);
    const pools = await readPools(execution, { registry, committee }, blockHash);
    const clock = await this.#clock();
    await Promise.all(pools.map((pool) => readPoolSnapshot(execution, clock, pool, finalized)));
    return {
      detail: `quorum ${String(quorum)} of ${String(members.length)}, ${String(pools.length)} pools read`,
    };
  }
}
