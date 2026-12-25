import { parseArgs } from 'node:util';
import { isAddress } from 'ethers';
import { runChecks } from './check.ts';
import { computeReport } from './compute.ts';
import { loadConfig } from './ops/config.ts';
import { toJson } from './ops/json.ts';
import type { Hex } from './report/types.ts';

const USAGE = `usage: node src/cli.ts check
       node src/cli.ts compute --pool <address> --ref-slot <slot>`;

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

function parseCommand(): () => Promise<void> {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { pool: { type: 'string' }, 'ref-slot': { type: 'string' } },
    });
    const [command, ...rest] = positionals;
    const { pool, 'ref-slot': refSlot } = values;
    if (rest.length === 0 && command === 'check' && Object.keys(values).length === 0) return check;
    if (rest.length === 0 && command === 'compute' && pool !== undefined && refSlot !== undefined) {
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
