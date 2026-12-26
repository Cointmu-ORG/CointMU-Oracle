import { expect, it } from 'vitest';
import { isCurrent } from '../../src/pools/worker.ts';

const REJECTED_SLOT = 320_000n;
/** The report for this slot was held a while later, and rejected since. */
const head = {
  lastRefSlot: 312_000n,
  lastValueRefSlot: REJECTED_SLOT,
  landedSlot: 312_100n,
  isReportHeld: false,
};
const isUsable = (refSlot: bigint, lastValueRefSlot: bigint, isReportHeld: boolean): boolean =>
  isCurrent(refSlot, { ...head, lastValueRefSlot, isReportHeld }, head);

it('uses a snapshot only when it shows the frame the candidate belongs to', () => {
  expect(isUsable(REJECTED_SLOT + 1n, 312_000n, false)).toBe(false);
  expect(isUsable(REJECTED_SLOT + 129n, REJECTED_SLOT, true)).toBe(false);
  expect(isUsable(REJECTED_SLOT + 257n, REJECTED_SLOT, false)).toBe(true);
  // A value report may follow while the last one is still held.
  expect(isUsable(REJECTED_SLOT + 7_200n, REJECTED_SLOT, true)).toBe(true);
});
