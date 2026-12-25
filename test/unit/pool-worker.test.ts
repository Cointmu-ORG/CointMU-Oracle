import { expect, it } from 'vitest';
import { isCurrent } from '../../src/pools/worker.ts';
import { snapshot } from '../support/snapshots.ts';

const REJECTED_SLOT = 320_000n;
/** The report for this slot was held a while later, and rejected since. */
const head = {
  lastRefSlot: 312_000n,
  lastValueRefSlot: REJECTED_SLOT,
  landedSlot: 312_100n,
  isReportHeld: false,
};
const at = (refSlot: bigint, lastValueRefSlot: bigint, isReportHeld: boolean) =>
  snapshot({ refSlot, pool: { progress: { ...head, lastValueRefSlot, isReportHeld } } });

it('uses a snapshot only when it shows the frame the candidate belongs to', () => {
  expect(isCurrent(at(REJECTED_SLOT + 1n, 312_000n, false), head)).toBe(false);
  expect(isCurrent(at(REJECTED_SLOT + 129n, REJECTED_SLOT, true), head)).toBe(false);
  expect(isCurrent(at(REJECTED_SLOT + 257n, REJECTED_SLOT, false), head)).toBe(true);
  // A value report may follow while the last one is still held.
  expect(isCurrent(at(REJECTED_SLOT + 7_200n, REJECTED_SLOT, true), head)).toBe(true);
});
