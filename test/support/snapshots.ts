import {
  BEACON,
  ValidatorStatus,
  type BeaconSnapshot,
  type BeaconValidator,
  type Hex,
  type PendingDeposit,
  type PoolSnapshot,
  type PoolValidator,
  type Snapshot,
} from '../../src/report/types.ts';

export const CMU_GWEI = 1_000_000_000n;
export const CMU_WEI = 10n ** 18n;
export const REF_SLOT = 320_000n;
export const EPOCH = REF_SLOT / BEACON.SLOTS_PER_EPOCH;
export const NOW = 1_800_000_000n;
export const EXIT_TIMEOUT = 44_160n;
export const POOL_CREDENTIALS: Hex = `0x02${'00'.repeat(11)}${'aa'.repeat(20)}`;
export const OTHER_CREDENTIALS: Hex = `0x02${'00'.repeat(11)}${'bb'.repeat(20)}`;

export const keyOf = (id: number): Hex => `0x${id.toString(16).padStart(96, '0')}`;

/** An active validator with the pool's credentials and 32 CMU. */
export function beaconValidator(changes: Partial<BeaconValidator> = {}): BeaconValidator {
  return {
    withdrawalCredentials: POOL_CREDENTIALS,
    balanceGwei: 32n * CMU_GWEI,
    effectiveBalanceGwei: 32n * CMU_GWEI,
    slashed: false,
    activationEpoch: 0n,
    exitEpoch: BEACON.FAR_FUTURE_EPOCH,
    withdrawableEpoch: BEACON.FAR_FUTURE_EPOCH,
    ...changes,
  };
}

/** A staked key whose last status change is long ago. */
export function poolValidator(id: number, changes: Partial<PoolValidator> = {}): PoolValidator {
  return {
    id: BigInt(id),
    pubkey: keyOf(id),
    status: ValidatorStatus.Staked,
    depositedGwei: 32n * CMU_GWEI,
    updatedAt: 0n,
    ...changes,
  };
}

export function pendingDeposit(id: number, changes: Partial<PendingDeposit> = {}): PendingDeposit {
  return {
    pubkey: keyOf(id),
    withdrawalCredentials: POOL_CREDENTIALS,
    amountGwei: CMU_GWEI,
    slot: REF_SLOT - 10n,
    ...changes,
  };
}

interface Parts {
  refSlot?: bigint;
  beacon?: Partial<BeaconSnapshot>;
  pool?: Partial<PoolSnapshot>;
}

/** A pool with 100 CMU in its buffer and no validators, which never got a report. */
export function snapshot({ refSlot = REF_SLOT, beacon, pool }: Parts = {}): Snapshot {
  return {
    refSlot,
    beacon: {
      blockSlot: refSlot,
      timestamp: NOW,
      validators: new Map(),
      slashingsGwei: [],
      pendingDeposits: [],
      ...beacon,
    },
    pool: {
      address: `0x${'aa'.repeat(20)}`,
      withdrawalCredentials: POOL_CREDENTIALS,
      progress: { lastRefSlot: 1n, lastValueRefSlot: 0n, landedSlot: 1n, isReportHeld: false },
      balanceWei: 100n * CMU_WEI,
      bufferedAssetsWei: 100n * CMU_WEI,
      reservedAssetsWei: 0n,
      totalAssetsWei: 100n * CMU_WEI,
      unrecognisedAssetsWei: 0n,
      totalShares: 100n * CMU_WEI,
      clBalanceGwei: 0n,
      nextRequestId: 1n,
      nextTicket: null,
      isLossUnresolved: false,
      exitRequestTimeoutSeconds: EXIT_TIMEOUT,
      validators: [],
      deposits: [],
      ...pool,
    },
  };
}
