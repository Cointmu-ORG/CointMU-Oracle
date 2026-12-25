import { execFile } from 'node:child_process';
import { ssz } from '@lodestar/types';
import { getBytes, Interface } from 'ethers';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { oracleCommitteeAbi } from '../../src/abi/oracle-committee.ts';
import { runChecks } from '../../src/check.ts';
import { BeaconClient } from '../../src/chain/beacon-client.ts';
import { poolInterface } from '../../src/chain/contracts.ts';
import { ExecutionClient } from '../../src/chain/execution-client.ts';
import { readPoolSnapshot } from '../../src/chain/pool-snapshot.ts';
import type { Config } from '../../src/ops/config.ts';
import { ValidatorStatus, type Hex } from '../../src/report/types.ts';
import { deployContracts, startAnvil, type Anvil } from '../support/anvil.ts';
import { makeState, startBeacon, type FakeBeacon } from '../support/beacon-server.ts';

const GENESIS_TIME = 1_800_000_000;
const SECONDS_PER_SLOT = 6;
const FINALIZED_SLOT = 9_600;
const OLDEST_SLOT = FINALIZED_SLOT - 8_100;
const DEPLOY_SLOT = 9_000;
const DEPOSIT_SLOTS = [9_050, 9_060] as const;
const REPORT_SLOT = 9_100;
const CMU = 10n ** 18n;
/** The pool's starting price. */
const SHARES_PER_CMU = 1_000n;
const SETUP_TIMEOUT_MS = 180_000;
const timeOf = (slot: number): number => GENESIS_TIME + slot * SECONDS_PER_SLOT;

/** Key `id` as test/chain/TestChain.s.sol adds it. */
const pubkey = (id: number): Hex => `0x${(id + 1).toString(16).padStart(96, '0')}`;

let anvil: Anvil;
let beacon: FakeBeacon;
let config: Config;
let pool: Hex;
let finalizedHash: Hex;

beforeAll(async () => {
  anvil = await startAnvil(timeOf(OLDEST_SLOT));
  await anvil.mineAt(timeOf(DEPLOY_SLOT));
  const contracts = await deployContracts(anvil, GENESIS_TIME);
  pool = contracts.pool;
  const send = (slot: number, name: string, args: unknown[], value?: bigint): Promise<void> =>
    anvil.sendAt(timeOf(slot), pool, poolInterface.encodeFunctionData(name, args), value);
  await send(DEPOSIT_SLOTS[0] - 1, 'deposit', [], 10n * CMU);
  await send(DEPOSIT_SLOTS[0], 'predeposit', [[0]]);
  await send(DEPOSIT_SLOTS[1], 'predeposit', [[1]]);
  const report = [REPORT_SLOT, 0, 0, 0, [], [], [], [], 0];
  const committee = new Interface(oracleCommitteeAbi);
  const vote = committee.encodeFunctionData('submitReport', [pool, report]);
  await anvil.sendAt(timeOf(REPORT_SLOT + 1), contracts.committee, vote);
  await send(REPORT_SLOT + 2, 'requestWithdraw', [SHARES_PER_CMU * CMU]);
  finalizedHash = await anvil.mineAt(timeOf(FINALIZED_SLOT));
  const finalized = makeState(FINALIZED_SLOT, finalizedHash);
  finalized.pendingDeposits = DEPOSIT_SLOTS.map((slot, id) => ({
    ...ssz.electra.PendingDeposit.defaultValue(),
    pubkey: getBytes(pubkey(id)),
    slot,
  }));
  beacon = await startBeacon([makeState(OLDEST_SLOT, await anvil.blockHash(0)), finalized]);
  config = {
    beaconUrl: beacon.url,
    executionUrl: anvil.url,
    chainId: anvil.chainId,
    genesisTime: GENESIS_TIME,
    committee: contracts.committee,
    poolImplementation: contracts.implementation,
  };
}, SETUP_TIMEOUT_MS);

beforeEach(() => {
  beacon.finalizedEpoch = FINALIZED_SLOT / 32;
  beacon.genesisTime = GENESIS_TIME;
  beacon.fork = 'fulu';
  beacon.spec = {
    PRESET_BASE: 'mainnet',
    SLOTS_PER_EPOCH: '32',
    SECONDS_PER_SLOT: String(SECONDS_PER_SLOT),
    EPOCHS_PER_SLASHINGS_VECTOR: '8192',
    PROPORTIONAL_SLASHING_MULTIPLIER_BELLATRIX: '3',
    EFFECTIVE_BALANCE_INCREMENT: '1000000000',
    DEPOSIT_CONTRACT_ADDRESS: '0x00000000219ab540356cBB839Cbe05303d7705Fa',
    DEPOSIT_CHAIN_ID: String(anvil.chainId),
  };
});

afterAll(async () => {
  anvil.close();
  await beacon.close();
});

async function failures(changes: Partial<Config> = {}): Promise<string[]> {
  const results = await runChecks({ ...config, ...changes });
  return results.filter((result) => !result.isOk).map(({ name, detail }) => `${name}: ${detail}`);
}

it('passes on matching nodes and contracts', async () => {
  const results = await runChecks(config);
  expect(results.filter((result) => !result.isOk)).toEqual([]);
  expect(results.at(-1)).toMatchObject({
    name: 'contracts',
    detail: 'quorum 1 of 1, 1 pools read',
  });
});

