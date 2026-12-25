import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect, promisify } from 'node:util';
import { Interface, JsonRpcProvider, toQuantity, Wallet, ZeroHash } from 'ethers';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { z } from 'zod';
import { oracleCommitteeAbi } from '../../src/abi/oracle-committee.ts';
import { poolInterface } from '../../src/chain/contracts.ts';
import type { OracleReport } from '../../src/report/build.ts';
import type { Hex } from '../../src/report/types.ts';
import { loadMemberKey } from '../../src/vote/member-key.ts';
import { Voter, type VoteResult } from '../../src/vote/voter.ts';
import { deployContracts, startAnvil, type Anvil } from '../support/anvil.ts';
import { CMU_WEI } from '../support/snapshots.ts';

const CLOCK = { genesisTime: 1_800_000_000, secondsPerSlot: 6 };
const DEPLOY_SLOT = 9_000;
const SLOTS_PER_TEST = 20;
const QUORUM = 3;
const GWEI = 1_000_000_000n;
/** Second account of anvil, the proposer of the test timelock. */
const MULTISIG = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const SETUP_TIMEOUT_MS = 180_000;
/** PUSH0 PUSH0 REVERT */
const ALWAYS_REVERTS = '0x5f5ffd';
const FAST = { pollMs: 20, replaceAfterMs: 300 };
/** So long that nothing is replaced during a test. */
const PATIENT = { pollMs: 20, replaceAfterMs: 60_000 };
const pendingBlock = z.object({
  transactions: z.array(
    z.object({
      from: z.string(),
      nonce: z.string(),
      maxFeePerGas: z.string(),
      maxPriorityFeePerGas: z.string(),
    }),
  ),
});

const execFileAsync = promisify(execFile);
const committeeInterface = new Interface(oracleCommitteeAbi);
const timelockInterface = new Interface([
  'function schedule(address,uint256,bytes,bytes32,bytes32,uint256)',
  'function execute(address,uint256,bytes,bytes32,bytes32) payable',
]);
const timeOf = (slot: number): number => CLOCK.genesisTime + slot * CLOCK.secondsPerSlot;

let anvil: Anvil;
let provider: JsonRpcProvider;
let committee: Hex;
let pool: Hex;
let wallets: Wallet[];
let refSlot = DEPLOY_SLOT + SLOTS_PER_TEST;
const voters: Voter[] = [];

beforeAll(async () => {
  anvil = await startAnvil(timeOf(DEPLOY_SLOT));
  ({ committee, pool } = await deployContracts(anvil, CLOCK.genesisTime));
  provider = new JsonRpcProvider(anvil.url, anvil.chainId, {
    staticNetwork: true,
    cacheTimeout: -1,
  });
  wallets = Array.from({ length: 5 }, () => new Wallet(Wallet.createRandom().privateKey));
  for (const { address } of wallets) await fund(address);
  await setMembers(wallets);
}, SETUP_TIMEOUT_MS);

beforeEach(async () => {
  refSlot += SLOTS_PER_TEST;
  await anvil.mineAt(timeOf(refSlot + 1));
});

afterAll(() => {
  for (const voter of voters) voter.close();
  provider.destroy();
  anvil.close();
});

const fund = (address: string): Promise<unknown> =>
  provider.send('anvil_setBalance', [address, toQuantity(CMU_WEI)]);
const setMining = (isOn: boolean): Promise<unknown> => provider.send('evm_setAutomine', [isOn]);
const nonceOf = (wallet: Wallet): Promise<number> => provider.getTransactionCount(wallet.address);

async function suggestedMaxFee(): Promise<bigint> {
  const { maxFeePerGas } = await provider.getFeeData();
  if (maxFeePerGas === null) throw new Error('no fee suggestion');
  return maxFeePerGas;
}

