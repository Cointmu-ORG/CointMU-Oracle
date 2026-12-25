/** One struct member as solc describes it. `offset` counts bytes from the low end of the slot. */
interface Member {
  label: string;
  slot: string;
  offset: number;
  type: string;
}

interface MemberType {
  numberOfBytes: string;
  members?: Member[];
}

export interface StorageLayout {
  storage: Member[];
  types: Record<string, MemberType>;
}

export interface StoragePosition {
  slot: bigint;
  offsetBytes: number;
  sizeBytes: number;
}

/**
 * Finds a field by its path, for example `['layout', 'params', 'exitRequestTimeout']`.
 * `slot` is relative to the first variable of the layout.
 */
export function findPosition(layout: StorageLayout, path: readonly string[]): StoragePosition {
  let members: Member[] | undefined = layout.storage;
  let position: StoragePosition | undefined;
  for (const label of path) {
    const member: Member | undefined = members?.find((candidate) => candidate.label === label);
    const type: MemberType | undefined = member && layout.types[member.type];
    if (!member || !type)
      throw new Error(`storage layout has no field ${path.join('.')} (missing: ${label})`);
    position = {
      slot: (position?.slot ?? 0n) + BigInt(member.slot),
      offsetBytes: member.offset,
      sizeBytes: Number(type.numberOfBytes),
    };
    members = type.members;
  }
  if (!position) throw new Error('empty storage path');
  return position;
}

/** Reads the ERC-7201 base slot of the pool's state from the contract source. */
export function parseBaseSlot(source: string): bigint {
  const matches = [...source.matchAll(/\bSTORAGE_SLOT = (0x[0-9a-f]{64});/g)];
  const [value] = matches.map((match) => match[1]);
  if (matches.length !== 1 || value === undefined) {
    throw new Error(`expected one STORAGE_SLOT constant, found ${String(matches.length)}`);
  }
  return BigInt(value);
}
