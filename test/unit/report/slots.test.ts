import { describe, expect, it } from 'vitest';
import { continuationSlots, valueSlots } from '../../../src/report/slots.ts';
import type { ReportProgress } from '../../../src/report/types.ts';

const progress = (changes: Partial<ReportProgress> = {}): ReportProgress => ({
  lastRefSlot: 10_000n,
  lastValueRefSlot: 10_000n,
  landedSlot: 10_100n,
  isReportHeld: false,
  ...changes,
});
const at = (finalizedSlot: bigint, currentSlot = finalizedSlot + 80n) => ({
  finalizedSlot,
  currentSlot,
});

describe('value report slots', () => {
  it('start one frame after the last value report and go up in steps of 128', () => {
    expect(valueSlots(progress(), at(17_199n))).toEqual([]);
    expect(valueSlots(progress(), at(17_200n))).toEqual([17_200n]);
    expect(valueSlots(progress(), at(17_500n))).toEqual([17_200n, 17_328n, 17_456n]);
  });

  it('start after the last applied report when there was no value report', () => {
    const fresh = progress({ lastRefSlot: 500n, lastValueRefSlot: 0n, landedSlot: 500n });
    expect(valueSlots(fresh, at(640n))).toEqual([501n, 629n]);
  });

  it('start after the block that applied a held report late', () => {
    expect(valueSlots(progress({ landedSlot: 17_300n }), at(17_440n))).toEqual([17_301n, 17_429n]);
  });

  it('never include a slot older than 800 slots', () => {
    expect(valueSlots(progress(), at(17_920n, 18_000n))[0]).toBe(17_200n);
    expect(valueSlots(progress(), at(17_920n, 18_001n))[0]).toBe(17_328n);
  });

  it('stay on the same steps after a long gap, without the missed frames', () => {
    const slots = valueSlots(progress(), at(1_000_000n));
    expect(slots).toHaveLength(6);
    expect(slots.every((slot) => (slot - 17_200n) % 128n === 0n)).toBe(true);
    expect(slots[0]).toBeGreaterThanOrEqual(1_000_080n - 800n);
  });

  it('are empty without finality', () => {
    expect(valueSlots(progress(), at(17_300n, 18_200n))).toEqual([]);
  });

  it('continue while a report is held', () => {
    expect(valueSlots(progress({ isReportHeld: true }), at(17_200n))).toEqual([17_200n]);
  });
});

describe('continuation slots', () => {
  it('start after the block that applied the last report', () => {
    expect(continuationSlots(progress(), at(10_100n))).toEqual([]);
    expect(continuationSlots(progress(), at(10_240n))).toEqual([10_101n, 10_229n]);
  });

  it('stay inside the frame', () => {
    const late = progress({ landedSlot: 17_100n });
    expect(continuationSlots(late, at(17_400n))).toEqual([17_101n]);
    expect(continuationSlots(progress({ landedSlot: 17_199n }), at(17_400n))).toEqual([]);
  });

  it('do not exist while a report is held or before the first value report', () => {
    expect(continuationSlots(progress({ isReportHeld: true }), at(10_240n))).toEqual([]);
    expect(continuationSlots(progress({ lastValueRefSlot: 0n }), at(10_240n))).toEqual([]);
  });
});
