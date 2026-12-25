import type { FinalizedState, BeaconClient } from './beacon-client.ts';
import type { ExecutionClient } from './execution-client.ts';

/** Turns block times into slots, as the pool does. */
export interface SlotClock {
  genesisTime: number;
  secondsPerSlot: number;
}

export interface Nodes {
  beacon: BeaconClient;
  execution: ExecutionClient;
  clock: SlotClock;
}

export function toSlot(clock: SlotClock, timestamp: bigint): bigint {
  return (timestamp - BigInt(clock.genesisTime)) / BigInt(clock.secondsPerSlot);
}

/** Loads the state for `refSlot` and checks that the execution node has the same block. */
export async function loadFinalizedState(
  { beacon, execution, clock }: Nodes,
  refSlot: number,
): Promise<FinalizedState> {
  const finalized = await beacon.snapshot(refSlot);
  const { timestamp } = await execution.block(finalized.executionBlockHash);
  const slot = Number(finalized.beacon.blockSlot);
  // The execution chain's first block is older than the beacon chain's genesis.
  if (slot > 0) {
    const slotTime = clock.genesisTime + slot * clock.secondsPerSlot;
    expectEqual(`time of slot ${String(slot)}`, timestamp, slotTime);
  }
  return finalized;
}

export function expectEqual(
  name: string,
  actual: string | number,
  expected: string | number,
): void {
  if (actual !== expected) {
    throw new Error(`${name} is ${String(actual)}, expected ${String(expected)}`);
  }
}
