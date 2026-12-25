import { execFile } from 'node:child_process';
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
