import { expect, it } from 'vitest';
import {
  describeDifference,
  finalizationAlerts,
  lossAlerts,
  progressAlerts,
} from '../../src/pools/alerts.ts';
import { buildReport, type OracleReport } from '../../src/report/build.ts';
import type { ReportProgress } from '../../src/report/types.ts';
import { snapshot } from '../support/snapshots.ts';

const LAST_VALUE_SLOT = 10_000n;
const DUE_SLOT = LAST_VALUE_SLOT + 7_200n;

function kinds(currentSlot: bigint, changes: Partial<ReportProgress> = {}): string[] {
  const progress = {
    lastRefSlot: LAST_VALUE_SLOT,
    lastValueRefSlot: LAST_VALUE_SLOT,
    landedSlot: LAST_VALUE_SLOT + 100n,
    isReportHeld: false,
    ...changes,
  };
  const alerts = progressAlerts({ progress, unrecognisedAssetsWei: 0n }, currentSlot);
  return alerts.map(({ level, kind }) => `${level} ${kind}`);
}

function report(changes: Partial<OracleReport> = {}): OracleReport {
  const built = buildReport({ snapshot: snapshot(), opening: null });
  if (!built) throw new Error('no report');
  return { ...built, ...changes };
}

it('warns 300 slots after a report was due and is critical after 900', () => {
  expect(kinds(DUE_SLOT + 299n)).toEqual([]);
  expect(kinds(DUE_SLOT + 300n)).toEqual(['warning report-late']);
  expect(kinds(DUE_SLOT + 899n)).toEqual(['warning report-late']);
  expect(kinds(DUE_SLOT + 900n)).toEqual(['critical report-missing']);
});

it('is critical while a report is held', () => {
  expect(kinds(DUE_SLOT, { isReportHeld: true })).toEqual(['critical report-held']);
});

it('finds a loss that unrecognised value absorbed', () => {
  const applied = (refSlot: bigint, rewards: bigint, unrecognisedAssets: bigint) => ({
    refSlot,
    rewards,
    unrecognisedAssets,
  });
  expect(lossAlerts([applied(1n, 5n, 95n), applied(2n, -5n, 100n)], 100n)).toEqual([]);
  const [alert, ...rest] = lossAlerts([applied(1n, 0n, 100n), applied(2n, 3n, 90n)], 100n);
  expect(rest).toEqual([]);
  expect(alert?.message).toBe('the report for slot 2 shows a loss of 7 wei');
});

it('warns when requests wait for a penalty, not when there are none', () => {
  const stopped = report({ finalizeUpToRequestId: 0n });
  const withRequests = snapshot({ pool: { nextRequestId: 3n } });
  const none = { snapshot: snapshot(), opening: null };
  expect(finalizationAlerts(none, stopped)).toEqual([]);
  expect(finalizationAlerts({ snapshot: withRequests, opening: null }, stopped)).toHaveLength(1);
  // In a continuation the requests of the opening report count.
  expect(finalizationAlerts({ ...none, opening: withRequests }, stopped)).toHaveLength(1);
  const paying = report({ finalizeUpToRequestId: 2n });
  expect(finalizationAlerts({ snapshot: withRequests, opening: null }, paying)).toEqual([]);
});

it('names the fields that differ', () => {
  const voted = report({ clBalanceGwei: 7n, exitedValidatorIds: [4n] });
  expect(describeDifference(report(), voted)).toBe(
    'clBalanceGwei: "7", expected "0"; exitedValidatorIds: ["4"], expected []',
  );
  expect(describeDifference(report(), null)).toBe('the fields are unknown');
  expect(describeDifference(null, voted)).toContain('nothing to report');
});
