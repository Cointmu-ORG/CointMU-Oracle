import { constants } from 'node:fs';
import { access, open, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Wallet } from 'ethers';
import { describeError } from '../chain/errors.ts';

const GROUP_AND_OTHERS = 0o077;

export interface KeyFiles {
  /** Encrypted keystore, as `cast wallet new <folder>` writes it, after `chmod 0400`. */
  keystoreFile: string;
  passwordFile: string;
}

/** Opens the member's key. Errors name the file at fault, never what is in it. */
export async function loadMemberKey(files: KeyFiles): Promise<Wallet> {
  const keystore = await readSecret('keystore file', files.keystoreFile);
  const password = (await readSecret('password file', files.passwordFile)).replace(/\r?\n$/, '');
  try {
    const { privateKey } = await Wallet.fromEncryptedJson(keystore, password);
    return new Wallet(privateKey);
  } catch {
    // No `cause`: errors of a parser can quote its input.
    throw new Error('the keystore does not open with this password');
  }
}

async function readSecret(name: string, path: string): Promise<string> {
  try {
    const realPath = await realpath(path);
    await refuseGitTree(dirname(realPath));
    // Checked and read through one handle, so the file cannot be swapped in between.
    await using file = await open(realPath, constants.O_RDONLY | constants.O_NONBLOCK);
    const stats = await file.stat();
    if (!stats.isFile()) throw new SecretFileError('is not a file');
    if ((stats.mode & GROUP_AND_OTHERS) !== 0) {
      throw new SecretFileError('must be readable by its owner only (chmod 0400)');
    }
    return await file.readFile('utf8');
  } catch (error) {
    const problem = error instanceof SecretFileError ? error.message : describeError(error);
    throw new Error(`${name}: ${problem}`, { cause: error });
  }
}

class SecretFileError extends Error {}

/** A key inside a work tree is one `git add` away from being published. */
async function refuseGitTree(folder: string): Promise<void> {
  const hasGit = await access(join(folder, '.git')).then(
    () => true,
    () => false,
  );
  if (hasGit) throw new SecretFileError('is inside a git work tree');
  if (dirname(folder) !== folder) await refuseGitTree(dirname(folder));
}
