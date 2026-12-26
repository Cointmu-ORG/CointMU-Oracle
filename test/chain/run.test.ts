import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { encryptKeystoreJson, JsonRpcProvider, toQuantity, Wallet } from 'ethers';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { connect } from '../../src/chain/connect.ts';
import { committeeInterface, readCommittee, readPools } from '../../src/chain/contracts.ts';
import type { Nodes } from '../../src/chain/finalized-state.ts';
import { readPoolHead } from '../../src/chain/pool-snapshot.ts';
import type { Hex } from '../../src/report/types.ts';
import type { VoteResult } from '../../src/vote/voter.ts';
import { makeState } from '../support/beacon-server.ts';
import { runCli, runUntil, settings } from '../support/cli.ts';
import { sendAsOwner, startInstance, type Line } from '../support/instance.ts';
import { CMU_WEI } from '../support/snapshots.ts';
import { HEAD_SLOT, startTestChain, timeOf, type TestChain } from '../support/test-chain.ts';

const POOLS = 3;
const SETUP_TIMEOUT_MS = 180_000;
const LANDING_WAIT_SLOTS = 32;
const PASSWORD = 'password-of-the-test-key';
const VOTED: VoteResult = { status: 'voted', transactionHash: '0x01' };
vi.setConfig({ testTimeout: 120_000 });

let chain: TestChain;
let provider: JsonRpcProvider;
let nodes: Nodes;
let pools: Hex[];
let baseline: unknown;

beforeAll(async () => {
  chain = await startTestChain(POOLS);
  const { config, anvil } = chain;
  provider = new JsonRpcProvider(anvil.url, anvil.chainId, {
    staticNetwork: true,
    cacheTimeout: -1,
  });
  nodes = await connect(config);
  const { hash } = await nodes.execution.block('latest');
  const { registry } = await readCommittee(nodes.execution, config.committee, hash);
  pools = await readPools(nodes.execution, { registry, committee: config.committee }, hash);
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  provider.destroy();
  nodes.execution.close();
  await chain.close();
});

beforeEach(async () => {
  baseline = await provider.send('evm_snapshot', []);
});

afterEach(async () => {
  await provider.send('evm_revert', [baseline]);
});

const setMembers = (members: string[], quorum: number): Promise<void> =>
  sendAsOwner(provider, chain.config.committee, {
    to: chain.config.committee,
    abi: committeeInterface,
    name: 'setMembers',
    args: [members, quorum],
  });

