import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { encryptKeystoreJson, Wallet } from 'ethers';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadMemberKey, type KeyFiles } from '../../../src/vote/member-key.ts';

const PASSWORD = 'test-password-of-this-file';
const CHEAP_SCRYPT = { scrypt: { N: 2, r: 8, p: 1 } };
const OWNER_READ = 0o400;

let directory: string;
let files: KeyFiles;
let wallet: Wallet;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'oracle-key-'));
  files = { keystoreFile: join(directory, 'member'), passwordFile: join(directory, 'password') };
  wallet = new Wallet(Wallet.createRandom().privateKey);
  const keystore = await encryptKeystoreJson(wallet, PASSWORD, CHEAP_SCRYPT);
  await writeFile(files.keystoreFile, keystore, { mode: OWNER_READ });
  await writeFile(files.passwordFile, `${PASSWORD}\n`, { mode: OWNER_READ });
});

afterEach(async () => {
  await rm(directory, { recursive: true });
});

async function failure(): Promise<string> {
  const error: unknown = await loadMemberKey(files).catch((reason: unknown) => reason);
  if (!(error instanceof Error)) throw new Error('the key was accepted');
  // With all properties and causes, as a careless logger would print it.
  const text = inspect(error, { depth: null, showHidden: true });
  expect(text).not.toContain(PASSWORD);
  expect(text).not.toContain(wallet.privateKey.slice(2));
  return error.message;
}

it('opens the keystore with the password in the file', async () => {
  expect((await loadMemberKey(files)).address).toBe(wallet.address);
});

it.each(['keystoreFile', 'passwordFile'] as const)('refuses a %s others can read', async (name) => {
  for (const mode of [0o440, 0o404]) {
    await chmod(files[name], mode);
    expect(await failure()).toMatch(/must be readable by its owner only/);
  }
});

it.each(['keystoreFile', 'passwordFile'] as const)('refuses a %s in a git tree', async (name) => {
  // A linked worktree has a `.git` file instead of a folder.
  await writeFile(join(directory, '.git'), '');
  const outside = await mkdtemp(join(tmpdir(), 'oracle-link-'));
  try {
    // The other file moves out, and a link does not hide where this one is.
    const other = name === 'keystoreFile' ? 'passwordFile' : 'keystoreFile';
    await writeFile(join(outside, 'other'), 'x', { mode: OWNER_READ });
    await symlink(files[name], join(outside, 'link'));
    files = { ...files, [name]: join(outside, 'link'), [other]: join(outside, 'other') };
    expect(await failure()).toMatch(/is inside a git work tree/);
  } finally {
    await rm(outside, { recursive: true });
  }
});

it('names a file that is missing or not a file', async () => {
  const present = files;
  files = { ...present, keystoreFile: join(directory, 'absent') };
  expect(await failure()).toMatch(/keystore file: ENOENT/);
  await mkdir(join(directory, 'folder'), { mode: 0o700 });
  files = { ...present, passwordFile: join(directory, 'folder') };
  expect(await failure()).toMatch(/password file: .*not a file/);
});

it('does not repeat the contents of files it cannot use', async () => {
  await chmod(files.passwordFile, 0o600);
  await writeFile(files.passwordFile, `${PASSWORD}-wrong`);
  expect(await failure()).toBe('the keystore does not open with this password');

  // The two files swapped: the "keystore" is then the password.
  files = { keystoreFile: files.passwordFile, passwordFile: files.keystoreFile };
  expect(await failure()).toBe('the keystore does not open with this password');
});
