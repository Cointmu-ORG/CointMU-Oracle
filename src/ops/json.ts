/** JSON text with every `bigint` as a decimal string. */
export function toJson(value: unknown, indent?: number): string {
  const replacer = (_key: string, item: unknown): unknown =>
    typeof item === 'bigint' ? String(item) : item;
  return JSON.stringify(value, replacer, indent);
}
