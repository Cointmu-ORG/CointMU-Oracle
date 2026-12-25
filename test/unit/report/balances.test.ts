import { describe, expect, it } from 'vitest';
import { measuredBalances, storedBalances } from '../../../src/report/balances.ts';
import { ValidatorStatus } from '../../../src/report/types.ts';
import {
  beaconValidator,
  CMU_GWEI,
  CMU_WEI,
  keyOf,
  OTHER_CREDENTIALS,
  pendingDeposit,
  poolValidator,
  REF_SLOT,
  snapshot,
} from '../../support/snapshots.ts';

const PREDEPOSITED = { status: ValidatorStatus.Predeposited, depositedGwei: CMU_GWEI };
const deposit = (id: number, amountGwei = CMU_GWEI, slot = REF_SLOT - 10n) => ({
  pubkey: keyOf(id),
  amountGwei,
  slot,
});

describe('clBalanceGwei', () => {
  it('adds the actual balances of all pool validators, whatever their status', () => {
    const statuses = [
      ValidatorStatus.Predeposited,
      ValidatorStatus.Confirmed,
      ValidatorStatus.Staked,
      ValidatorStatus.ExitRequested,
      ValidatorStatus.Exited,
    ];
    const data = snapshot({
      beacon: {
        validators: new Map(
          statuses.map((_, id) => [keyOf(id), beaconValidator({ balanceGwei: 10n ** BigInt(id) })]),
        ),
      },
      pool: { validators: statuses.map((status, id) => poolValidator(id, { status })) },
    });
    expect(measuredBalances(data).clBalanceGwei).toBe(11_111n);
  });

  it('counts a slashed validator', () => {
    const data = snapshot({
      beacon: { validators: new Map([[keyOf(0), beaconValidator({ slashed: true })]]) },
      pool: { validators: [poolValidator(0, { status: ValidatorStatus.Exited })] },
    });
    expect(measuredBalances(data).clBalanceGwei).toBe(32n * CMU_GWEI);
  });

  it('leaves out keys without a deposit from the pool and keys with other credentials', () => {
    const data = snapshot({
      beacon: {
        validators: new Map([
          [keyOf(0), beaconValidator()],
          [keyOf(1), beaconValidator({ withdrawalCredentials: OTHER_CREDENTIALS })],
          [keyOf(2), beaconValidator()],
        ]),
      },
      pool: {
        validators: [
          poolValidator(0, { status: ValidatorStatus.Registered, depositedGwei: 0n }),
          poolValidator(1, PREDEPOSITED),
        ],
      },
    });
    expect(measuredBalances(data)).toMatchObject({
      clBalanceGwei: 0n,
      clProcessedDepositsGwei: CMU_GWEI,
    });
  });
});

describe('clProcessedDepositsGwei', () => {
  const processed = (
    pendingDeposits: ReturnType<typeof pendingDeposit>[],
    deposits: ReturnType<typeof deposit>[],
  ): bigint =>
    measuredBalances(
      snapshot({
        beacon: { pendingDeposits },
        pool: { validators: [poolValidator(0), poolValidator(1, PREDEPOSITED)], deposits },
      }),
    ).clProcessedDepositsGwei;

  it('is everything deposited minus what is still pending', () => {
    expect(processed([], [deposit(1)])).toBe(33n * CMU_GWEI);
    expect(processed([pendingDeposit(1)], [deposit(1)])).toBe(32n * CMU_GWEI);
    expect(
      processed(
        [pendingDeposit(0, { amountGwei: 31n * CMU_GWEI }), pendingDeposit(1)],
        [deposit(0, 31n * CMU_GWEI), deposit(1)],
      ),
    ).toBe(CMU_GWEI);
  });

  it.each([
    ['slot', { slot: REF_SLOT - 9n }],
    ['amount', { amountGwei: 2n * CMU_GWEI }],
    ['key', { pubkey: keyOf(7) }],
    ['credentials', { withdrawalCredentials: OTHER_CREDENTIALS }],
  ])('ignores a pending deposit with another %s', (_, changes) => {
    expect(processed([pendingDeposit(1, changes)], [deposit(1)])).toBe(33n * CMU_GWEI);
  });

  it('matches each deposit once', () => {
    const pending = [pendingDeposit(1), pendingDeposit(1)];
    expect(processed(pending, [deposit(1)])).toBe(32n * CMU_GWEI);
    expect(processed(pending, [deposit(1), deposit(1)])).toBe(31n * CMU_GWEI);
  });
});

describe('elReceivedWei', () => {
  it('is the balance the pool has not accounted for', () => {
    const pool = { balanceWei: 105n * CMU_WEI, reservedAssetsWei: 3n * CMU_WEI };
    expect(measuredBalances(snapshot({ pool })).elReceivedWei).toBe(2n * CMU_WEI);
  });

  it('refuses a balance below the accounted assets', () => {
    expect(() => measuredBalances(snapshot({ pool: { balanceWei: 1n } }))).toThrow(/below/);
  });
});

describe('stored balances', () => {
  // 100 buffered + 33 on the beacon chain + 31 in flight - 4 unrecognised
  const pool = {
    clBalanceGwei: 33n * CMU_GWEI,
    validators: [poolValidator(0), poolValidator(1)],
    totalAssetsWei: 160n * CMU_WEI,
    unrecognisedAssetsWei: 4n * CMU_WEI,
  };

  it('solve the processed deposits from totalAssets', () => {
    expect(storedBalances(snapshot({ pool }).pool)).toEqual({
      clBalanceGwei: 33n * CMU_GWEI,
      clProcessedDepositsGwei: 33n * CMU_GWEI,
      elReceivedWei: 0n,
    });
  });

  it.each([1n, 100n * CMU_WEI, -40n * CMU_WEI])('refuse figures that do not fit (%s)', (error) => {
    const wrong = snapshot({ pool: { ...pool, totalAssetsWei: pool.totalAssetsWei + error } });
    expect(() => storedBalances(wrong.pool)).toThrow(/does not match/);
  });
});