/** Replaces the committee's members through the timelock, as the maintainers would. */
async function setMembers(members: Wallet[]): Promise<void> {
  const call = committeeInterface.encodeFunctionData('setMembers', [
    members.map(({ address }) => address),
    QUORUM,
  ]);
  const owner = await provider.call({
    to: committee,
    data: committeeInterface.encodeFunctionData('owner'),
  });
  const signer = await provider.getSigner(MULTISIG);
  const salt = toQuantity(await signer.getNonce())
    .slice(2)
    .padStart(64, '0');
  const args = [committee, 0, call, ZeroHash, `0x${salt}`];
  for (const data of [
    timelockInterface.encodeFunctionData('schedule', [...args, 0]),
    timelockInterface.encodeFunctionData('execute', args),
  ]) {
    await (await signer.sendTransaction({ to: `0x${owner.slice(-40)}`, data })).wait();
  }
}

function voter(wallet: Wallet | undefined, timing = PATIENT, maxFeePerGasCap?: bigint): Voter {
  if (!wallet) throw new Error('no such member');
  const { url: executionUrl, chainId } = anvil;
  const cap = maxFeePerGasCap === undefined ? {} : { maxFeePerGasCap };
  const created = new Voter({ executionUrl, chainId, committee, wallet, timing, ...cap });
  voters.push(created);
  return created;
}

/** The pool has no validators and no tickets, so this is a correct report at any slot. */
const report = (changes: Partial<OracleReport> = {}): OracleReport => ({
  refSlot: BigInt(refSlot),
  clBalanceGwei: 0n,
  clProcessedDepositsGwei: 0n,
  elReceivedWei: 0n,
  confirmedValidatorIds: [],
  invalidValidatorIds: [],
  exitedValidatorIds: [],
  droppedExitValidatorIds: [],
  finalizeUpToRequestId: 0n,
  ...changes,
});

async function lastReportSlot(): Promise<unknown> {
  const data = await provider.call({
    to: pool,
    data: poolInterface.encodeFunctionData('poolSummary'),
  });
  const [summary] = poolInterface.decodeFunctionResult('poolSummary', data) as unknown as [
    { lastReportRefSlot: bigint },
  ];
  return summary.lastReportRefSlot;
}

/** The unmined transaction of `wallet`, once there is one that `matches`. */
async function pendingVote(
  wallet: Wallet,
  matches: (tip: bigint) => boolean = () => true,
): Promise<{ nonce: number; tip: bigint; maxFee: bigint }> {
  for (;;) {
    const block = pendingBlock.parse(
      await provider.send('eth_getBlockByNumber', ['pending', true]),
    );
    const found = block.transactions.find(
      ({ from, maxPriorityFeePerGas }) =>
        from.toLowerCase() === wallet.address.toLowerCase() &&
        matches(BigInt(maxPriorityFeePerGas)),
    );
    if (found) {
      return {
        nonce: Number(found.nonce),
        tip: BigInt(found.maxPriorityFeePerGas),
        maxFee: BigInt(found.maxFeePerGas),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, FAST.pollMs));
  }
}

function member(index: number): Wallet {
  const wallet = wallets[index];
  if (!wallet) throw new Error('no such member');
  return wallet;
}

it('lands a report with the third of five votes, and not before', async () => {
  const votes: VoteResult[] = [];
  for (const wallet of wallets.slice(0, 2)) votes.push(await voter(wallet).vote(pool, report()));
  expect(await lastReportSlot()).not.toBe(BigInt(refSlot));

  votes.push(await voter(member(2)).vote(pool, report()));
  expect(votes.map(({ status }) => status)).toEqual(['voted', 'voted', 'voted']);
  expect(await lastReportSlot()).toBe(BigInt(refSlot));

  const late = await voter(member(3)).vote(pool, report());
  expect(late).toEqual({ status: 'skipped', reason: 'already-landed' });
});

it('has enough gas for the landing vote when it was sent before the others were mined', async () => {
  await setMining(false);
  const votes = wallets.slice(0, QUORUM).map((wallet) => voter(wallet).vote(pool, report()));
  for (const wallet of wallets.slice(0, QUORUM)) await pendingVote(wallet);
  await setMining(true);
  await anvil.mineAt(timeOf(refSlot + 2));
  expect((await Promise.all(votes)).map(({ status }) => status)).toEqual(
    Array(QUORUM).fill('voted'),
  );
  expect(await lastReportSlot()).toBe(BigInt(refSlot));
});

