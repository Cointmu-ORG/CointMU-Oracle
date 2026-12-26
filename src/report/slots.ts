/** Which `refSlot` to vote on (spec 5.8 rule 5). Every input is on-chain, so all members agree. */
import type { ReportProgress } from './types.ts';

/** `PoolConstants.FRAME_SLOTS`: the least distance between two value reports. */
export const FRAME_SLOTS = 7200n;
const CANDIDATE_STEP_SLOTS = 128n;
/** Below the pool's limit of 900 slots, so that a vote still has time to land. */
const MAX_CANDIDATE_AGE_SLOTS = 800n;

export interface ChainSlots {
  /** First slot of the finalized epoch. */
  readonly finalizedSlot: bigint;
  readonly currentSlot: bigint;
}

/** The first slot the next value report can name. */
export function valueDueSlot({
  lastRefSlot,
  lastValueRefSlot,
  landedSlot,
}: ReportProgress): bigint {
  if (lastValueRefSlot === 0n) return lastRefSlot + 1n;
  return max(lastValueRefSlot + FRAME_SLOTS, (landedSlot ?? 0n) + 1n);
}

/** Slots for the next value report, oldest first. Empty while none is due or usable. */
export function valueSlots(progress: ReportProgress, chain: ChainSlots): bigint[] {
  return candidates(valueDueSlot(progress), chain, chain.finalizedSlot);
}

/** Slots for a continuation of the last value report, oldest first. */
export function continuationSlots(progress: ReportProgress, chain: ChainSlots): bigint[] {
  const { lastValueRefSlot, isReportHeld } = progress;
  if (lastValueRefSlot === 0n || isReportHeld) return [];
  const base = max(lastValueRefSlot, progress.landedSlot ?? 0n) + 1n;
  const last = lastValueRefSlot + FRAME_SLOTS - 1n;
  return candidates(base, chain, last < chain.finalizedSlot ? last : chain.finalizedSlot);
}

function candidates(base: bigint, { currentSlot }: ChainSlots, last: bigint): bigint[] {
  const oldest = currentSlot - MAX_CANDIDATE_AGE_SLOTS;
  const skipped = oldest > base ? ceilDiv(oldest - base, CANDIDATE_STEP_SLOTS) : 0n;
  const slots: bigint[] = [];
  for (let slot = base + skipped * CANDIDATE_STEP_SLOTS; slot <= last;) {
    slots.push(slot);
    slot += CANDIDATE_STEP_SLOTS;
  }
  return slots;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
