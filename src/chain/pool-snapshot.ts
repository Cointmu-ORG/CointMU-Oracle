import { z } from 'zod';
import { POOL_STORAGE } from '../abi/pin.ts';
import {
  ValidatorStatus,
  type BeaconSnapshot,
  type Hex,
  type NextTicket,
  type PoolDeposit,
  type PoolSnapshot,
  type PoolValidator,
  type ReportProgress,
} from '../report/types.ts';
import type { FinalizedState } from './beacon-client.ts';
import { PAGE_SIZE, poolInterface } from './contracts.ts';
import type { ExecutionClient } from './execution-client.ts';
import { toSlot, type SlotClock } from './finalized-state.ts';
import { hexSchema } from './hex.ts';

const uint = z.bigint();
const summarySchema = z.object({
  totalAssets: uint,
  totalShares: uint,
  bufferedAssets: uint,
  reservedAssets: uint,
  clBalanceGwei: uint,
  lastReportRefSlot: uint,
  lastReportTimestamp: uint,
  isReportHeld: z.boolean(),
  unrecognisedAssets: uint,
  isLossUnresolved: z.boolean(),
});
const validatorPage = z.array(
  z.object({
    pubkey: hexSchema,
    status: uint.transform(Number).pipe(z.enum(ValidatorStatus)),
    depositedGwei: uint,
    updatedAt: uint,
  }),
);
const requestSchema = z.object({ shares: uint, maxAssets: uint });
const depositSchema = z.object({ pubkey: hexSchema, amountGwei: uint });

export interface PoolHead {
  progress: ReportProgress;
  /** `poolSummary().unrecognisedAssets`. */
  unrecognisedAssetsWei: bigint;
}

/** Where the pool's reporting stands in a block that may not be final. */
export async function readPoolHead(
  execution: ExecutionClient,
  clock: SlotClock,
  address: Hex,
  blockHash: Hex,
): Promise<PoolHead> {
  const target = { address, abi: poolInterface, blockHash };
  const [summary, lastValueRefSlot] = await Promise.all([
    execution.call(target, 'poolSummary', [], summarySchema),
    execution.stored(address, POOL_STORAGE.lastValueRefSlot, blockHash),
  ]);
  return {
    progress: toProgress(clock, summary, lastValueRefSlot),
    unrecognisedAssetsWei: summary.unrecognisedAssets,
  };
}

function toProgress(
  clock: SlotClock,
  summary: z.infer<typeof summarySchema>,
  lastValueRefSlot: bigint,
): ReportProgress {
  const { lastReportTimestamp } = summary;
  return {
    lastRefSlot: summary.lastReportRefSlot,
    lastValueRefSlot,
    landedSlot: lastReportTimestamp === 0n ? null : toSlot(clock, lastReportTimestamp),
    isReportHeld: summary.isReportHeld,
  };
}

/** Reads one pool at the execution block of a finalized beacon state. */
export async function readPoolSnapshot(
  execution: ExecutionClient,
  clock: SlotClock,
  address: Hex,
  { beacon, executionBlockHash: blockHash }: FinalizedState,
): Promise<PoolSnapshot> {
  const target = { address, abi: poolInterface, blockHash };
  const read = <T>(name: string, schema: z.ZodType<T>): Promise<T> =>
    execution.call(target, name, [], schema);
  const [summary, withdrawalCredentials, balanceWei, nextRequestId, lastFinalizedId] =
    await Promise.all([
      read('poolSummary', summarySchema),
      read('withdrawalCredentials', hexSchema),
      execution.balance(address, blockHash),
      read('nextRequestId', uint),
      read('lastFinalizedRequestId', uint),
    ]);
  const [lastValueRefSlot, exitRequestTimeoutSeconds, validators, nextTicket] = await Promise.all([
    execution.stored(address, POOL_STORAGE.lastValueRefSlot, blockHash),
    execution.stored(address, POOL_STORAGE.exitRequestTimeout, blockHash),
    readValidators(execution, target),
    readNextTicket(execution, target, lastFinalizedId + 1n, nextRequestId),
  ]);
  return {
    address,
    withdrawalCredentials,
    progress: toProgress(clock, summary, lastValueRefSlot),
    balanceWei,
    bufferedAssetsWei: summary.bufferedAssets,
    reservedAssetsWei: summary.reservedAssets,
    totalAssetsWei: summary.totalAssets,
    unrecognisedAssetsWei: summary.unrecognisedAssets,
    totalShares: summary.totalShares,
    clBalanceGwei: summary.clBalanceGwei,
    nextRequestId,
    nextTicket,
    isLossUnresolved: summary.isLossUnresolved,
    exitRequestTimeoutSeconds,
    validators,
    deposits: await readDeposits(execution, clock, target, { beacon, validators }),
  };
}

type PoolTarget = Parameters<ExecutionClient['call']>[0];

async function readValidators(
  execution: ExecutionClient,
  target: PoolTarget,
): Promise<PoolValidator[]> {
  const validators: PoolValidator[] = [];
  for (;;) {
    const offset = validators.length;
    const page = await execution.call(target, 'getValidators', [offset, PAGE_SIZE], validatorPage);
    validators.push(...page.map((validator, i) => ({ id: BigInt(offset + i), ...validator })));
    if (page.length < PAGE_SIZE) return validators;
  }
}

async function readNextTicket(
  execution: ExecutionClient,
  target: PoolTarget,
  id: bigint,
  nextRequestId: bigint,
): Promise<NextTicket | null> {
  if (id >= nextRequestId) return null;
  const request = await execution.call(target, 'getWithdrawalRequest', [id], requestSchema);
  return { id, shares: request.shares, maxAssetsWei: request.maxAssets };
}

/** The pool's deposits since the oldest one with a key of the pool that is still pending. */
async function readDeposits(
  execution: ExecutionClient,
  clock: SlotClock,
  { address, blockHash }: PoolTarget,
  { beacon, validators }: { beacon: BeaconSnapshot; validators: PoolValidator[] },
): Promise<PoolDeposit[]> {
  const keys = new Set(validators.map((validator) => validator.pubkey));
  const pending = beacon.pendingDeposits.filter((deposit) => keys.has(deposit.pubkey));
  const [first] = pending;
  if (!first) return [];
  const oldest = pending.reduce(
    (slot, { slot: other }) => (other < slot ? other : slot),
    first.slot,
  );
  const { number: toBlock } = await execution.block(blockHash);
  // A slot has at most one block, so this many blocks back is never after the oldest deposit.
  const fromBlock = Math.max(0, toBlock - Number(beacon.blockSlot - oldest));

  const event = poolInterface.getEvent('ValidatorDeposited');
  if (!event) throw new Error('the pool ABI has no ValidatorDeposited event');
  const logs = await execution.logs(address, [event.topicHash], fromBlock, toBlock);
  return Promise.all(
    logs.map(async (log) => {
      const values = poolInterface.decodeEventLog(event, log.data, log.topics);
      const { timestamp } = await execution.block(log.blockNumber);
      const { pubkey, amountGwei } = depositSchema.parse(values.toObject());
      return { pubkey, amountGwei, slot: toSlot(clock, BigInt(timestamp)) };
    }),
  );
}
