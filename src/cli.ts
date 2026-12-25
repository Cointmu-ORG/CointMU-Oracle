import { runChecks } from './check.ts';
import { loadConfig } from './ops/config.ts';

const USAGE = 'usage: node src/cli.ts check';

async function check(): Promise<boolean> {
  const results = await runChecks(loadConfig(process.env));
  for (const { name, isOk, detail } of results) {
    console.log(`${isOk ? 'ok  ' : 'FAIL'}  ${name}: ${detail}`);
  }
  return results.every((result) => result.isOk);
}

try {
  if (process.argv.length !== 3 || process.argv[2] !== 'check') throw new Error(USAGE);
  if (!(await check())) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
}
