/** Which withdrawal requests a report finalizes (spec 5.8 rules 3 and 4). */
import { poolValidators } from './balances.ts';
import { BEACON, type BeaconSnapshot, type BeaconValidator, type Snapshot } from './types.ts';

const WEI_PER_GWEI = 1_000_000_000n;
/** Finalization waits while the projected penalty is above 1/1000 of the pool. */
const PENALTY_SHARE_DIVISOR = 1000n;
/** `PoolConstants.VIRTUAL_SHARES`. */
const VIRTUAL_SHARES = 1000n;

/**
 * `finalizeUpToRequestId`: the last request that existed at the opening report's slot, or 0 while a
 * large penalty is ahead at that slot or at this one. For a value report the two are the same.
 */
export function finalizationLimit(snapshot: Snapshot, opening: Snapshot | null): bigint {
  if (isLargePenaltyAhead(snapshot) || (opening && isLargePenaltyAhead(opening))) return 0n;
  return (opening ?? snapshot).pool.nextRequestId - 1n;
}

/** Whether the pool would finalize its next request in a continuation with this limit. */
export function canPayNextTicket({ pool }: Snapshot, limit: bigint): boolean {
  const { nextTicket } = pool;
  if (!nextTicket || nextTicket.id > limit || pool.isLossUnresolved) return false;
  // The same rounding as `WithdrawalQueue.finalizeUpTo`.
  const value =
    (nextTicket.shares * (pool.totalAssetsWei + 1n)) / (pool.totalShares + VIRTUAL_SHARES);
  const owed = value < nextTicket.maxAssetsWei ? value : nextTicket.maxAssetsWei;
  return owed <= pool.bufferedAssetsWei;
}

function isLargePenaltyAhead(snapshot: Snapshot): boolean {
  const penaltyGwei = projectedPenaltyGwei(snapshot.beacon, poolValidators(snapshot));
  return penaltyGwei * WEI_PER_GWEI * PENALTY_SHARE_DIVISOR > snapshot.pool.totalAssetsWei;
}

/**
 * `process_slashings` of the consensus specs (Electra), for the slashings known so far, summed over
 * the given validators whose penalty has not been applied yet.
 */
export function projectedPenaltyGwei(
  beacon: BeaconSnapshot,
  validators: readonly BeaconValidator[],
): bigint {
  const epoch = beacon.blockSlot / BEACON.SLOTS_PER_EPOCH;
  const penaltyEpochsLeft = BEACON.EPOCHS_PER_SLASHINGS_VECTOR / 2n;
  const increment = BEACON.EFFECTIVE_BALANCE_INCREMENT;
  const waiting = validators.filter(
    (validator) => validator.slashed && epoch + penaltyEpochsLeft <= validator.withdrawableEpoch,
  );
  if (waiting.length === 0) return 0n;

  const activeGwei = totalActiveBalanceGwei(beacon, epoch);
  const slashedGwei = beacon.slashingsGwei.reduce((total, amount) => total + amount, 0n);
  const multiplied = slashedGwei * BEACON.PROPORTIONAL_SLASHING_MULTIPLIER_BELLATRIX;
  const adjusted = multiplied < activeGwei ? multiplied : activeGwei;
  const perIncrement = adjusted / (activeGwei / increment);
  return waiting.reduce(
    (total, { effectiveBalanceGwei }) => total + perIncrement * (effectiveBalanceGwei / increment),
    0n,
  );
}

/** `get_total_active_balance`, which is never below one increment. */
function totalActiveBalanceGwei(beacon: BeaconSnapshot, epoch: bigint): bigint {
  let total = 0n;
  for (const validator of beacon.validators.values()) {
    const isActive = validator.activationEpoch <= epoch && epoch < validator.exitEpoch;
    if (isActive) total += validator.effectiveBalanceGwei;
  }
  const minimum = BEACON.EFFECTIVE_BALANCE_INCREMENT;
  return total > minimum ? total : minimum;
}
