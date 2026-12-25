/**
 * Short text for an error of a node request. The full message of `ethers` and `fetch` errors can
 * contain the node's URL, which may hold an access token.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  if ('shortMessage' in error && typeof error.shortMessage === 'string') return error.shortMessage;
  const source = error.cause instanceof Error ? error.cause : error;
  if ('code' in source && typeof source.code === 'string') return source.code;
  return error.name;
}
