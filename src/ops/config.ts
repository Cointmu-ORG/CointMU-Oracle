import { isAddress } from 'ethers';
import { z } from 'zod';
import type { Hex } from '../report/types.ts';
import { readSecretFile } from './secret-file.ts';

const nodeUrl = z
  .url({ protocol: /^https?$/ })
  .refine((value) => {
    const { username, password } = new URL(value);
    return username === '' && password === '';
  }, 'must not contain credentials')
  .transform((value) => value.replace(/\/+$/, ''));

const address = z
  .string()
  .refine((value) => isAddress(value), 'must be an address')
  .transform((value) => value.toLowerCase() as Hex);

const positiveInteger = z
  .string()
  .regex(/^[1-9]\d*$/, 'must be a positive whole number')
  .transform(Number)
  .refine(Number.isSafeInteger, 'is too large');

const environment = z.object({
  ORACLE_BEACON_URL: nodeUrl,
  ORACLE_EXECUTION_URL: nodeUrl,
  ORACLE_CHAIN_ID: positiveInteger,
  ORACLE_GENESIS_TIME: positiveInteger,
  ORACLE_COMMITTEE: address,
  ORACLE_POOL_IMPLEMENTATION: address,
  ORACLE_DISCORD_WEBHOOK_FILE: z.string().min(1).optional(),
});

export interface Config {
  beaconUrl: string;
  executionUrl: string;
  chainId: number;
  /** Beacon genesis time in Unix seconds. The pools are built with the same value. */
  genesisTime: number;
  committee: Hex;
  /** The only pool implementation this instance reports for. */
  poolImplementation: Hex;
  /** File with the Discord webhook URL. `null` = alerts go to the log only. */
  discordWebhookFile: string | null;
}

/** Reads the settings. The error names the wrong variables but never their values. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = environment.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map(
      (issue) => `${issue.path.join('.')}: ${issue.message}`,
    );
    throw new Error(`invalid configuration: ${problems.join('; ')}`);
  }
  return {
    beaconUrl: result.data.ORACLE_BEACON_URL,
    executionUrl: result.data.ORACLE_EXECUTION_URL,
    chainId: result.data.ORACLE_CHAIN_ID,
    genesisTime: result.data.ORACLE_GENESIS_TIME,
    committee: result.data.ORACLE_COMMITTEE,
    poolImplementation: result.data.ORACLE_POOL_IMPLEMENTATION,
    discordWebhookFile: result.data.ORACLE_DISCORD_WEBHOOK_FILE ?? null,
  };
}

/** The Discord webhook URL, or `null` without one. The error never contains the file's content. */
export async function loadWebhookUrl({
  discordWebhookFile,
}: Pick<Config, 'discordWebhookFile'>): Promise<string | null> {
  if (discordWebhookFile === null) return null;
  const url = await readSecretFile(discordWebhookFile);
  if (!z.url({ protocol: /^https$/ }).safeParse(url).success) {
    throw new Error(`${discordWebhookFile} must contain one https URL`);
  }
  return url;
}
