import { describeError } from '../chain/errors.ts';

const TIMEOUT_MS = 10_000;
/** Discord refuses longer messages. */
const MAX_LENGTH = 2_000;

/** Posts one message. The error never contains the URL, which is a secret. */
export async function postToDiscord(webhookUrl: string, text: string): Promise<void> {
  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // Texts from the chain must not be able to notify anyone.
    body: JSON.stringify({ content: text.slice(0, MAX_LENGTH), allowed_mentions: { parse: [] } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((error: unknown) => {
    throw new Error(`Discord: ${describeError(error)}`);
  });
  if (!response.ok) throw new Error(`Discord: HTTP ${String(response.status)}`);
}