/** An instance whose voter gives these answers for the first pool, and `VOTED` after them. */
function withAnswers(...answers: (VoteResult | Error)[]) {
  const slots: bigint[] = [];
  const voter = {
    vote: (pool: Hex, { refSlot }: { refSlot: bigint }): Promise<VoteResult> => {
      if (pool !== pools[0]) return Promise.resolve(VOTED);
      slots.push(refSlot);
      const answer = answers.shift() ?? VOTED;
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  };
  return { ...startInstance(chain.config, nodes, voter), slots };
}

it('votes once for a slot and then waits for the others', async () => {
  const { round, slots, lines } = withAnswers();
  await round();
  await round();
  expect(slots).toHaveLength(1);
  const [first] = lines.filter(({ event, pool }) => event === 'vote' && pool === pools[0]);
  expect(first).toMatchObject({ refSlot: slots[0], ...VOTED });
  await chain.anvil.mineAt(timeOf(HEAD_SLOT + LANDING_WAIT_SLOTS));
  await round();
  expect(slots).toEqual([slots[0], (slots[0] ?? 0n) + 128n]);
});

it.each(['already-voted', 'already-landed'] as const)(
  'takes %s as done, without an alert',
  async (reason) => {
    const { round, slots, alerts } = withAnswers({ status: 'skipped', reason });
    await round();
    await round();
    expect(slots).toHaveLength(1);
    expect(alerts('vote')).toEqual([]);
    expect(alerts('not-a-member')).toEqual([]);
  },
);

it('tries the same slot again after an error', async () => {
  const { round, slots, alerts } = withAnswers(new Error('execution node: nonce: ECONNREFUSED'));
  await round();
  await round();
  await round();
  expect(slots).toEqual([slots[0], slots[0]]);
  expect(alerts('vote-failed')).toMatchObject([
    { level: 'warning', pool: pools[0], message: 'execution node: nonce: ECONNREFUSED' },
  ]);
});

it('alerts when the pool would refuse the report, and tries the next slot', async () => {
  const rejected: VoteResult = { status: 'rejected', error: 'ReportsPaused()' };
  const { round, slots, alerts } = withAnswers(rejected);
  await round();
  await round();
  expect(slots).toEqual([slots[0], (slots[0] ?? 0n) + 128n]);
  expect(alerts('vote-rejected')).toMatchObject([{ level: 'critical', pool: pools[0] }]);
  expect(String(alerts('vote-rejected')[0]?.['message'])).toContain('ReportsPaused()');
});

it('comes back to a refused slot when all are refused', async () => {
  const rejected: VoteResult = { status: 'rejected', error: 'ReportsPaused()' };
  const { round, slots } = withAnswers(...Array.from({ length: 20 }, () => rejected));
  while (slots.length < 2 || slots.at(-1) !== slots[0]) await round();
  expect(slots.length).toBeGreaterThan(2);
  expect(new Set(slots).size).toBe(slots.length - 1);
});

it('warns when it is not a member, and votes again once the members changed', async () => {
  const { round, slots, alerts } = withAnswers({ status: 'skipped', reason: 'not-a-member' });
  await round();
  await round();
  expect(slots).toHaveLength(1);
  expect(alerts('not-a-member')).toMatchObject([{ level: 'warning', pool: pools[0] }]);
  await setMembers([`0x${'12'.repeat(20)}`], 1);
  await round();
  expect(slots).toEqual([slots[0], slots[0]]);
});

it('does not vote for a cached report from before the last change of the reporting state', async () => {
  const [pool] = pools;
  const { anvil, beacon, config } = chain;
  if (!pool) throw new Error('no pool');
  const [sender, other] = (await provider.send('eth_accounts', [])) as [string, string];
  // Without a time, the block gets the real time that passed since the last one.
  await provider.send('evm_setNextBlockTimestamp', [timeOf(HEAD_SLOT) + 1]);
  await setMembers([sender, other], 2);
  const { round, slots, reports } = withAnswers();
  await round();
  const landed = reports(pool)[0]?.report;
  if (!landed) throw new Error('no report');
  const vote = (report: object): string =>
    committeeInterface.encodeFunctionData('submitReport', [pool, report]);
  // Both votes in one slot, so that the next candidate is the first slot after it.
  await anvil.sendAt(timeOf(HEAD_SLOT + 1), config.committee, vote(landed));
  const signer = await provider.getSigner(other);
  await provider.send('evm_setNextBlockTimestamp', [timeOf(HEAD_SLOT + 1) + 1]);
  await (await signer.sendTransaction({ to: config.committee, data: vote(landed) })).wait();

  // Another member votes for that candidate, whose snapshot is still from before the landing.
  const candidate = HEAD_SLOT + 2;
  const early = { ...landed, refSlot: BigInt(candidate) };
  await anvil.sendAt(timeOf(candidate + 2), config.committee, vote(early));
  const { finalizedEpoch, states } = beacon;
  const next = candidate + 4;
  beacon.states = new Map(states).set(next, makeState(next, await anvil.mineAt(timeOf(next))));
  beacon.finalizedEpoch = candidate / 32;
  await round();
  expect(reports(pool).map(({ refSlot }) => refSlot)).toEqual([slots[0], BigInt(candidate)]);
  await anvil.mineAt(timeOf(HEAD_SLOT + LANDING_WAIT_SLOTS));
  await round();
  Object.assign(beacon, { finalizedEpoch, states });
  expect(slots).toHaveLength(1);
});

it('waits for the votes on their way before it stops', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'oracle-test-'));
  const files = {
    ORACLE_KEYSTORE_FILE: join(directory, 'key'),
    ORACLE_PASSWORD_FILE: join(directory, 'password'),
  };
  const { address, privateKey } = Wallet.createRandom();
  const json = await encryptKeystoreJson({ address, privateKey }, PASSWORD, {
    scrypt: { N: 1_024 },
  });
  await writeFile(files.ORACLE_KEYSTORE_FILE, json, { mode: 0o400 });
  await writeFile(files.ORACLE_PASSWORD_FILE, PASSWORD, { mode: 0o400 });
  await provider.send('anvil_setBalance', [address, toQuantity(CMU_WEI)]);
  await setMembers([address], 1);

  await provider.send('evm_setAutomine', [false]);
  // Stopped after its last report, when no vote can be mined yet.
  const env = { ...settings(chain.config), ...files };
  const stopped = runUntil([], env, { event: 'report', count: POOLS });
  while ((await provider.getTransactionCount(address, 'pending')) === 0) await sleep(50);
  await sleep(1_000);
  await provider.send('evm_setAutomine', [true]);
  await provider.send('evm_mine', []);
  const { code, out } = await stopped;
  await rm(directory, { recursive: true });
  expect(code).toBe(0);
  expect(out.split('"status":"voted"')).toHaveLength(POOLS + 1);
  expect(out.indexOf('"kind":"stop"')).toBeGreaterThan(out.lastIndexOf('"event":"vote"'));
});

