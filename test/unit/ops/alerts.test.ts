import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Alerts } from '../../../src/ops/alerts.ts';
import type { LogFields } from '../../../src/ops/logger.ts';

const MINUTE_MS = 60_000;
const POOL_A = `0x${'aa'.repeat(20)}` as const;
const POOL_B = `0x${'bb'.repeat(20)}` as const;

let server: Server;
let status: number;
let bodies: string[];
let logged: LogFields[];
let url: string;

const log = (level: string, event: string, fields: LogFields = {}): void => {
  logged.push({ level, event, ...fields });
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  status = 204;
  bodies = [];
  logged = [];
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      bodies.push(body);
      response.writeHead(status).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/secret-token`;
});

afterEach(() => {
  vi.useRealTimers();
  server.close();
});

it('logs and posts an alert, without letting its text notify anyone', async () => {
  const alerts = new Alerts(log, url);
  alerts.send({ level: 'critical', kind: 'report-held', message: '@everyone', pool: POOL_A });
  await alerts.flush();
  expect(logged).toEqual([
    { level: 'critical', event: 'alert', kind: 'report-held', message: '@everyone', pool: POOL_A },
  ]);
  expect(JSON.parse(bodies[0] ?? '')).toEqual({
    content: `**critical** report-held · pool ${POOL_A}\n@everyone`,
    allowed_mentions: { parse: [] },
  });
});

it('repeats a problem once an hour per pool and kind, and every info message', () => {
  const alerts = new Alerts(log, null);
  const late = { level: 'warning', kind: 'late', message: '' } as const;
  alerts.send({ ...late, pool: POOL_A });
  alerts.send({ ...late, pool: POOL_A });
  alerts.send({ ...late, pool: POOL_B });
  alerts.send({ ...late, kind: 'other', pool: POOL_A });
  expect(logged).toHaveLength(3);
  vi.advanceTimersByTime(59 * MINUTE_MS);
  alerts.send({ ...late, pool: POOL_A });
  expect(logged).toHaveLength(3);
  vi.advanceTimersByTime(MINUTE_MS);
  alerts.send({ ...late, pool: POOL_A });
  expect(logged).toHaveLength(4);
  alerts.send({ level: 'info', kind: 'new-pool', message: '' });
  alerts.send({ level: 'info', kind: 'new-pool', message: '' });
  expect(logged).toHaveLength(6);
});

it.each([
  ['an HTTP error', () => (status = 429), 'Discord: HTTP 429'],
  ['no connection', () => server.close(), 'Discord: ECONNREFUSED'],
])('logs %s without the webhook URL', async (_name, breakDiscord, reason) => {
  breakDiscord();
  const alerts = new Alerts(log, url);
  alerts.send({ level: 'info', kind: 'start', message: 'started' });
  await alerts.flush();
  expect(logged.at(-1)).toMatchObject({ event: 'alert-not-delivered', kind: 'start', reason });
  expect(JSON.stringify(logged)).not.toContain('secret-token');
});
