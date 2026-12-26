import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from './chain/connect.ts';
import { runChecks } from './check.ts';
import { Daemon } from './daemon.ts';
import { Alerts } from './ops/alerts.ts';
import { loadWebhookUrl, type Config } from './ops/config.ts';
import { logToStdout as log } from './ops/logger.ts';
import { loadMemberKey } from './vote/member-key.ts';
import { Voter } from './vote/voter.ts';

const ROUND_INTERVAL_MS = 12_000;

/** Votes for the reports of all pools until `signal` aborts. */
export async function vote(config: Config, signal: AbortSignal): Promise<void> {
  const { keyFiles, executionUrl, chainId, committee, maxFeePerGasCap } = config;
  if (keyFiles === null) {
    throw new Error('voting needs ORACLE_KEYSTORE_FILE and ORACLE_PASSWORD_FILE, or use --dry-run');
  }
  const wallet = await loadMemberKey(keyFiles);
  const cap = maxFeePerGasCap === null ? {} : { maxFeePerGasCap };
  const voter = new Voter({ executionUrl, chainId, committee, wallet, ...cap });
  try {
    await follow(config, signal, voter);
  } finally {
    voter.close();
  }
}

/**
 * Computes the reports of all pools and compares them with the members' votes until `signal`
 * aborts. Does not open the key and sends no transaction.
 */
export async function dryRun(config: Config, signal: AbortSignal): Promise<void> {
  await follow({ ...config, keyFiles: null }, signal, null);
}

async function follow(config: Config, signal: AbortSignal, voter: Voter | null): Promise<void> {
  const mode = voter ? `voting as ${voter.address}` : 'dry run';
  const alerts = new Alerts(log, await loadWebhookUrl(config));
  const results = await runChecks(config);
  for (const { name, isOk, detail } of results) {
    log(isOk ? 'info' : 'critical', 'check', { name, isOk, detail });
  }
  if (!results.every((result) => result.isOk)) throw new Error('not started: a check failed');

  const nodes = await connect(config);
  const daemon = new Daemon(config, nodes, { alerts, log, voter });
  alerts.send({ level: 'info', kind: 'start', message: `started, ${mode}` });
  // A slow pool stays in its round while newer ones start, so the last round is not enough.
  const running = new Set<Promise<unknown>>();
  while (!signal.aborted) {
    const { finished } = await daemon.round();
    running.add(finished);
    void finished.finally(() => running.delete(finished));
    await sleep(ROUND_INTERVAL_MS, undefined, { signal }).catch(() => undefined);
  }
  // A vote on its way needs the clients until it is mined.
  await Promise.all(running);
  alerts.send({ level: 'info', kind: 'stop', message: `stopped, ${mode}` });
  await alerts.flush();
  nodes.execution.close();
}
