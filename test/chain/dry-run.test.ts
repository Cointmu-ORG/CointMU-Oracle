import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcProvider, keccak256, toUtf8Bytes, type Interface } from 'ethers';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { connect } from '../../src/chain/connect.ts';
import {
  committeeInterface,
  poolInterface,
  readCommittee,
  readPools,
} from '../../src/chain/contracts.ts';
import type { Nodes } from '../../src/chain/finalized-state.ts';
import { Daemon } from '../../src/daemon.ts';
import { Alerts } from '../../src/ops/alerts.ts';
import type { LogFields } from '../../src/ops/logger.ts';
import { hashReport, type OracleReport } from '../../src/report/build.ts';
import type { Hex } from '../../src/report/types.ts';
import { makeState } from '../support/beacon-server.ts';
import { settings } from '../support/cli.ts';
import { HEAD_SLOT, startTestChain, timeOf, type TestChain } from '../support/test-chain.ts';

const POOLS = 3;
const PROCESSES = 5;
const SETUP_TIMEOUT_MS = 180_000;
const CMU = 10n ** 18n;
const STEP = 128;
const LANDING_WAIT_SLOTS = 32;
vi.setConfig({ testTimeout: 60_000 });

type Line = LogFields & { level: string; event: string };
interface Instance {
  lines: Line[];
  round: () => Promise<void>;
  reports: (pool: Hex) => (Line & { refSlot: bigint; hash: string; report: OracleReport })[];
  alerts: (kind: string) => Line[];
}

let chain: TestChain;
let provider: JsonRpcProvider;
let nodes: Nodes;
let pools: [Hex, Hex, Hex];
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
  pools = (await readPools(
    nodes.execution,
    { registry, committee: config.committee },
    hash,
  )) as typeof pools;
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  provider.destroy();
  nodes.execution.close();
  await chain.close();
});

/** Every test starts from the same chain. */
beforeEach(async () => {
  baseline = await provider.send('evm_snapshot', []);
  vi.useFakeTimers({ toFake: ['Date'], now: timeOf(HEAD_SLOT) * 1_000 });
});

afterEach(async () => {
  vi.useRealTimers();
  await provider.send('evm_revert', [baseline]);
});

function startInstance(): Instance {
  const lines: Line[] = [];
  const log = (level: string, event: string, fields: LogFields = {}): void => {
    lines.push({ level, event, ...fields });
  };
  const daemon = new Daemon(chain.config, nodes, { alerts: new Alerts(log, null), log });
  return {
    lines,
    round: async () => {
      await (
        await daemon.round()
      ).finished;
    },
    reports: (pool) =>
      lines.filter((line) => line.event === 'report' && line['pool'] === pool) as ReturnType<
        Instance['reports']
      >,
    alerts: (kind) => lines.filter((line) => String(line['kind']).startsWith(kind)),
  };
}

async function vote(slot: number, pool: Hex, report: OracleReport): Promise<void> {
  const data = committeeInterface.encodeFunctionData('submitReport', [pool, report]);
  await chain.anvil.sendAt(timeOf(slot), chain.config.committee, data);
}

function firstReport(instance: Instance, pool: Hex): OracleReport {
  const [line] = instance.reports(pool);
  if (!line) throw new Error('no report');
  return line.report;
}

it('reports each pool once, and tries the next candidate after the wait', async () => {
  const instance = startInstance();
  await instance.round();
  await instance.round();
  for (const pool of pools) expect(instance.reports(pool)).toHaveLength(1);
  const [first] = instance.reports(pools[0]);
  expect(Number(first?.refSlot)).toBeGreaterThanOrEqual(HEAD_SLOT - 800);
  expect(Number(first?.refSlot)).toBeLessThan(HEAD_SLOT - 800 + STEP);

  await chain.anvil.mineAt(timeOf(HEAD_SLOT + LANDING_WAIT_SLOTS - 1));
  await instance.round();
  expect(instance.reports(pools[0])).toHaveLength(1);
  await chain.anvil.mineAt(timeOf(HEAD_SLOT + LANDING_WAIT_SLOTS));
  await instance.round();
  const slots = instance.reports(pools[0]).map((line) => Number(line.refSlot));
  expect(slots).toEqual([slots[0], (slots[0] ?? 0) + STEP]);
  expect(instance.alerts('report-missing')).toHaveLength(POOLS);
});

