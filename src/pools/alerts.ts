/** What to tell the operators about one pool. Pure: chain data in, alerts out. */
import type { AppliedReport } from '../chain/events.ts';
import type { PoolHead } from '../chain/pool-snapshot.ts';
import type { Alert } from '../ops/alerts.ts';
import { toJson } from '../ops/json.ts';
import type { OracleReport } from '../report/build.ts';
import { valueDueSlot } from '../report/slots.ts';
import type { ReportInput } from '../report/types.ts';

const LATE_SLOTS = 300n;
/** Past this age the pool refuses a report for the slot that was due. */
const MISSED_SLOTS = 900n;

export function progressAlerts({ progress }: PoolHead, currentSlot: bigint): Alert[] {
  const alerts: Alert[] = [];
  if (progress.isReportHeld) {
    const message = `the report for slot ${String(progress.lastValueRefSlot)} is held, the guardian must decide`;
    alerts.push({ level: 'critical', kind: 'report-held', message });
  }
  const dueSlot = valueDueSlot(progress);
  const lateSlots = currentSlot - dueSlot;
  const message = `no value report landed, due since slot ${String(dueSlot)} (${String(lateSlots)} slots)`;
  if (lateSlots >= MISSED_SLOTS)
    alerts.push({ level: 'critical', kind: 'report-missing', message });
  else if (lateSlots >= LATE_SLOTS) alerts.push({ level: 'warning', kind: 'report-late', message });
  return alerts;
}

/** Spec 5.5, monitoring: a loss that unrecognised value absorbs does not show in `rewards`. */
export function lossAlerts(reports: readonly AppliedReport[], unrecognisedBefore: bigint): Alert[] {
  let before = unrecognisedBefore;
  return reports.flatMap(({ refSlot, rewards, unrecognisedAssets }): Alert[] => {
    const change = rewards + unrecognisedAssets - before;
    before = unrecognisedAssets;
    if (change >= 0n) return [];
    const message = `the report for slot ${String(refSlot)} shows a loss of ${String(-change)} wei`;
    return [{ level: 'warning', kind: 'loss', message }];
  });
}

/** Spec 5.8 rule 4: requests wait for a slashing penalty, while deposits stay open. */
export function finalizationAlerts(input: ReportInput, report: OracleReport): Alert[] {
  const { nextRequestId } = (input.opening ?? input.snapshot).pool;
  if (report.finalizeUpToRequestId !== 0n || nextRequestId === 1n) return [];
  const message =
    'withdrawals wait for a slashing penalty. The guardian should consider pausing deposits';
  return [{ level: 'warning', kind: 'finalization-stopped', message }];
}

/** Names the fields in which a member's report differs from ours. */
export function describeDifference(ours: OracleReport | null, voted: OracleReport | null): string {
  if (!ours) return 'this instance has nothing to report for that slot';
  if (!voted) return 'the fields are unknown';
  const names = Object.keys(ours) as (keyof OracleReport)[];
  return names
    .filter((name) => toJson(ours[name]) !== toJson(voted[name]))
    .map((name) => `${name}: ${toJson(voted[name])}, expected ${toJson(ours[name])}`)
    .join('; ');
}
