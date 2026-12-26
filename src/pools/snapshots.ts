import { readCommittee, readPoolImplementation } from '../chain/contracts.ts';
import type { FinalizedState } from '../chain/beacon-client.ts';
import { expectEqual, loadFinalizedState, type Nodes } from '../chain/finalized-state.ts';
import { readPoolSnapshot } from '../chain/pool-snapshot.ts';
import type { Config } from '../ops/config.ts';
import { FRAME_SLOTS } from '../report/slots.ts';
import type { Hex, ReportInput, Snapshot } from '../report/types.ts';

/** Enough for the usable slots and the opening slot of a frame. */
const MAX_CACHED_STATES = 8;

/** Reads pools at finalized slots. Pools read at the same slot share one beacon state. */
export class SnapshotReader {
  readonly #nodes: Nodes;
  readonly #config: Pick<Config, 'committee' | 'poolImplementation'>;
  readonly #states = new Map<bigint, Promise<FinalizedState>>();

  constructor(nodes: Nodes, config: Pick<Config, 'committee' | 'poolImplementation'>) {
    this.#nodes = nodes;
    this.#config = config;
  }

  async read(pool: Hex, refSlot: bigint): Promise<Snapshot> {
    const state = await this.#state(refSlot);
    const { execution, clock } = this.#nodes;
    return {
      refSlot,
      beacon: state.beacon,
      pool: await readPoolSnapshot(execution, clock, pool, state),
    };
  }

  /** Adds the opening report's snapshot when `snapshot` lies inside the frame of a value report. */
  async withOpening(snapshot: Snapshot): Promise<ReportInput> {
    const { address, progress } = snapshot.pool;
    const { lastValueRefSlot } = progress;
    const isContinuation =
      lastValueRefSlot !== 0n && snapshot.refSlot < lastValueRefSlot + FRAME_SLOTS;
    return {
      snapshot,
      opening: isContinuation ? await this.read(address, lastValueRefSlot) : null,
    };
  }

  #state(refSlot: bigint): Promise<FinalizedState> {
    const cached = this.#states.get(refSlot);
    // Set again below, so that the state used longest ago is the first one dropped.
    this.#states.delete(refSlot);
    const state = cached ?? this.#load(refSlot);
    this.#states.set(refSlot, state);
    const [oldest] = this.#states.keys();
    if (this.#states.size > MAX_CACHED_STATES && oldest !== undefined) this.#states.delete(oldest);
    return state;
  }

  async #load(refSlot: bigint): Promise<FinalizedState> {
    try {
      const state = await loadFinalizedState(this.#nodes, Number(refSlot));
      await this.#checkImplementation(state.executionBlockHash);
      return state;
    } catch (error) {
      this.#states.delete(refSlot);
      throw error;
    }
  }

  /** The storage positions and report rules are only right for the configured implementation. */
  async #checkImplementation(blockHash: Hex): Promise<void> {
    const { execution } = this.#nodes;
    const { registry } = await readCommittee(execution, this.#config.committee, blockHash);
    const implementation = await readPoolImplementation(execution, registry, blockHash);
    expectEqual('pool implementation', implementation, this.#config.poolImplementation);
  }
}