it('three processes with a key each land the report of every pool and print no secret', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'oracle-test-'));
  const passwordFile = join(directory, 'password');
  await writeFile(passwordFile, `${PASSWORD}\n`, { mode: 0o400 });
  const wallets = Array.from({ length: 3 }, () => Wallet.createRandom());
  const environments = await Promise.all(
    wallets.map(async (wallet, i) => {
      const { address, privateKey } = wallet;
      const keystore = join(directory, `key-${String(i)}`);
      const json = await encryptKeystoreJson({ address, privateKey }, PASSWORD, {
        scrypt: { N: 1_024 },
      });
      await writeFile(keystore, json, { mode: 0o400 });
      await provider.send('anvil_setBalance', [address, toQuantity(CMU_WEI)]);
      return {
        ...settings(chain.config),
        ORACLE_KEYSTORE_FILE: keystore,
        ORACLE_PASSWORD_FILE: passwordFile,
      };
    }),
  );
  await setMembers(
    wallets.map((wallet) => wallet.address),
    2,
  );
  const target = { event: 'vote', count: POOLS };
  const runs = await Promise.all(environments.map((env) => runUntil([], env, target)));

  const { hash } = await nodes.execution.block('latest');
  for (const pool of pools) {
    const { progress } = await readPoolHead(nodes.execution, nodes.clock, pool, hash);
    expect(progress.lastValueRefSlot).toBeGreaterThan(BigInt(HEAD_SLOT - 801));
  }
  for (const [i, { code, out }] of runs.entries()) {
    expect(code).toBe(0);
    expect(out).toContain(`voting as ${String(wallets[i]?.address.toLowerCase())}`);
    expect(out).not.toContain(PASSWORD);
    expect(out).not.toContain(wallets[i]?.privateKey.slice(2));
    const votes = out
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Line)
      .filter((line) => line.event === 'vote');
    for (const { status, reason } of votes) {
      expect(['voted', 'already-landed']).toContain(status === 'voted' ? status : reason);
    }
  }

  const [env] = environments;
  if (!env) throw new Error('no environment');
  await chmod(passwordFile, 0o444);
  const refused = await runCli(['check'], env);
  await rm(directory, { recursive: true });
  expect(refused.code).toBe(1);
  expect(refused.output).toMatch(
    /FAIL {2}member key: password file: must be readable by its owner/,
  );
});
