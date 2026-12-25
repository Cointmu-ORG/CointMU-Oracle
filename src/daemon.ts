import { readCommittee, readPoolImplementation, readPools } from './chain/contracts.ts';
import { toSlot, type Nodes } from './chain/finalized-state.ts';
import type { Alerts } from './ops/alerts.ts';
import type { Config } from './ops/config.ts';
import type { Logger } from './ops/logger.ts';
import { SnapshotReader } from './pools/snapshots.ts';
import { PoolWorker, type Head, type WorkerContext } from './pools/worker.ts';
import type { Hex } from './report/types.ts';

const MS_PER_SECOND = 1_000;
/** Finality is normally 64 to 96 slots behind. Past 800 no report is possible. */
const LATE_FINALITY_SLOTS = 256n;

/** Runs one worker per pool. New pools are picked up without a restart. */
export class Daemon {
  readonly #config: Config;
  readonly #nodes: Nodes;
  readonly #context: WorkerContext;
  readonly #workers = new Map<Hex, PoolWorker>();
  #committee: string | null = null;

  constructor(config: Config, nodes: Nodes, output: { alerts: Alerts; log: Logger }) {
    this.#config = config;
    this.#nodes = nodes;
    const reader = new SnapshotReader(nodes, config);
    this.#context = { nodes, committee: config.committee, reader, ...output };
  }

  /**
   * Starts a round of every pool that is not busy and returns without waiting for them, so that a
   * slow pool does not delay the others. `finished` never rejects.
   */
  async round(): Promise<{ finished: Promise<unknown> }> {
    try {
      const head = await this.#readHead();
      const pools = await this.#readPools(head.block.hash);
      return { finished: Promise.all(pools.map((worker) => worker.run(head))) };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      this.#context.alerts.send({ level: 'warning', kind: 'node-failed', message });
      return { finished: Promise.resolve() };
    }
  }

  async #readHead(): Promise<Head> {
    const { beacon, execution, clock } = this.#nodes;
    if (!(await beacon.isReady())) {
      throw new Error('the beacon node is syncing, or its execution node is offline');
    }
    const finalizedSlot = BigInt(await beacon.finalizedSlot());
    const block = await execution.block('latest');
    // By the local clock, because a chain that stands still has no new block to compare with.
    const now = BigInt(Math.floor(Date.now() / MS_PER_SECOND));
    const behind = toSlot(clock, now) - finalizedSlot;
    if (behind > LATE_FINALITY_SLOTS) {
      const message = `the last final slot is ${String(finalizedSlot)}, ${String(behind)} slots ago`;
      this.#context.alerts.send({ level: 'warning', kind: 'no-finality', message });
    }
    // By the chain's time, so that members with different clocks pick the same candidates.
    return { block, slots: { finalizedSlot, currentSlot: toSlot(clock, BigInt(block.timestamp)) } };
  }

  async #readPools(blockHash: Hex): Promise<PoolWorker[]> {
    const { execution } = this.#nodes;
    const { alerts } = this.#context;
    const { committee, poolImplementation } = this.#config;
    const { registry, members, quorum } = await readCommittee(execution, committee, blockHash);
    const implementation = await readPoolImplementation(execution, registry, blockHash);
    if (implementation !== poolImplementation) {
      const message = `the pools run ${implementation}. Reports stop until this instance supports it`;
      alerts.send({ level: 'critical', kind: 'unknown-implementation', message });
      return [];
    }
    const text = `quorum ${String(quorum)} of ${members.join(', ')}`;
    if (this.#committee !== null && this.#committee !== text) {
      alerts.send({ level: 'info', kind: 'members-changed', message: text });
    }
    const pools = await readPools(execution, { registry, committee }, blockHash);
    for (const pool of pools) {
      if (this.#workers.has(pool)) continue;
      this.#workers.set(pool, new PoolWorker(pool, this.#context));
      // Not for the pools that were there at the start.
      if (this.#committee !== null) {
        alerts.send({
          level: 'info',
          kind: 'new-pool',
          message: 'reports to this committee',
          pool,
        });
      }
    }
    this.#committee = text;
    // A pool that moved to another oracle keeps its worker, but gets no more rounds.
    return pools.flatMap((pool) => this.#workers.get(pool) ?? []);
  }
}
