/** The balance fields of a report (spec 5.2, 5.3). */
import type { BeaconValidator, PendingDeposit, PoolSnapshot, Snapshot } from './types.ts';

const WEI_PER_GWEI = 1_000_000_000n;

type SnapshotData = Pick<Snapshot, 'beacon' | 'pool'>;

export interface Balances {
  readonly clBalanceGwei: bigint;
  readonly clProcessedDepositsGwei: bigint;
  readonly elReceivedWei: bigint;
}

/** Validators that got a deposit from the pool and have its credentials (5.3 snapshot rule 1). */
export function poolValidators({ beacon, pool }: SnapshotData): BeaconValidator[] {
  return pool.validators.flatMap(({ pubkey, depositedGwei }) => {
    const validator = beacon.validators.get(pubkey);
    const isPools =
      depositedGwei > 0n && validator?.withdrawalCredentials === pool.withdrawalCredentials;
    return isPools ? [validator] : [];
  });
}

/**
 * The pool's deposits that the beacon chain has not processed. An entry of `pending_deposits`
 * belongs to the pool when the pool sent that key and amount in that slot. Each deposit of the pool
 * matches one entry at most.
 */
export function pendingPoolDeposits({ beacon, pool }: SnapshotData): PendingDeposit[] {
  const unmatched = new Map<string, number>();
  for (const deposit of pool.deposits) {
    const key = depositKey(deposit);
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
  return beacon.pendingDeposits.filter((entry) => {
    const key = depositKey(entry);
    const left = unmatched.get(key) ?? 0;
    if (left === 0 || entry.withdrawalCredentials !== pool.withdrawalCredentials) return false;
    unmatched.set(key, left - 1);
    return true;
  });
}

/** Balances of a value report, measured in the snapshot. */
export function measuredBalances(snapshot: SnapshotData): Balances {
  const { pool } = snapshot;
  const elReceivedWei = pool.balanceWei - pool.bufferedAssetsWei - pool.reservedAssetsWei;
  if (elReceivedWei < 0n) throw new Error(`pool ${pool.address}: balance below accounted assets`);
  return {
    clBalanceGwei: sum(poolValidators(snapshot).map((validator) => validator.balanceGwei)),
    clProcessedDepositsGwei:
      totalDepositedGwei(pool) - sum(pendingPoolDeposits(snapshot).map((d) => d.amountGwei)),
    elReceivedWei,
  };
}

/** Balances of a continuation: the figures the pool stored, and nothing received (5.3). */
export function storedBalances(pool: PoolSnapshot): Balances {
  return {
    clBalanceGwei: pool.clBalanceGwei,
    clProcessedDepositsGwei: storedProcessedDepositsGwei(pool),
    elReceivedWei: 0n,
  };
}

/**
 * The pool has no getter for this figure, so it is solved from the formula of 5.2:
 * totalAssets = bufferedAssets + clBalance + (deposited - processed) - unrecognisedAssets.
 */
function storedProcessedDepositsGwei(pool: PoolSnapshot): bigint {
  const outsideBufferWei =
    pool.totalAssetsWei + pool.unrecognisedAssetsWei - pool.bufferedAssetsWei;
  const inFlightWei = outsideBufferWei - pool.clBalanceGwei * WEI_PER_GWEI;
  const processed = totalDepositedGwei(pool) - inFlightWei / WEI_PER_GWEI;
  if (inFlightWei < 0n || inFlightWei % WEI_PER_GWEI !== 0n || processed < 0n) {
    throw new Error(`pool ${pool.address}: totalAssets does not match its parts`);
  }
  return processed;
}

function totalDepositedGwei(pool: PoolSnapshot): bigint {
  return sum(pool.validators.map((validator) => validator.depositedGwei));
}

function depositKey({ pubkey, amountGwei, slot }: Omit<PendingDeposit, 'withdrawalCredentials'>) {
  return `${pubkey}:${String(amountGwei)}:${String(slot)}`;
}

function sum(values: readonly bigint[]): bigint {
  return values.reduce((total, value) => total + value, 0n);
}