it('votes once per slot, and again after the member set changed', async () => {
  const first = voter(member(0));
  expect(await first.vote(pool, report())).toMatchObject({ status: 'voted' });
  expect(await first.vote(pool, report())).toEqual({ status: 'skipped', reason: 'already-voted' });
  await setMembers(wallets);
  expect(await first.vote(pool, report())).toMatchObject({ status: 'voted' });
});

it('sends nothing for a report the pool would revert', async () => {
  const before = await nonceOf(member(0));
  const result = await voter(member(0)).vote(pool, report({ confirmedValidatorIds: [2n, 1n] }));
  expect(result).toEqual({
    status: 'rejected',
    error: expect.stringMatching(/^\w+\(.*\)$/) as string,
  });
  expect(await nonceOf(member(0))).toBe(before);
});

it('sends nothing when the key is not a member', async () => {
  const stranger = new Wallet(Wallet.createRandom().privateKey);
  await fund(stranger.address);
  const result = await voter(stranger).vote(pool, report());
  expect(result).toEqual({ status: 'skipped', reason: 'not-a-member' });
  expect(await nonceOf(stranger)).toBe(0);
});

it('queues votes that are asked for at the same time', async () => {
  const before = await nonceOf(member(0));
  const one = voter(member(0));
  const bad = one.vote(pool, report({ confirmedValidatorIds: [2n, 1n] }));
  const slots = [0n, 1n].map((n) => one.vote(pool, report({ refSlot: BigInt(refSlot) - n })));
  expect(await bad).toMatchObject({ status: 'rejected' });
  expect((await Promise.all(slots)).map(({ status }) => status)).toEqual(['voted', 'voted']);
  expect(await nonceOf(member(0))).toBe(before + 2);
});

it('replaces a stuck vote with a higher fee, at the same nonce', async () => {
  const before = await nonceOf(member(0));
  await setMining(false);
  const vote = voter(member(0), FAST).vote(pool, report());
  const { tip } = await pendingVote(member(0));
  const replaced = await pendingVote(member(0), (other) => other > tip);
  expect(replaced.nonce).toBe(before);
  await setMining(true);
  await anvil.mineAt(timeOf(refSlot + 2));
  expect(await vote).toMatchObject({ status: 'voted' });
  expect(await nonceOf(member(0))).toBe(before + 1);
});

it('never offers more than the fee cap, whatever the node suggests', async () => {
  const cap = (await suggestedMaxFee()) / 2n;
  const result = await voter(member(0), PATIENT, cap).vote(pool, report());
  if (result.status !== 'voted') throw new Error(result.status);
  const sent = await provider.getTransaction(result.transactionHash);
  expect(sent?.maxFeePerGas).toBe(cap);
});

it('has a fee cap by default', async () => {
  await provider.send('anvil_setNextBlockBaseFeePerGas', [toQuantity(90n * GWEI)]);
  await anvil.mineAt(timeOf(refSlot + 2));
  expect(await suggestedMaxFee()).toBeGreaterThan(100n * GWEI);
  const result = await voter(member(0)).vote(pool, report());
  if (result.status !== 'voted') throw new Error(result.status);
  const sent = await provider.getTransaction(result.transactionHash);
  expect(sent?.maxFeePerGas).toBe(100n * GWEI);
  await provider.send('anvil_setNextBlockBaseFeePerGas', [toQuantity(GWEI)]);
  await anvil.mineAt(timeOf(refSlot + 3));
});

it('raises a stuck vote up to the fee cap, then fails and names the cap', async () => {
  const before = await nonceOf(member(0));
  // Less than the doubled fee of the first replacement.
  const cap = ((await suggestedMaxFee()) * 3n) / 2n;
  await setMining(false);
  const vote = voter(member(0), FAST, cap).vote(pool, report());
  await expect(vote).rejects.toThrow(`the fee cap of ${String(cap)} wei per gas`);
  expect((await pendingVote(member(0))).maxFee).toBe(cap);
  await setMining(true);
  await anvil.mineAt(timeOf(refSlot + 2));
  expect(await nonceOf(member(0))).toBe(before + 1);
});

