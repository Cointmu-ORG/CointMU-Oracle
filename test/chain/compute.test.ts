import { Interface, JsonRpcProvider } from 'ethers';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { oracleCommitteeAbi } from '../../src/abi/oracle-committee.ts';
import { readCommittee, readPools } from '../../src/chain/contracts.ts';
import { ExecutionClient } from '../../src/chain/execution-client.ts';
import type { Hex } from '../../src/report/types.ts';
import { makeState } from '../support/beacon-server.ts';
import { runCli, settings } from '../support/cli.ts';
import {
  FINALIZED_SLOT,
  HEAD_SLOT,
  startTestChain,
  timeOf,
  type TestChain,
} from '../support/test-chain.ts';

const SETUP_TIMEOUT_MS = 180_000;
/** Every command starts a new Node.js process. */
const TEST_TIMEOUT_MS = 60_000;
vi.setConfig({ testTimeout: TEST_TIMEOUT_MS });
const committee = new Interface(oracleCommitteeAbi);
let chain: TestChain;
let pool: Hex;

beforeAll(async () => {
  chain = await startTestChain(1);
  const { config, anvil } = chain;
  const execution = new ExecutionClient(anvil.url, anvil.chainId);
  const hash = await anvil.blockHash(await blockNumber());
  const { registry } = await readCommittee(execution, config.committee, hash);
  const [first] = await readPools(execution, { registry, committee: config.committee }, hash);
  execution.close();
  if (!first) throw new Error('no pool');
  pool = first;
}, SETUP_TIMEOUT_MS);

afterAll(() => chain.close());

async function blockNumber(): Promise<number> {
  const provider = new JsonRpcProvider(chain.anvil.url, chain.anvil.chainId);
  const number = await provider.getBlockNumber();
  provider.destroy();
  return number;
}

const compute = (refSlot: number | string, address: string = pool) =>
  runCli(['compute', '--pool', address, '--ref-slot', String(refSlot)], settings(chain.config));

it('prints the report the pool accepts, then a continuation with nothing to send', async () => {
  const { code, output } = await compute(FINALIZED_SLOT);
  expect(code).toBeUndefined();
  const value = JSON.parse(output) as { kind: string; hash: string; report: object };
  expect(value.kind).toBe('value');

  const { anvil, beacon, config } = chain;
  const vote = committee.encodeFunctionData('submitReport', [pool, value.report]);
  await anvil.sendAt(timeOf(HEAD_SLOT + 1), config.committee, vote);
  const provider = new JsonRpcProvider(anvil.url, anvil.chainId);
  const [log] = await provider.getLogs({ address: config.committee, fromBlock: 'latest' });
  provider.destroy();
  expect(log && committee.parseLog(log)?.args['reportHash']).toBe(value.hash);

  const later = HEAD_SLOT + 34;
  beacon.states.set(later, makeState(later, await anvil.mineAt(timeOf(later))));
  beacon.finalizedEpoch = later / 32;
  expect(JSON.parse((await compute(later)).output)).toEqual({
    pool,
    refSlot: String(later),
    kind: 'continuation',
    report: null,
    hash: null,
  });
});

it('refuses a slot that is not final, and wrong arguments', async () => {
  expect(await compute(20_000)).toMatchObject({
    code: 1,
    output: expect.stringMatching(/^slot 20000 is not final/) as string,
  });
  expect((await compute('0x10')).output).toContain('--ref-slot must be a slot number');
  expect((await compute(1, 'pool')).output).toContain('--pool must be an address');
  const { code, output } = await runCli(['compute', '--slot', '1'], settings(chain.config));
  expect(code).toBe(1);
  expect(output).toMatch(/^usage: /);
});

it('refuses pools that run another implementation', async () => {
  const env = { ...settings(chain.config), ORACLE_POOL_IMPLEMENTATION: pool };
  const args = ['compute', '--pool', pool, '--ref-slot', String(FINALIZED_SLOT)];
  const { code, output } = await runCli(args, env);
  expect(code).toBe(1);
  expect(output).toMatch(/^pool implementation is 0x\w{40}, expected 0x\w{40}/);
});
