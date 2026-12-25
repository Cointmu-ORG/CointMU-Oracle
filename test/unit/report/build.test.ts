import { describe, expect, it } from 'vitest';
import { buildReport } from '../../../src/report/build.ts';
import type { PoolSnapshot, Snapshot } from '../../../src/report/types.ts';
import { CMU_GWEI, CMU_WEI, REF_SLOT, snapshot } from '../../support/snapshots.ts';

const FRAME = 7200n;
const TICKET = { id: 1n, shares: CMU_WEI, maxAssetsWei: CMU_WEI };
const OPENING = snapshot({ pool: { nextRequestId: 2n, nextTicket: TICKET } });

function later(slots: bigint, pool: Partial<PoolSnapshot> = {}, isReportHeld = false): Snapshot {
  const progress = {
    lastRefSlot: REF_SLOT,
    lastValueRefSlot: REF_SLOT,
    landedSlot: REF_SLOT + 100n,
    isReportHeld,
  };
  return snapshot({ refSlot: REF_SLOT + slots, pool: { progress, ...pool } });
}

describe('a value report', () => {
  it('is sent also when nothing changed', () => {
    expect(buildReport({ snapshot: snapshot(), opening: null })).toEqual({
      refSlot: REF_SLOT,
      clBalanceGwei: 0n,
      clProcessedDepositsGwei: 0n,
      elReceivedWei: 0n,
      confirmedValidatorIds: [],
      invalidValidatorIds: [],
      exitedValidatorIds: [],
      droppedExitValidatorIds: [],
      finalizeUpToRequestId: 0n,
    });
  });

  it('is refused less than one frame after the last one', () => {
    expect(() => buildReport({ snapshot: later(FRAME - 1n), opening: null })).toThrow(/too early/);
    expect(buildReport({ snapshot: later(FRAME), opening: null })).not.toBeNull();
  });

  it('is sent while an earlier report is held', () => {
    expect(buildReport({ snapshot: later(FRAME, {}, true), opening: null })).not.toBeNull();
  });
});

describe('a continuation', () => {
  it('repeats the stored figures and leaves received CMU for the next value report', () => {
    const pool = {
      nextTicket: TICKET,
      clBalanceGwei: 5n * CMU_GWEI,
      totalAssetsWei: 105n * CMU_WEI,
      balanceWei: 107n * CMU_WEI,
    };
    expect(buildReport({ snapshot: later(200n, pool), opening: OPENING })).toMatchObject({
      refSlot: REF_SLOT + 200n,
      clBalanceGwei: 5n * CMU_GWEI,
      clProcessedDepositsGwei: 0n,
      elReceivedWei: 0n,
      finalizeUpToRequestId: 1n,
    });
  });

  it('is not sent when it would change nothing', () => {
    expect(buildReport({ snapshot: later(200n), opening: OPENING })).toBeNull();
  });

  it('is refused while a report is held', () => {
    const held = later(200n, {}, true);
    expect(() => buildReport({ snapshot: held, opening: OPENING })).toThrow(/held/);
  });

  it('is refused outside the frame or with another opening report', () => {
    expect(() => buildReport({ snapshot: later(FRAME), opening: OPENING })).toThrow(/outside/);
    const other = snapshot({ refSlot: REF_SLOT - 1n });
    expect(() => buildReport({ snapshot: later(200n), opening: other })).toThrow(/did not open/);
  });
});
