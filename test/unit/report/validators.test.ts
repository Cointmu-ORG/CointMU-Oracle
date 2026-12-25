import { describe, expect, it } from 'vitest';
import { validatorLists } from '../../../src/report/validators.ts';
import {
  ValidatorStatus,
  type BeaconValidator,
  type PoolValidator,
  type Snapshot,
} from '../../../src/report/types.ts';
import {
  beaconValidator,
  CMU_GWEI,
  EPOCH,
  EXIT_TIMEOUT,
  keyOf,
  NOW,
  OTHER_CREDENTIALS,
  pendingDeposit,
  poolValidator,
  REF_SLOT,
  snapshot,
} from '../../support/snapshots.ts';

const { Predeposited, Confirmed, Staked, ExitRequested, Exited, Registered, Invalid } =
  ValidatorStatus;
const NONE = {
  confirmedValidatorIds: [],
  invalidValidatorIds: [],
  exitedValidatorIds: [],
  droppedExitValidatorIds: [],
};
const SWEPT = { balanceGwei: 0n, exitEpoch: EPOCH - 256n, withdrawableEpoch: EPOCH };

/** Pool with key 5, and that key on the beacon chain unless `beacon` is null. */
function one(
  pool: Partial<PoolValidator>,
  beacon: Partial<BeaconValidator> | null,
  parts: Parameters<typeof snapshot>[0] = {},
): Snapshot {
  const validators = new Map(beacon ? [[keyOf(5), beaconValidator(beacon)] as const] : []);
  return snapshot({
    ...parts,
    beacon: { validators, ...parts.beacon },
    pool: { validators: [poolValidator(5, pool)], ...parts.pool },
  });
}

describe('pre-deposited keys', () => {
  const pool = { status: Predeposited, depositedGwei: CMU_GWEI };

  it('are confirmed when the validator has the credentials of the pool', () => {
    expect(validatorLists(one(pool, {}), null)).toEqual({ ...NONE, confirmedValidatorIds: [5n] });
  });

  it('are confirmed also when already slashed or exiting', () => {
    const lists = validatorLists(one(pool, { slashed: true, ...SWEPT }), null);
    expect(lists).toEqual({ ...NONE, confirmedValidatorIds: [5n] });
  });

  it('are invalid with other credentials', () => {
    const lists = validatorLists(one(pool, { withdrawalCredentials: OTHER_CREDENTIALS }), null);
    expect(lists).toEqual({ ...NONE, invalidValidatorIds: [5n] });
  });

  it('wait while the deposit is pending, and are invalid if it created no validator', () => {
    const deposits = [{ pubkey: keyOf(5), amountGwei: CMU_GWEI, slot: REF_SLOT - 10n }];
    const pending = one(pool, null, {
      beacon: { pendingDeposits: [pendingDeposit(5)] },
      pool: { deposits },
    });
    expect(validatorLists(pending, null)).toEqual(NONE);
    const processed = one(pool, null, { pool: { deposits } });
    expect(validatorLists(processed, null)).toEqual({ ...NONE, invalidValidatorIds: [5n] });
  });
});

describe('exited validators', () => {
  it.each([Staked, ExitRequested])('are listed once swept (status %i)', (status) => {
    expect(validatorLists(one({ status }, SWEPT), null).exitedValidatorIds).toEqual([5n]);
  });

  it('are not listed before the withdrawable epoch or with a balance', () => {
    const early = { ...SWEPT, withdrawableEpoch: EPOCH + 1n };
    expect(validatorLists(one({}, early), null)).toEqual(NONE);
    expect(validatorLists(one({}, { ...SWEPT, balanceGwei: 1n }), null)).toEqual(NONE);
  });

  it('use the epoch of the block, not of an empty refSlot', () => {
    const data = one({}, SWEPT, { beacon: { blockSlot: REF_SLOT - 1n } });
    expect(validatorLists(data, null)).toEqual(NONE);
  });

  it.each([Staked, ExitRequested])('include slashed ones at once (status %i)', (status) => {
    const lists = validatorLists(one({ status }, { slashed: true }), null);
    expect(lists).toEqual({ ...NONE, exitedValidatorIds: [5n] });
  });

  it.each([Registered, Confirmed, Exited, Invalid])('are never listed in status %i', (status) => {
    expect(validatorLists(one({ status }, { slashed: true, ...SWEPT }), null)).toEqual(NONE);
  });
});

describe('dropped exits', () => {
  const requested = { status: ExitRequested, updatedAt: NOW - EXIT_TIMEOUT };

  it('are listed when the timeout has passed and the validator has no exit', () => {
    const lists = validatorLists(one(requested, {}), null);
    expect(lists).toEqual({ ...NONE, droppedExitValidatorIds: [5n] });
  });

  it('are not listed a second too early, with an exit in the queue, or without a request', () => {
    const early = { ...requested, updatedAt: requested.updatedAt + 1n };
    expect(validatorLists(one(early, {}), null)).toEqual(NONE);
    expect(validatorLists(one(requested, { exitEpoch: EPOCH + 9n }), null)).toEqual(NONE);
    expect(validatorLists(one({ ...requested, status: Staked }, {}), null)).toEqual(NONE);
  });
});

describe('batches', () => {
  const slashedKeys = (ids: number[], status: ValidatorStatus = Staked): Snapshot =>
    snapshot({
      beacon: {
        validators: new Map(
          ids.map((id) => [keyOf(id), beaconValidator({ slashed: id % 2 === 1 })]),
        ),
      },
      pool: {
        validators: ids.map((id) =>
          poolValidator(id, { status: id % 2 === 1 ? status : Predeposited }),
        ),
      },
    });
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

  it('take the lowest 300 ids over all lists together, in numeric order', () => {
    const lists = validatorLists(slashedKeys(range(0, 650)), null);
    const even = range(0, 150).map((i) => BigInt(2 * i));
    expect(lists.confirmedValidatorIds).toEqual(even);
    expect(lists.exitedValidatorIds).toEqual(even.map((id) => id + 1n));
  });

  it('list each of 650 ids once over an opening report and two continuations', () => {
    const opening = slashedKeys(range(0, 650));
    const seen = [
      validatorLists(opening, null),
      validatorLists(slashedKeys(range(300, 650)), opening),
      validatorLists(slashedKeys(range(600, 650)), opening),
    ].map((lists) => Object.values(lists).flat() as bigint[]);
    expect(seen.map((ids) => ids.length)).toEqual([300, 300, 50]);
    expect(new Set(seen.flat()).size).toBe(650);
  });

  it('leave ids that became due after the opening report for the next frame', () => {
    expect(validatorLists(one({}, { slashed: true }), one({}, {}))).toEqual(NONE);
  });

  it('leave out an id that was due in another list at the opening slot', () => {
    const request = { status: ExitRequested, updatedAt: NOW - EXIT_TIMEOUT };
    const opening = one(request, {});
    expect(validatorLists(one(request, { slashed: true }), opening)).toEqual(NONE);
    expect(validatorLists(one(request, { exitEpoch: EPOCH + 9n }), opening)).toEqual(NONE);
  });
});
