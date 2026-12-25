import { access, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const GROUP_AND_OTHERS = 0o077;

/** Reads a secret. Refuses a file that others can access or that could be committed. */
export async function readSecretFile(path: string): Promise<string> {
  const file = await realpath(path);
  const { mode } = await stat(file);
  if ((mode & GROUP_AND_OTHERS) !== 0) {
    throw new Error(`${path} must not be accessible by group or others`);
  }
  if (await isInGitWorkTree(dirname(file))) throw new Error(`${path} is inside a git work tree`);
  return (await readFile(file, 'utf8')).trim();
}

async function isInGitWorkTree(directory: string): Promise<boolean> {
  const hasGit = await access(join(directory, '.git')).then(
    () => true,
    () => false,
  );
  const parent = dirname(directory);
  return hasGit || (parent !== directory && (await isInGitWorkTree(parent)));
}
