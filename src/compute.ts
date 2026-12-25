import { connect } from './chain/connect.ts';
import type { Config } from './ops/config.ts';
import { SnapshotReader } from './pools/snapshots.ts';
import { buildReport, hashReport, type OracleReport } from './report/build.ts';
import type { Hex } from './report/types.ts';

export interface ComputedReport {
  pool: Hex;
  refSlot: bigint;
  kind: 'value' | 'continuation';
  /** `null` for a continuation that would change nothing. */
  report: OracleReport | null;
  hash: string | null;
}

/** The report of one pool for `refSlot`, from the pool's state at that slot. Sends nothing. */
export async function computeReport(
  config: Config,
  pool: Hex,
  refSlot: bigint,
): Promise<ComputedReport> {
  const nodes = await connect(config);
  try {
    const reader = new SnapshotReader(nodes, config);
    const input = await reader.withOpening(await reader.read(pool, refSlot));
    const report = buildReport(input);
    const kind = input.opening ? 'continuation' : 'value';
    return { pool, refSlot, kind, report, hash: report && hashReport(report) };
  } finally {
    nodes.execution.close();
  }
}
