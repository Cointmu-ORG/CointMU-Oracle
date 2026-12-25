import { UnsupportedForkError } from '../chain/beacon-client.ts';
import { readAppliedReports, readVotedReport, readVotes, type Vote } from '../chain/events.ts';
import type { ExecutionBlock } from '../chain/execution-client.ts';
import type { Nodes } from '../chain/finalized-state.ts';
import { readPoolHead, type PoolHead } from '../chain/pool-snapshot.ts';
import type { Alert, Alerts } from '../ops/alerts.ts';
import type { Logger } from '../ops/logger.ts';
import { buildReport, hashReport, type OracleReport } from '../report/build.ts';
import { continuationSlots, valueDueSlot, valueSlots, type ChainSlots } from '../report/slots.ts';
import type { Hex, ReportProgress, Snapshot } from '../report/types.ts';
import { describeDifference, finalizationAlerts, lossAlerts, progressAlerts } from './alerts.ts';
import type { SnapshotReader } from './snapshots.ts';

/** `PoolConstants.MAX_REPORT_AGE_SLOTS`: an older vote cannot land any more. */
const MAX_REPORT_AGE_SLOTS = 900;
/** Time for the other members' votes before this pool's next candidate is tried. */
const LANDING_WAIT_SLOTS = 32n;

/** The newest block of both nodes, the same for all pools in one round. */
export interface Head {
  readonly block: ExecutionBlock;
  readonly slots: ChainSlots;
}

export interface WorkerContext {
  readonly nodes: Nodes;
  readonly committee: Hex;
  readonly reader: SnapshotReader;
  readonly alerts: Alerts;
  readonly log: Logger;
}

interface Result {
  report: OracleReport | null;
  hash: string | null;
}

/** Follows one pool. Everything it remembers can be read from the chain again after a restart. */
export class PoolWorker {
  readonly #pool: Hex;
  readonly #context: WorkerContext;
  readonly #results = new Map<bigint, Result>();
  /** Candidates that are finished, with or without a report. */
  readonly #tried = new Set<bigint>();
  readonly #failures = new Map<bigint, number>();
  #isBusy = false;
  #waitUntilSlot = 0n;
  #lastSeen: { blockNumber: number; unrecognisedAssetsWei: bigint } | null = null;

  constructor(pool: Hex, context: WorkerContext) {
    this.#pool = pool;
    this.#context = context;
  }

  /** One round. Never throws, and returns at once while the last round still runs. */
  async run(head: Head): Promise<void> {
    if (this.#isBusy) return;
    this.#isBusy = true;
    try {
      await this.#guard('read-failed', async () => {
        const { nodes } = this.#context;
        const pool = await readPoolHead(nodes.execution, nodes.clock, this.#pool, head.block.hash);
        this.#forget(head.slots.currentSlot);
        await this.#guard('watch-failed', () => this.#watch(head, pool));
        await this.#guard('report-failed', () => this.#reportNext(head.slots, pool.progress));
        await this.#guard('compare-failed', () => this.#compareVotes(head));
      });
    } finally {
      this.#isBusy = false;
    }
  }

  async #watch({ block, slots }: Head, pool: PoolHead): Promise<void> {
    this.#alert(progressAlerts(pool, slots.currentSlot));
    const { unrecognisedAssetsWei } = pool;
    const last = this.#lastSeen;
    if (last && last.blockNumber < block.number) {
      const range = { fromBlock: last.blockNumber + 1, toBlock: block.number };
      const applied = await readAppliedReports(this.#context.nodes.execution, this.#pool, range);
      this.#alert(lossAlerts(applied, last.unrecognisedAssetsWei));
    }
    this.#lastSeen = { blockNumber: block.number, unrecognisedAssetsWei };
  }

  /** Works on the oldest open candidate (spec 5.8 rule 5). */
  async #reportNext(slots: ChainSlots, progress: ReportProgress): Promise<void> {
    if (slots.currentSlot < this.#waitUntilSlot) return;
    const due = valueSlots(progress, slots);
    const candidates = due.length > 0 ? due : continuationSlots(progress, slots);
    const refSlot = this.#pick(candidates.filter((slot) => !this.#tried.has(slot)));
    if (refSlot === undefined) return;

    const result = await this.#compute(refSlot, (snapshot) => isCurrent(snapshot, progress));
    this.#tried.add(refSlot);
    if (result?.report) this.#waitUntilSlot = slots.currentSlot + LANDING_WAIT_SLOTS;
  }

