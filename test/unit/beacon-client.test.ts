import { ssz } from '@lodestar/types';
import { hexlify } from 'ethers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BeaconClient } from '../../src/chain/beacon-client.ts';
import { toHex } from '../../src/chain/hex.ts';
import { BEACON } from '../../src/report/types.ts';
import { makeState, startBeacon, type FakeBeacon } from '../support/beacon-server.ts';

const KEY_A = new Uint8Array(48).fill(0xaa);
const KEY_B = new Uint8Array(48).fill(0xbb);
const WRONG_ROOT = `0x${'ab'.repeat(32)}`;
const EXECUTION_HASH = `0x${'cd'.repeat(32)}`;

// Slots 63, 64 and 65 are empty, so the epoch boundary at 64 has no block.
let beacon: FakeBeacon;
let client: BeaconClient;

beforeEach(async () => {
  beacon = await startBeacon([makeState(62, EXECUTION_HASH), makeState(66), makeState(67)]);
  beacon.finalizedEpoch = 2;
  client = new BeaconClient(beacon.url);
});

afterEach(() => beacon.close());

describe('snapshot', () => {
  it('decodes the state and checks its root', async () => {
    const state = makeState(62, EXECUTION_HASH);
    state.latestExecutionPayloadHeader.timestamp = 1234;
    state.validators = [
      { ...ssz.phase0.Validator.defaultValue(), pubkey: KEY_A, slashed: true, exitEpoch: 7 },
      { ...ssz.phase0.Validator.defaultValue(), pubkey: KEY_B, effectiveBalance: 32e9 },
    ].map((validator) => ({ ...validator, withdrawableEpoch: Infinity }));
    state.balances = [31e9, 33e9];
    state.slashings[8191] = 5e9;
    state.pendingDeposits = [
      { ...ssz.electra.PendingDeposit.defaultValue(), pubkey: KEY_B, amount: 1e9, slot: 60 },
    ];
    beacon.states.set(62, state);

    const { beacon: snapshot, executionBlockHash } = await client.snapshot(62);
    expect(executionBlockHash).toBe(EXECUTION_HASH);
    expect(snapshot).toMatchObject({ blockSlot: 62n, timestamp: 1234n });
    expect([...snapshot.validators.keys()]).toEqual([hexlify(KEY_A), hexlify(KEY_B)]);
    expect(snapshot.validators.get(toHex(KEY_A))).toEqual({
      withdrawalCredentials: `0x${'00'.repeat(32)}`,
      balanceGwei: 31_000_000_000n,
      effectiveBalanceGwei: 0n,
      slashed: true,
      activationEpoch: 0n,
      exitEpoch: 7n,
      withdrawableEpoch: BEACON.FAR_FUTURE_EPOCH,
    });
    expect(snapshot.slashingsGwei).toHaveLength(8192);
    expect(snapshot.slashingsGwei[8191]).toBe(5_000_000_000n);
    expect(snapshot.pendingDeposits).toEqual([
      {
        pubkey: hexlify(KEY_B),
        withdrawalCredentials: `0x${'00'.repeat(32)}`,
        amountGwei: 1_000_000_000n,
        slot: 60n,
      },
    ]);
  });

  it("uses the last block's own state for an empty slot, also across an epoch boundary", async () => {
    const snapshot = await client.snapshot(64);
    expect(snapshot.beacon.blockSlot).toBe(62n);
    expect(beacon.requests).toContain('/eth/v2/debug/beacon/states/62');
    expect(beacon.requests).not.toContain('/eth/v2/debug/beacon/states/64');
  });

  it('refuses a state that does not match the block', async () => {
    beacon.stateRoots.set(62, WRONG_ROOT);
    await expect(client.snapshot(62)).rejects.toThrow('state root mismatch at slot 62');
  });

  it('refuses an unknown fork', async () => {
    beacon.fork = 'gloas';
    await expect(client.snapshot(62)).rejects.toThrow('unsupported fork gloas');
  });

  it('refuses a slot that is not final', async () => {
    await expect(client.snapshot(65)).rejects.toThrow('slot 65 is not final');
  });

  it('refuses a gap in the history that looks like empty slots', async () => {
    beacon.parentRoots.set(66, WRONG_ROOT);
    await expect(client.snapshot(64)).rejects.toThrow('lacks blocks between slots 62 and 66');
  });

  it('refuses a node that has not verified the execution payloads', async () => {
    beacon.isOptimistic = true;
    await expect(client.snapshot(62)).rejects.toThrow('has not verified this block');
  });
});

it('does not put the URL of an unreachable node into the error', async () => {
  await beacon.close();
  const secret = new BeaconClient(`${beacon.url}/secret-token`);
  await expect(secret.finalizedSlot()).rejects.toThrow(
    /^beacon node: \/eth\/v1\/beacon\/states\/head\/finality_checkpoints: ECONNREFUSED$/,
  );
});