it('reads the pool, also the values without a getter and the second page of keys', async () => {
  const execution = new ExecutionClient(anvil.url, anvil.chainId);
  const clock = { genesisTime: GENESIS_TIME, secondsPerSlot: SECONDS_PER_SLOT };
  const finalized = await new BeaconClient(beacon.url).snapshot(FINALIZED_SLOT);
  const snapshot = await readPoolSnapshot(execution, clock, pool, finalized);
  execution.close();

  expect(snapshot).toMatchObject({
    address: pool,
    withdrawalCredentials: `0x02${'00'.repeat(11)}${pool.slice(2)}`,
    progress: {
      lastRefSlot: BigInt(REPORT_SLOT),
      lastValueRefSlot: BigInt(REPORT_SLOT),
      landedSlot: BigInt(REPORT_SLOT + 1),
      isReportHeld: false,
    },
    // Seed and deposit, minus two pre-deposits, which are in flight.
    balanceWei: 9n * CMU,
    bufferedAssetsWei: 9n * CMU,
    reservedAssetsWei: 0n,
    totalAssetsWei: 11n * CMU,
    unrecognisedAssetsWei: 0n,
    clBalanceGwei: 0n,
    nextRequestId: 2n,
    nextTicket: { id: 1n, shares: SHARES_PER_CMU * CMU, maxAssetsWei: CMU },
    isLossUnresolved: false,
    exitRequestTimeoutSeconds: 44_160n,
    deposits: DEPOSIT_SLOTS.map((slot, id) => ({
      pubkey: pubkey(id),
      amountGwei: 1_000_000_000n,
      slot: BigInt(slot),
    })),
  });
  expect(snapshot.validators).toHaveLength(101);
  expect(snapshot.validators[1]).toEqual({
    id: 1n,
    pubkey: pubkey(1),
    status: ValidatorStatus.Predeposited,
    depositedGwei: 1_000_000_000n,
    updatedAt: BigInt(timeOf(DEPOSIT_SLOTS[1])),
  });
  expect(snapshot.validators[100]).toMatchObject({
    id: 100n,
    pubkey: pubkey(100),
    status: ValidatorStatus.Registered,
    depositedGwei: 0n,
  });
});

it('reads deposits from the oldest pending entry, wherever it is in the queue', async () => {
  const execution = new ExecutionClient(anvil.url, anvil.chainId);
  const clock = { genesisTime: GENESIS_TIME, secondsPerSlot: SECONDS_PER_SLOT };
  const { beacon: state, executionBlockHash } = await new BeaconClient(beacon.url).snapshot(
    FINALIZED_SLOT,
  );
  const entry = { withdrawalCredentials: pubkey(0), amountGwei: 1n };
  const pendingDeposits = [
    { ...entry, pubkey: pubkey(1), slot: state.blockSlot },
    { ...entry, pubkey: pubkey(0), slot: state.blockSlot - 4n },
  ];
  const finalized = { beacon: { ...state, pendingDeposits }, executionBlockHash };
  const snapshot = await readPoolSnapshot(execution, clock, pool, finalized);
  execution.close();

  // The first pre-deposit is four blocks before the last block.
  expect(snapshot.deposits.map((deposit) => deposit.slot)).toEqual(DEPOSIT_SLOTS.map(BigInt));
});

it('fails for another chain, genesis, chain setting or fork', async () => {
  beacon.genesisTime += 1;
  beacon.spec['PROPORTIONAL_SLASHING_MULTIPLIER_BELLATRIX'] = '2';
  beacon.fork = 'gloas';
  expect(await failures({ chainId: 1 })).toEqual([
    'execution chain id: chain id is 31337, expected 1',
    'beacon genesis time: genesis time is 1800000001, expected 1800000000',
    'beacon chain settings: PROPORTIONAL_SLASHING_MULTIPLIER_BELLATRIX is 2, expected 3',
    'finalized state: unsupported fork gloas at slot 9600, expected fulu',
    'history: unsupported fork gloas at slot 1500, expected fulu',
  ]);
});

it('fails for another pool implementation', async () => {
  expect(await failures({ poolImplementation: pool })).toEqual([
    expect.stringMatching(/^contracts: pool implementation is 0x\w{40}, expected 0x\w{40}$/),
  ]);
});

it('fails when the nodes are on different chains', async () => {
  beacon.states.set(FINALIZED_SLOT, makeState(FINALIZED_SLOT, `0x${'ef'.repeat(32)}`));
  const problems = await failures();
  beacon.states.set(FINALIZED_SLOT, makeState(FINALIZED_SLOT, finalizedHash));
  expect(problems).toEqual([
    `finalized state: execution node: block 0x${'ef'.repeat(32)} is unknown`,
  ]);
});

it('exits with 1 on a failed check and does not print node URLs', async () => {
  const { code, output } = await new Promise<{ code: unknown; output: string }>((resolve) => {
    const env = {
      ORACLE_BEACON_URL: `${beacon.url}/secret-token`,
      ORACLE_EXECUTION_URL: 'http://127.0.0.1:1/secret-token',
      ORACLE_CHAIN_ID: String(config.chainId),
      ORACLE_GENESIS_TIME: String(config.genesisTime),
      ORACLE_COMMITTEE: config.committee,
      ORACLE_POOL_IMPLEMENTATION: config.poolImplementation,
    };
    execFile(process.execPath, ['src/cli.ts', 'check'], { env }, (error, stdout, stderr) => {
      resolve({ code: error?.code, output: stdout + stderr });
    });
  });
  expect(code).toBe(1);
  expect(output).toContain('FAIL  execution chain id: execution node: eth_chainId: ECONNREFUSED');
  expect(output).not.toContain('secret-token');
  expect(output).not.toContain('127.0.0.1');
});