  /** Checks the votes of all members, also those for slots this instance came too late for. */
  async #compareVotes({ block, slots }: Head): Promise<void> {
    const { nodes, committee } = this.#context;
    // A slot has at most one block, so this many blocks hold every vote that can still count.
    const fromBlock = Math.max(0, block.number - MAX_REPORT_AGE_SLOTS);
    const range = { fromBlock, toBlock: block.number };
    const votes = await readVotes(nodes.execution, { committee, pool: this.#pool }, range);
    const oldest = slots.currentSlot - BigInt(MAX_REPORT_AGE_SLOTS);
    const voted = votes
      .map((vote) => vote.refSlot)
      .filter((slot) => slot >= oldest && slot <= slots.finalizedSlot && !this.#results.has(slot));
    const missing = this.#pick(voted);
    if (missing !== undefined) await this.#guard('compare-failed', () => this.#compute(missing));
    for (const vote of votes) {
      const result = this.#results.get(vote.refSlot);
      if (result && result.hash !== vote.reportHash) await this.#alertMismatch(vote, result);
    }
  }

  async #alertMismatch(vote: Vote, { report, hash }: Result): Promise<void> {
    const { execution } = this.#context.nodes;
    // The alert matters more than the details, so it is sent without them when they cannot be read.
    const voted = await readVotedReport(execution, vote).catch(() => null);
    const message =
      `member ${vote.member} voted ${vote.reportHash} for slot ${String(vote.refSlot)}, ` +
      `expected ${hash ?? 'no report'}. ${describeDifference(report, voted)}`;
    this.#alert([{ level: 'critical', kind: `vote-mismatch ${vote.member}`, message }]);
  }

  /** `null` when `isUsable` refuses the pool's state at that slot. */
  async #compute(
    refSlot: bigint,
    isUsable: (snapshot: Snapshot) => boolean = () => true,
  ): Promise<Result | null> {
    const known = this.#results.get(refSlot);
    if (known) return known;
    try {
      const snapshot = await this.#context.reader.read(this.#pool, refSlot);
      if (!isUsable(snapshot)) return null;
      const input = await this.#context.reader.withOpening(snapshot);
      const report = buildReport(input);
      const result = { report, hash: report && hashReport(report) };
      this.#results.set(refSlot, result);
      const kind = input.opening ? 'continuation' : 'value';
      this.#context.log('info', 'report', { pool: this.#pool, refSlot, kind, ...result });
      if (report) this.#alert(finalizationAlerts(input, report));
      return result;
    } catch (error) {
      this.#failures.set(refSlot, (this.#failures.get(refSlot) ?? 0) + 1);
      throw error;
    }
  }

  /** The slot with the fewest failures, then the first. So a slot that always fails blocks none. */
  #pick(slots: readonly bigint[]): bigint | undefined {
    const failures = (slot: bigint): number => this.#failures.get(slot) ?? 0;
    return slots.toSorted((a, b) => failures(a) - failures(b))[0];
  }

  #forget(currentSlot: bigint): void {
    const oldest = currentSlot - BigInt(MAX_REPORT_AGE_SLOTS);
    for (const memory of [this.#results, this.#tried, this.#failures]) {
      for (const slot of memory.keys()) if (slot < oldest) memory.delete(slot);
    }
  }

  async #guard(kind: string, action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      const isUnknownFork = error instanceof UnsupportedForkError;
      this.#alert([
        isUnknownFork
          ? { level: 'critical', kind: 'unknown-fork', message }
          : { level: 'warning', kind, message },
      ]);
    }
  }

  #alert(alerts: readonly Alert[]): void {
    for (const alert of alerts) this.#context.alerts.send({ ...alert, pool: this.#pool });
  }
}

/**
 * Whether the snapshot shows the reporting state the candidate was chosen for. It does not when a
 * report was held after the snapshot and rejected since.
 */
export function isCurrent({ refSlot, pool }: Snapshot, head: ReportProgress): boolean {
  const { lastValueRefSlot, isReportHeld } = pool.progress;
  const isInFrame = refSlot < valueDueSlot(head);
  return lastValueRefSlot === head.lastValueRefSlot && !(isInFrame && isReportHeld);
}