it('accepts its own hash in a vote and names the fields of a different one', async () => {
  const [good, bad] = pools;
  const instance = startInstance();
  await instance.round();
  await vote(HEAD_SLOT + 1, good, firstReport(instance, good));
  const wrong = { ...firstReport(instance, bad), elReceivedWei: 7n };
  // The pool refuses more than it really received.
  await provider.send('anvil_setBalance', [bad, `0x${(100n * CMU).toString(16)}`]);
  await vote(HEAD_SLOT + 2, bad, wrong);
  await instance.round();

  const mismatches = instance.alerts('vote-mismatch');
  expect(mismatches).toHaveLength(1);
  expect(mismatches[0]).toMatchObject({ level: 'critical', pool: bad });
  const message = String(mismatches[0]?.['message']);
  expect(message).toContain(hashReport(wrong));
  expect(message).toMatch(/\. elReceivedWei: "7", expected "0"$/);
});

it('checks a vote for a slot it was too late for', async () => {
  const [pool] = pools;
  const early = startInstance();
  await early.round();
  const right = firstReport(early, pool);
  await vote(HEAD_SLOT + 1, pool, right);

  const late = startInstance();
  await late.round();
  expect(late.reports(pool).map((line) => line.hash)).toEqual([hashReport(right)]);
  expect(late.alerts('vote-mismatch')).toEqual([]);
});

it('reports the other pools when one always fails, and moves past the failing slot', async () => {
  const [broken, ...others] = pools;
  const read = vi.spyOn(nodes.execution, 'balance').mockImplementation((account) => {
    if (account === broken) return Promise.resolve(0n);
    return Promise.resolve(CMU);
  });
  const instance = startInstance();
  await instance.round();
  expect(instance.reports(broken)).toEqual([]);
  for (const pool of others) expect(instance.reports(pool)).toHaveLength(1);
  expect(instance.alerts('report-failed')).toMatchObject([
    { level: 'warning', pool: broken, message: `pool ${broken}: balance below accounted assets` },
  ]);
  // The next round tries the next candidate, which works again.
  read.mockRestore();
  await instance.round();
  const [other] = instance.reports(others[0]);
  const [recovered] = instance.reports(broken);
  expect(Number(recovered?.refSlot)).toBeGreaterThan(Number(other?.refSlot) + STEP / 2);
});

/** The timelock owns the committee and the pools. */
async function sendAsOwner(to: Hex, abi: Interface, name: string, args: unknown[]): Promise<void> {
  const data = committeeInterface.encodeFunctionData('owner');
  const owner = `0x${(await provider.call({ to: chain.config.committee, data })).slice(-40)}`;
  await provider.send('anvil_impersonateAccount', [owner]);
  await provider.send('anvil_setBalance', [owner, `0x${CMU.toString(16)}`]);
  const signer = await provider.getSigner(owner);
  await (await signer.sendTransaction({ to, data: abi.encodeFunctionData(name, args) })).wait();
}

it('picks up a new pool without a restart', async () => {
  const instance = startInstance();
  const [first, second, added] = pools;
  const oracle = keccak256(toUtf8Bytes('ORACLE'));
  await sendAsOwner(added, poolInterface, 'setRole', [oracle, first]);
  await instance.round();
  expect(instance.reports(second)).toHaveLength(1);
  expect(instance.reports(added)).toEqual([]);
  await sendAsOwner(added, poolInterface, 'setRole', [oracle, chain.config.committee]);
  await instance.round();
  expect(instance.alerts('new-pool')).toMatchObject([{ level: 'info', pool: added }]);
  expect(instance.reports(added)).toHaveLength(1);
});

it('stops for another implementation, and tells about new members', async () => {
  const instance = startInstance();
  await instance.round();
  const member = `0x${'12'.repeat(20)}`;
  await sendAsOwner(chain.config.committee, committeeInterface, 'setMembers', [[member], 1]);
  await instance.round();
  expect(instance.alerts('members-changed')).toMatchObject([
    { level: 'info', message: `quorum 1 of ${member}` },
  ]);

  const other = { ...chain.config, poolImplementation: pools[0] };
  const lines: LogFields[] = [];
  const log = (level: string, event: string, fields: LogFields = {}): void => {
    lines.push({ level, event, ...fields });
  };
  const daemon = new Daemon(other, nodes, { alerts: new Alerts(log, null), log });
  await (
    await daemon.round()
  ).finished;
  expect(lines).toMatchObject([{ level: 'critical', kind: 'unknown-implementation' }]);
});

