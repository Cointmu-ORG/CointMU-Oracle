/** Status changes of the pool's validators (spec 5.8 rules 2 and 6). */
import { pendingPoolDeposits } from './balances.ts';
import {
  BEACON,
  ValidatorStatus,
  type BeaconValidator,
  type PoolValidator,
  type Snapshot,
} from './types.ts';

/** `PoolConstants.MAX_VALIDATOR_UPDATES_PER_REPORT`, over all four lists together. */
const MAX_IDS_PER_REPORT = 300;

type Outcome = 'confirmed' | 'invalid' | 'exited' | 'droppedExit';

export interface ValidatorLists {
  readonly confirmedValidatorIds: readonly bigint[];
  readonly invalidValidatorIds: readonly bigint[];
  readonly exitedValidatorIds: readonly bigint[];
  readonly droppedExitValidatorIds: readonly bigint[];
}

/**
 * The lowest 300 ids that are due, each in one list. A continuation takes only ids that are due in
 * the same list in the opening snapshot too.
 */
export function validatorLists(snapshot: Snapshot, opening: Snapshot | null): ValidatorLists {
  let due = dueOutcomes(snapshot);
  if (opening) {
    const before = new Map(dueOutcomes(opening));
    due = due.filter(([id, outcome]) => before.get(id) === outcome);
  }
  const taken = due.slice(0, MAX_IDS_PER_REPORT);
  const idsOf = (wanted: Outcome): bigint[] =>
    taken.filter(([, outcome]) => outcome === wanted).map(([id]) => id);
  return {
    confirmedValidatorIds: idsOf('confirmed'),
    invalidValidatorIds: idsOf('invalid'),
    exitedValidatorIds: idsOf('exited'),
    droppedExitValidatorIds: idsOf('droppedExit'),
  };
}

/** In id order, because the pool's validators are. */
function dueOutcomes(snapshot: Snapshot): [bigint, Outcome][] {
  const { beacon, pool } = snapshot;
  const pendingKeys = new Set(pendingPoolDeposits(snapshot).map((deposit) => deposit.pubkey));
  return pool.validators.flatMap((validator): [bigint, Outcome][] => {
    const onBeacon = beacon.validators.get(validator.pubkey);
    const outcome =
      validator.status === ValidatorStatus.Predeposited
        ? predepositOutcome(onBeacon, pool.withdrawalCredentials, pendingKeys.has(validator.pubkey))
        : exitOutcome(validator, onBeacon, snapshot);
    return outcome ? [[validator.id, outcome]] : [];
  });
}

function predepositOutcome(
  onBeacon: BeaconValidator | undefined,
  poolCredentials: string,
  isPending: boolean,
): Outcome | null {
  if (onBeacon) return onBeacon.withdrawalCredentials === poolCredentials ? 'confirmed' : 'invalid';
  // Processed without creating a validator: the deposit was invalid.
  return isPending ? null : 'invalid';
}

function exitOutcome(
  { status, updatedAt }: PoolValidator,
  onBeacon: BeaconValidator | undefined,
  { beacon, pool }: Snapshot,
): Outcome | null {
  const isExitRequested = status === ValidatorStatus.ExitRequested;
  if (!onBeacon || (status !== ValidatorStatus.Staked && !isExitRequested)) return null;
  if (onBeacon.slashed) return 'exited';

  const epoch = beacon.blockSlot / BEACON.SLOTS_PER_EPOCH;
  if (onBeacon.withdrawableEpoch <= epoch && onBeacon.balanceGwei === 0n) return 'exited';

  const hasTimedOut = updatedAt + pool.exitRequestTimeoutSeconds <= beacon.timestamp;
  const hasNoExit = onBeacon.exitEpoch === BEACON.FAR_FUTURE_EPOCH;
  return isExitRequested && hasNoExit && hasTimedOut ? 'droppedExit' : null;
}
