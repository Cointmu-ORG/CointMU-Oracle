import { constants } from 'node:fs';
import { access, open, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describeError } from '../chain/errors.ts';

const GROUP_AND_OTHERS = 0o077;

/** Reads a file only its owner can read. Errors contain `name`, never what is in the file. */
export async function readSecretFile(name: string, path: string): Promise<string> {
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
