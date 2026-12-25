import { Interface, JsonRpcProvider } from 'ethers';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { oracleCommitteeAbi } from '../../src/abi/oracle-committee.ts';
import { poolInterface } from '../../src/chain/contracts.ts';
import { ExecutionClient } from '../../src/chain/execution-client.ts';
import { readPoolSnapshot } from '../../src/chain/pool-snapshot.ts';
import { storedBalances } from '../../src/report/balances.ts';
import { buildReport, hashReport, type OracleReport } from '../../src/report/build.ts';
import { FRAME_SLOTS } from '../../src/report/slots.ts';
import type { BeaconSnapshot, Hex, Snapshot } from '../../src/report/types.ts';
import { deployContracts, startAnvil, type Anvil } from '../support/anvil.ts';
import { beaconValidator, CMU_GWEI, CMU_WEI } from '../support/snapshots.ts';

const CLOCK = { genesisTime: 1_800_000_000, secondsPerSlot: 6 };
const DEPLOY_SLOT = 9_000;
const FIRST_SLOT = 9_100;
const VALUE_SLOT = FIRST_SLOT + Number(FRAME_SLOTS);
const STAKE_SLOTS = [9_120, 9_130] as const;
const TICKETS = 32;
const FINALIZED_PER_REPORT = 30;
/** 1 CMU at the pool's starting price. */
const TICKET_SHARES = 1_000n * CMU_WEI;
const SETUP_TIMEOUT_MS = 180_000;
const NO_DEPOSITS: BeaconSnapshot['pendingDeposits'] = [];

const timeOf = (slot: number): number => CLOCK.genesisTime + slot * CLOCK.secondsPerSlot;
const committeeInterface = new Interface(oracleCommitteeAbi);
/** Key `id` as test/chain/TestChain.s.sol adds it. */
const pubkey = (id: number): Hex => `0x${(id + 1).toString(16).padStart(96, '0')}`;

let anvil: Anvil;
let provider: JsonRpcProvider;
let execution: ExecutionClient;
let committee: Hex;
let pool: Hex;
let credentials: Hex;

beforeAll(async () => {
  anvil = await startAnvil(timeOf(DEPLOY_SLOT));
  ({ committee, pool } = await deployContracts(anvil, CLOCK.genesisTime));
  provider = new JsonRpcProvider(anvil.url, anvil.chainId, { staticNetwork: true });
  execution = new ExecutionClient(anvil.url, anvil.chainId);
  credentials = `0x02${'00'.repeat(11)}${pool.slice(2).toLowerCase()}`;
}, SETUP_TIMEOUT_MS);

afterAll(() => {
  execution.close();
  provider.destroy();
  anvil.close();
});

const send = (slot: number, name: string, args: unknown[], value?: bigint): Promise<void> =>
  anvil.sendAt(timeOf(slot), pool, poolInterface.encodeFunctionData(name, args), value);

/** Mines the block of `slot` and reads the pool there, next to a beacon state with these keys. */
async function snapshotAt(
  slot: number,
  balancesGwei: bigint[],
  pendingDeposits = NO_DEPOSITS,
): Promise<Snapshot> {
  const executionBlockHash = await anvil.mineAt(timeOf(slot));
  const beacon: BeaconSnapshot = {
    blockSlot: BigInt(slot),
    timestamp: BigInt(timeOf(slot)),
    validators: new Map(
      balancesGwei.map((balanceGwei, id) => [
        pubkey(id),
        beaconValidator({ balanceGwei, withdrawalCredentials: credentials }),
      ]),
    ),
    slashingsGwei: [],
    pendingDeposits,
  };
  const poolSnapshot = await readPoolSnapshot(execution, CLOCK, pool, {
    beacon,
    executionBlockHash,
  });
  return { refSlot: BigInt(slot), beacon, pool: poolSnapshot };
}

function build(snapshot: Snapshot, opening: Snapshot | null = null): OracleReport {
  const report = buildReport({ snapshot, opening });
  if (!report) throw new Error('nothing to report');
  return report;
}

