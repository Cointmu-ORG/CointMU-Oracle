import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from './chain/connect.ts';
import { runChecks } from './check.ts';
import { Daemon } from './daemon.ts';
import { Alerts } from './ops/alerts.ts';
import { loadWebhookUrl, type Config } from './ops/config.ts';
import { logToStdout as log } from './ops/logger.ts';

const ROUND_INTERVAL_MS = 12_000;

/**
 * Computes the reports of all pools and compares them with the members' votes until `signal`
 * aborts. Needs no key and sends no transaction.
 */
export async function dryRun(config: Config, signal: AbortSignal): Promise<void> {
  const alerts = new Alerts(log, await loadWebhookUrl(config));
  const results = await runChecks(config);
  for (const { name, isOk, detail } of results) {
    log(isOk ? 'info' : 'critical', 'check', { name, isOk, detail });
  }
  if (!results.every((result) => result.isOk)) throw new Error('not started: a check failed');

  const nodes = await connect(config);
  const daemon = new Daemon(config, nodes, { alerts, log });
  alerts.send({ level: 'info', kind: 'start', message: 'dry run started' });
  while (!signal.aborted) {
    await daemon.round();
    await sleep(ROUND_INTERVAL_MS, undefined, { signal }).catch(() => undefined);
  }
  alerts.send({ level: 'info', kind: 'stop', message: 'dry run stopped' });
  await alerts.flush();
  nodes.execution.close();
}
