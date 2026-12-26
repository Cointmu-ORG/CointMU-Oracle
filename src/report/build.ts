/** Builds a pool's report from finalized chain data. Same input, same bytes. */
import { Interface, keccak256, AbiCoder } from 'ethers';
import { stakingPoolAbi } from '../abi/staking-pool.ts';
import { measuredBalances, storedBalances, type Balances } from './balances.ts';
import { canPayNextTicket, finalizationLimit } from './finalization.ts';
import { FRAME_SLOTS } from './slots.ts';
import type { ReportInput, Snapshot } from './types.ts';
import { validatorLists, type ValidatorLists } from './validators.ts';

/** `IStakingPool.OracleReport`. */
export interface OracleReport extends Balances, ValidatorLists {
  readonly refSlot: bigint;
  readonly finalizeUpToRequestId: bigint;
}

const [reportType] = new Interface(stakingPoolAbi).getFunction('submitReport')?.inputs ?? [];

/** `null` for a continuation that would change nothing. A value report is always sent. */
export function buildReport({ snapshot, opening }: ReportInput): OracleReport | null {
  if (opening) checkContinuation(snapshot, opening);
  else checkValueReport(snapshot);

  const lists = validatorLists(snapshot, opening);
  const finalizeUpToRequestId = finalizationLimit(snapshot, opening);
  const hasIds = Object.values(lists).some((ids: readonly bigint[]) => ids.length > 0);
  if (opening && !hasIds && !canPayNextTicket(snapshot, finalizeUpToRequestId)) return null;
  return {
    refSlot: snapshot.refSlot,
    ...(opening ? storedBalances(snapshot.pool) : measuredBalances(snapshot)),
    ...lists,
    finalizeUpToRequestId,
  };
}

/** The hash the committee and the pool use: `keccak256(abi.encode(report))`. */
export function hashReport(report: OracleReport): string {
  if (!reportType) throw new Error('the pool ABI has no submitReport function');
  return keccak256(AbiCoder.defaultAbiCoder().encode([reportType], [report]));
}

function checkValueReport({ refSlot, pool }: Snapshot): void {
  const { lastValueRefSlot } = pool.progress;
  if (lastValueRefSlot !== 0n && refSlot < lastValueRefSlot + FRAME_SLOTS) {
    throw new Error(`slot ${String(refSlot)} is too early for a value report`);
  }
}

function checkContinuation({ refSlot, pool }: Snapshot, opening: Snapshot): void {
  const { lastValueRefSlot, isReportHeld } = pool.progress;
  if (isReportHeld) throw new Error('no continuation while a report is held');
  if (opening.refSlot !== lastValueRefSlot) {
    throw new Error(`slot ${String(opening.refSlot)} did not open the current frame`);
  }
  if (refSlot <= lastValueRefSlot || refSlot >= lastValueRefSlot + FRAME_SLOTS) {
    throw new Error(`slot ${String(refSlot)} is outside the frame of its opening report`);
  }
}