/** Votes as the only member, which sends the report to the pool, and returns the voted hash. */
async function vote(slot: number, report: OracleReport): Promise<unknown> {
  const data = committeeInterface.encodeFunctionData('submitReport', [pool, report]);
  await anvil.sendAt(timeOf(slot), committee, data);
  const topic = committeeInterface.getEvent('ReportVoted')?.topicHash ?? '';
  const [log] = await provider.getLogs({
    address: committee,
    topics: [topic],
    fromBlock: 'latest',
  });
  return log && committeeInterface.parseLog(log)?.args['reportHash'];
}

const lastFinalized = async (): Promise<bigint> =>
  BigInt(
    await provider.call({
      to: pool,
      data: poolInterface.encodeFunctionData('lastFinalizedRequestId'),
    }),
  );

it(
  'builds reports the real pool accepts, with value unrecognised and deposits in flight',
  async () => {
    await send(9_050, 'deposit', [], 100n * CMU_WEI);
    await send(9_060, 'predeposit', [[0, 1]]);

    const first = build(await snapshotAt(FIRST_SLOT, [CMU_GWEI, CMU_GWEI]));
    expect(first).toMatchObject({
      confirmedValidatorIds: [0n, 1n],
      clBalanceGwei: 2n * CMU_GWEI,
      clProcessedDepositsGwei: 2n * CMU_GWEI,
    });
    expect(await vote(FIRST_SLOT + 10, first)).toBe(hashReport(first));

    await send(STAKE_SLOTS[0], 'stake', [[0]]);
    await send(STAKE_SLOTS[1], 'stake', [[1]]);
    for (let i = 0; i < TICKETS; i += 1) await send(9_200 + i, 'requestWithdraw', [TICKET_SHARES]);

    // Key 0 is topped up and shows 8 CMU more than the rise bound allows. Key 1 waits for 31 CMU.
    const balances = [40n * CMU_GWEI, CMU_GWEI];
    const pending = [
      {
        pubkey: pubkey(1),
        withdrawalCredentials: credentials,
        amountGwei: 31n * CMU_GWEI,
        slot: BigInt(STAKE_SLOTS[1]),
      },
    ];
    const opening = await snapshotAt(VALUE_SLOT, balances, pending);
    const value = build(opening);
    expect(value).toMatchObject({
      clBalanceGwei: 41n * CMU_GWEI,
      clProcessedDepositsGwei: 33n * CMU_GWEI,
      finalizeUpToRequestId: BigInt(TICKETS),
    });
    expect(await vote(VALUE_SLOT + 10, value)).toBe(hashReport(value));
    expect(await lastFinalized()).toBe(BigInt(FINALIZED_PER_REPORT));

    // This ticket is younger than the opening report, so the continuation must not pay it.
    await send(VALUE_SLOT + 20, 'requestWithdraw', [TICKET_SHARES]);
    const next = await snapshotAt(VALUE_SLOT + 139, balances, pending);
    expect(next.pool.unrecognisedAssetsWei).toBeGreaterThan(7n * CMU_WEI);
    expect(storedBalances(next.pool)).toEqual({
      clBalanceGwei: 41n * CMU_GWEI,
      clProcessedDepositsGwei: 33n * CMU_GWEI,
      elReceivedWei: 0n,
    });

    const continuation = build(next, opening);
    // The pool compares the figure with its stored one: 1 gwei off is refused.
    for (const error of [-1n, 1n]) {
      const wrong = {
        ...continuation,
        clProcessedDepositsGwei: continuation.clProcessedDepositsGwei + error,
      };
      const data = poolInterface.encodeFunctionData('submitReport', [wrong]);
      await expect(provider.call({ from: committee, to: pool, data })).rejects.toThrow(/revert/);
    }
    const data = poolInterface.encodeFunctionData('submitReport', [continuation]);
    await expect(provider.call({ from: committee, to: pool, data })).resolves.toBe('0x');
    expect(await vote(VALUE_SLOT + 150, continuation)).toBe(hashReport(continuation));
    expect(await lastFinalized()).toBe(BigInt(TICKETS));

    // Only the young ticket is left, so there is nothing more to send in this frame.
    const last = await snapshotAt(VALUE_SLOT + 280, balances, pending);
    expect(last.pool.nextTicket?.id).toBe(BigInt(TICKETS + 1));
    expect(buildReport({ snapshot: last, opening })).toBeNull();
  },
  SETUP_TIMEOUT_MS,
);