it('gives up on a vote that is never mined, and does not vote twice later', async () => {
  const before = await nonceOf(member(0));
  await setMining(false);
  const stuck = voter(member(0), FAST);
  await expect(stuck.vote(pool, report())).rejects.toThrow(/not mined/);
  await setMining(true);
  await anvil.mineAt(timeOf(refSlot + 2));
  expect(await stuck.vote(pool, report())).toEqual({ status: 'skipped', reason: 'already-voted' });
  expect(await nonceOf(member(0))).toBe(before + 1);
});

it('waits after a restart for the vote sent before it', async () => {
  const before = await nonceOf(member(0));
  await setMining(false);
  const interrupted = voter(member(0)).vote(pool, report());
  await pendingVote(member(0));
  const restarted = voter(member(0)).vote(pool, report());
  await setMining(true);
  await anvil.mineAt(timeOf(refSlot + 2));
  expect(await restarted).toEqual({ status: 'skipped', reason: 'already-voted' });
  expect(await interrupted).toMatchObject({ status: 'voted' });
  expect(await nonceOf(member(0))).toBe(before + 1);
});

it('takes over the nonce of a vote that is still stuck after a restart', async () => {
  const before = await nonceOf(member(0));
  await setMining(false);
  const old = voter(member(0)).vote(pool, report({ refSlot: BigInt(refSlot) - 1n }));
  const { tip } = await pendingVote(member(0));
  // Offers the same fee first, which the node refuses for a replacement.
  const next = voter(member(0), FAST).vote(pool, report());
  await pendingVote(member(0), (other) => other > tip);
  const results = Promise.allSettled([old, next]);
  await setMining(true);
  await anvil.mineAt(timeOf(refSlot + 2));
  expect(await results).toMatchObject([
    { reason: { message: 'another transaction of this key was mined instead' } },
    { value: { status: 'voted' } },
  ]);
  expect(await nonceOf(member(0))).toBe(before + 1);
});

it('does not take a reverted transaction for a vote', async () => {
  const code = await provider.getCode(committee);
  await setMining(false);
  const vote = voter(member(0)).vote(pool, report());
  await pendingVote(member(0));
  const failure = expect(vote).rejects.toThrow(/reverted/);
  await provider.send('anvil_setCode', [committee, ALWAYS_REVERTS]);
  await setMining(true);
  await anvil.mineAt(timeOf(refSlot + 2));
  await failure;
  await provider.send('anvil_setCode', [committee, code]);
});

it('reports a missing balance and an unreachable node without the URL', async () => {
  await provider.send('anvil_setBalance', [member(0).address, '0x0']);
  await expect(voter(member(0)).vote(pool, report())).rejects.toThrow(/insufficient funds/);
  await fund(member(0).address);

  const executionUrl = 'http://127.0.0.1:1/access-token';
  const { chainId } = anvil;
  const offline = new Voter({ executionUrl, chainId, committee, wallet: member(0) });
  voters.push(offline);
  const error: unknown = await offline.vote(pool, report()).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect(inspect(error, { depth: null, showHidden: true })).not.toContain('access-token');
});

it('votes with a key made by cast, and shows no secret when printed', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'oracle-cast-'));
  try {
    const password = 'only-for-this-test';
    await execFileAsync('cast', ['wallet', 'new', folder, '--unsafe-password', password]);
    const [name = ''] = await readdir(folder);
    const keystoreFile = join(folder, name);
    // cast leaves the file readable by others.
    await chmod(keystoreFile, 0o400);
    const passwordFile = join(folder, 'password');
    await writeFile(passwordFile, `${password}\n`, { mode: 0o400 });
    const wallet = await loadMemberKey({ keystoreFile, passwordFile });
    await fund(wallet.address);
    await setMembers([...wallets.slice(0, 4), wallet]);

    const fromCast = voter(wallet);
    expect(await fromCast.vote(pool, report())).toMatchObject({ status: 'voted' });
    expect(fromCast.address).toBe(wallet.address.toLowerCase());
    const printed = inspect(fromCast, { depth: null, showHidden: true });
    expect(printed).not.toContain(wallet.privateKey.slice(2));
  } finally {
    await rm(folder, { recursive: true });
  }
});
