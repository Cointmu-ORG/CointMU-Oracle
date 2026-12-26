import { Wallet } from 'ethers';
import { readSecretFile } from '../ops/secret-file.ts';

export interface KeyFiles {
  /** Encrypted keystore, as `cast wallet new <folder>` writes it, after `chmod 0400`. */
  keystoreFile: string;
  passwordFile: string;
}

/** Opens the member's key. Errors name the file at fault, never what is in it. */
export async function loadMemberKey(files: KeyFiles): Promise<Wallet> {
  const keystore = await readSecretFile('keystore file', files.keystoreFile);
  const password = (await readSecretFile('password file', files.passwordFile)).replace(
    /\r?\n$/,
    '',
  );
  try {
    const { privateKey } = await Wallet.fromEncryptedJson(keystore, password);
    return new Wallet(privateKey);
  } catch {
    // No `cause`: errors of a parser can quote its input.
    throw new Error('the keystore does not open with this password');
  }
}