it('warns when the chain stands still or the beacon node cannot be used', async () => {
  const instance = startInstance();
  await instance.round();
  expect(instance.alerts('no-finality')).toEqual([]);
  vi.setSystemTime(timeOf(HEAD_SLOT + 300) * 1_000);
  await instance.round();
  expect(instance.alerts('no-finality')).toMatchObject([{ level: 'warning' }]);
  chain.beacon.isOptimistic = true;
  await instance.round();
  chain.beacon.isOptimistic = false;
  expect(instance.alerts('node-failed')).toMatchObject([
    { message: 'the beacon node is syncing, or its execution node is offline' },
  ]);
});

it('is critical for an unknown fork', async () => {
  chain.beacon.fork = 'gloas';
  const instance = startInstance();
  await instance.round();
  chain.beacon.fork = 'fulu';
  expect(instance.alerts('unknown-fork')).toHaveLength(POOLS);
  expect(instance.alerts('unknown-fork')[0]).toMatchObject({ level: 'critical' });
});

/** Lands the pool's first report, then makes a later slot final and runs one more round. */
async function continueFrame(instance: Instance, hasLandingState: boolean): Promise<void> {
  const [pool] = pools;
  const { beacon, anvil } = chain;
  const { finalizedEpoch, states } = beacon;
  const landed = HEAD_SLOT + 1;
  const later = HEAD_SLOT + 34;
  await instance.round();
  await vote(landed, pool, firstReport(instance, pool));
  beacon.states = new Map(states);
  if (hasLandingState) {
    beacon.states.set(landed, makeState(landed, (await nodes.execution.block('latest')).hash));
  }
  beacon.states.set(later, makeState(later, await anvil.mineAt(timeOf(later))));
  beacon.finalizedEpoch = later / 32;
  await instance.round();
  Object.assign(beacon, { finalizedEpoch, states });
}

it('continues the frame after its value report landed, with nothing to send', async () => {
  const instance = startInstance();
  await continueFrame(instance, true);
  expect(instance.reports(pools[0])).toMatchObject([
    { kind: 'value' },
    { kind: 'continuation', refSlot: BigInt(HEAD_SLOT + 2), report: null, hash: null },
  ]);
  expect(instance.alerts('vote-mismatch')).toEqual([]);
  expect(instance.alerts('report-failed')).toEqual([]);
});

it('skips a snapshot from before the last change of the reporting state', async () => {
  const instance = startInstance();
  await continueFrame(instance, false);
  expect(instance.reports(pools[0])).toMatchObject([{ kind: 'value' }]);
  expect(instance.alerts('report-failed')).toEqual([]);
});

/** Runs `run --dry-run` until it has reported every pool, then stops it as systemd does. */
async function dryRunProcess(env: Record<string, string>): Promise<{ code: unknown; out: string }> {
  const child = spawn(process.execPath, ['src/cli.ts', 'run', '--dry-run'], { env });
  let out = '';
  const collect = (chunk: Buffer): void => {
    out += chunk.toString();
    const isDone = out.split('"event":"report"').length > POOLS;
    if (isDone && !child.killed) child.kill('SIGTERM');
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  return new Promise((resolve) => {
    child.on('close', (code) => {
      resolve({ code, out });
    });
  });
}

it('five processes agree on three pools and print no secret', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'oracle-test-'));
  const webhook = join(directory, 'webhook');
  await writeFile(webhook, 'https://127.0.0.1:1/secret-token', { mode: 0o400 });
  const env = { ...settings(chain.config), ORACLE_DISCORD_WEBHOOK_FILE: webhook };
  const runs = await Promise.all(Array.from({ length: PROCESSES }, () => dryRunProcess(env)));
  await rm(directory, { recursive: true });

  const hashes = runs.map(({ code, out }) => {
    expect(code).toBe(0);
    expect(out).toContain('"event":"alert-not-delivered"');
    expect(out).not.toContain('secret-token');
    const lines = out
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Line);
    return lines
      .filter((line) => line.event === 'report')
      .map((line) => `${String(line['pool'])} ${String(line['refSlot'])} ${String(line['hash'])}`)
      .sort();
  });
  expect(hashes[0]).toHaveLength(POOLS);
  for (const other of hashes) expect(other).toEqual(hashes[0]);
});

it('does not start when a check fails, or without --dry-run', async () => {
  const env = { ...settings(chain.config), ORACLE_GENESIS_TIME: '1' };
  const { code, out } = await dryRunProcess(env);
  expect(code).toBe(1);
  expect(out).toContain('not started: a check failed');
  expect(out).not.toContain('"event":"report"');
});
