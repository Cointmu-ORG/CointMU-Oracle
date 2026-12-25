import { parseArgs } from 'node:util';
import { isAddress } from 'ethers';
import { runChecks } from './check.ts';
import { computeReport } from './compute.ts';
import { loadConfig } from './ops/config.ts';
import { toJson } from './ops/json.ts';
import { dryRun, vote } from './run.ts';
import type { Hex } from './report/types.ts';

const USAGE = `usage: node src/cli.ts check
       node src/cli.ts compute --pool <address> --ref-slot <slot>
       node src/cli.ts run [--dry-run]`;

async function check(): Promise<void> {
  const results = await runChecks(loadConfig(process.env));
  for (const { name, isOk, detail } of results) {
    console.log(`${isOk ? 'ok  ' : 'FAIL'}  ${name}: ${detail}`);
  }
  if (!results.every((result) => result.isOk)) process.exitCode = 1;
}

async function compute(pool: string, refSlot: string): Promise<void> {
  if (!isAddress(pool)) throw new Error('--pool must be an address');
  if (!/^\d{1,15}$/.test(refSlot)) throw new Error('--ref-slot must be a slot number');
  const address = pool.toLowerCase() as Hex;
  console.log(toJson(await computeReport(loadConfig(process.env), address, BigInt(refSlot)), 2));
}

async function run(mode: typeof vote): Promise<void> {
  const stop = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM'] as const) {
    process.once(name, () => {
      stop.abort();
    });
  }
  await mode(loadConfig(process.env), stop.signal);
  // Requests of a round that is still running would keep the process alive.
  process.exit();
}

function parseCommand(): () => Promise<void> {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        pool: { type: 'string' },
        'ref-slot': { type: 'string' },
        'dry-run': { type: 'boolean' },
      },
    });
    const { pool, 'ref-slot': refSlot } = values;
    const options = Object.keys(values).map((name) => `--${name}`);
    const command = [...positionals, ...options.sort()].join(' ');
    if (command === 'check') return check;
    if (command === 'run') return () => run(vote);
    if (command === 'run --dry-run') return () => run(dryRun);
    if (command === 'compute --pool --ref-slot' && pool !== undefined && refSlot !== undefined) {
      return () => compute(pool, refSlot);
    }
  } catch {
    // An unknown option. The usage below says what is allowed.
  }
  throw new Error(USAGE);
}

try {
  await parseCommand()();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
}
