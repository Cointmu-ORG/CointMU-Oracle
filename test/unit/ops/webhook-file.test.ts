import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadWebhookUrl } from '../../../src/ops/config.ts';

const URL_TEXT = 'https://example.org/secret-token';
let directory: string;
let file: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'oracle-test-'));
  file = join(directory, 'webhook');
  await writeFile(file, `${URL_TEXT}\n`, { mode: 0o400 });
});

afterEach(() => rm(directory, { recursive: true }));

const load = (path: string | null): Promise<string | null> =>
  loadWebhookUrl({ discordWebhookFile: path });

it('reads the URL, and needs none', async () => {
  expect(await load(file)).toBe(URL_TEXT);
  expect(await load(null)).toBeNull();
});

it.each([0o440, 0o404, 0o420])('refuses mode %o', async (mode) => {
  await chmod(file, mode);
  await expect(load(file)).rejects.toThrow('must not be accessible by group or others');
});

it('refuses a file in a git work tree, also through a link', async () => {
  await mkdir(join(directory, 'repo', 'config'), { recursive: true });
  // A worktree has a `.git` file, a clone a directory.
  await writeFile(join(directory, 'repo', '.git'), '');
  const inside = join(directory, 'repo', 'config', 'webhook');
  await writeFile(inside, URL_TEXT, { mode: 0o400 });
  await symlink(inside, join(directory, 'link'));
  await expect(load(inside)).rejects.toThrow('inside a git work tree');
  await expect(load(join(directory, 'link'))).rejects.toThrow('inside a git work tree');
});

it('does not repeat a wrong content', async () => {
  await rm(file);
  await writeFile(file, 'http://example.org/secret-token', { mode: 0o400 });
  const error = await load(file).catch((reason: unknown) => String(reason));
  expect(error).toContain('must contain one https URL');
  expect(error).not.toContain('secret-token');
});
