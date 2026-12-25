import { execFile, spawn } from 'node:child_process';
import type { Config } from '../../src/ops/config.ts';

export function settings(config: Config): Record<string, string> {
  return {
    ORACLE_BEACON_URL: config.beaconUrl,
    ORACLE_EXECUTION_URL: config.executionUrl,
    ORACLE_CHAIN_ID: String(config.chainId),
    ORACLE_GENESIS_TIME: String(config.genesisTime),
    ORACLE_COMMITTEE: config.committee,
    ORACLE_POOL_IMPLEMENTATION: config.poolImplementation,
  };
}

/** Runs one command to its end. `code` is `undefined` on success. */
export async function runCli(
  args: string[],
  env: Record<string, string>,
): Promise<{ code: unknown; output: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['src/cli.ts', ...args], { env }, (error, stdout, stderr) => {
      resolve({ code: error?.code, output: stdout + stderr });
    });
  });
}

/** Runs `run` until it has logged `count` events of one kind, then stops it as systemd does. */
export async function runUntil(
  args: string[],
  env: Record<string, string>,
  { event, count }: { event: string; count: number },
): Promise<{ code: unknown; out: string }> {
  const child = spawn(process.execPath, ['src/cli.ts', 'run', ...args], { env });
  let out = '';
  const collect = (chunk: Buffer): void => {
    out += chunk.toString();
    const isDone = out.split(`"event":"${event}"`).length > count;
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
