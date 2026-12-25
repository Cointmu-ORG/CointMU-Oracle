/**
 * What `src/report/` reads. `src/chain/` fills these types, `src/report/` never does I/O.
 *
 * Every integer is a `bigint`. Amounts carry their unit in the name, times are Unix seconds, and
 * `Hex` values are lowercase. "Spec" is docs/staking-pool-spec.md in CointMU-Contracts.
 */

export type Hex = `0x${string}`;

/** Beacon chain values the report rules rely on. The startup check compares them with the node's. */
export const BEACON = {
  SLOTS_PER_EPOCH: 32n,
  EPOCHS_PER_SLASHINGS_VECTOR: 8192n,
  PROPORTIONAL_SLASHING_MULTIPLIER_BELLATRIX: 3n,
  EFFECTIVE_BALANCE_INCREMENT: 1_000_000_000n,
  FAR_FUTURE_EPOCH: 2n ** 64n - 1n,
} as const;

/** `IStakingPool.ValidatorStatus`, in the contract's order. */
export const ValidatorStatus = {
  None: 0,
  Registered: 1,
  Predeposited: 2,
  Confirmed: 3,
  Staked: 4,
  ExitRequested: 5,
  Exited: 6,
  Invalid: 7,
} as const;
export type ValidatorStatus = (typeof ValidatorStatus)[keyof typeof ValidatorStatus];

export interface BeaconValidator {
  readonly withdrawalCredentials: Hex;
  /** From `state.balances`, not the effective balance. */
  readonly balanceGwei: bigint;
  readonly effectiveBalanceGwei: bigint;
  readonly slashed: boolean;
  readonly activationEpoch: bigint;
  /** `BEACON.FAR_FUTURE_EPOCH` when the validator has no exit. */
  readonly exitEpoch: bigint;
  readonly withdrawableEpoch: bigint;
}

/** An entry of `state.pending_deposits`. */
export interface PendingDeposit {
  readonly pubkey: Hex;
  readonly withdrawalCredentials: Hex;
  readonly amountGwei: bigint;
  readonly slot: bigint;
}

/** Beacon state of one block. The same for every pool, so pools share one object. */
export interface BeaconSnapshot {
  /** Slot of the block itself. Below `Snapshot.refSlot` when `refSlot` is empty (spec 5.8 rule 1). */
  readonly blockSlot: bigint;
  /** Timestamp of the block's execution payload. */
  readonly timestamp: bigint;
  /** The whole validator registry, by pubkey. */
  readonly validators: ReadonlyMap<Hex, BeaconValidator>;
  readonly slashingsGwei: readonly bigint[];
  readonly pendingDeposits: readonly PendingDeposit[];
}

/** Where a pool's reporting stands. Read at the head to pick a slot, and again in each snapshot. */
export interface ReportProgress {
  /** `poolSummary().lastReportRefSlot`: the last applied report. */
  readonly lastRefSlot: bigint;
  /** The last value report, applied or held. 0 = none. */
  readonly lastValueRefSlot: bigint;
  /** Slot of the block that applied the last report, from `lastReportTimestamp`. `null` = none. */
  readonly landedSlot: bigint | null;
  readonly isReportHeld: boolean;
}

export interface PoolValidator {
  /** Index in the pool's validator list. */
  readonly id: bigint;
  readonly pubkey: Hex;
  readonly status: ValidatorStatus;
  /** 0 for a key the pool never sent a deposit for. */
  readonly depositedGwei: bigint;
  readonly updatedAt: bigint;
}

/** A `ValidatorDeposited` event. */
export interface PoolDeposit {
  readonly pubkey: Hex;
  readonly amountGwei: bigint;
  /** Slot of the block that holds the event. */
  readonly slot: bigint;
}

/** The oldest withdrawal request that is not finalized. */
export interface NextTicket {
  /** `lastFinalizedRequestId() + 1`. */
  readonly id: bigint;
  readonly shares: bigint;
  readonly maxAssetsWei: bigint;
}

/** One pool, read by block hash at the execution block of the beacon snapshot. */
export interface PoolSnapshot {
  readonly address: Hex;
  readonly withdrawalCredentials: Hex;
  readonly progress: ReportProgress;

  /** The account's CMU balance (`eth_getBalance`). */
  readonly balanceWei: bigint;
  readonly bufferedAssetsWei: bigint;
  readonly reservedAssetsWei: bigint;
  readonly totalAssetsWei: bigint;
  /** `poolSummary().unrecognisedAssets`: value the last report showed above the rise bound. */
  readonly unrecognisedAssetsWei: bigint;
  readonly totalShares: bigint;
  /** The stored figure, which a continuation repeats. */
  readonly clBalanceGwei: bigint;

  readonly nextRequestId: bigint;
  /** `null` when every request is finalized. */
  readonly nextTicket: NextTicket | null;
  /** While true the pool finalizes nothing, so no continuation is sent for tickets alone. */
  readonly isLossUnresolved: boolean;

  readonly exitRequestTimeoutSeconds: bigint;
  /** All validators of the pool, in id order, whatever their status. */
  readonly validators: readonly PoolValidator[];
  /**
   * The pool's deposits up to this block. May leave out those made before the oldest entry of
   * `pendingDeposits` that has a key of the pool.
   */
  readonly deposits: readonly PoolDeposit[];
}

export interface Snapshot {
  /** The slot the report names. */
  readonly refSlot: bigint;
  readonly beacon: BeaconSnapshot;
  readonly pool: PoolSnapshot;
}

/** Everything one report follows from. */
export interface ReportInput {
  readonly snapshot: Snapshot;
  /** The snapshot of the opening report, for a continuation. `null` = value report. */
  readonly opening: Snapshot | null;
}
