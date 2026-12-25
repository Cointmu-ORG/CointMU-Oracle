import { describe, expect, it } from 'vitest';
import { findPosition, parseBaseSlot, type StorageLayout } from '../../scripts/storage-layout.ts';

const layout: StorageLayout = {
  storage: [{ label: 'layout', slot: '0', offset: 0, type: 'outer' }],
  types: {
    outer: {
      numberOfBytes: '128',
      members: [
        { label: 'packed', slot: '1', offset: 16, type: 'uint64' },
        { label: 'params', slot: '2', offset: 0, type: 'inner' },
      ],
    },
    inner: {
      numberOfBytes: '64',
      members: [{ label: 'timeout', slot: '1', offset: 24, type: 'uint64' }],
    },
    uint64: { numberOfBytes: '8' },
  },
};

describe('findPosition', () => {
  it('returns slot, offset and size of a packed field', () => {
    expect(findPosition(layout, ['layout', 'packed'])).toEqual({
      slot: 1n,
      offsetBytes: 16,
      sizeBytes: 8,
    });
  });

  it('adds the slots of nested structs', () => {
    expect(findPosition(layout, ['layout', 'params', 'timeout'])).toEqual({
      slot: 3n,
      offsetBytes: 24,
      sizeBytes: 8,
    });
  });

  it.each([[['layout', 'renamed']], [['layout', 'packed', 'deeper']], [[]]])(
    'refuses the unknown path %j',
    (path) => {
      expect(() => findPosition(layout, path)).toThrow();
    },
  );
});

describe('parseBaseSlot', () => {
  const line = `bytes32 internal constant STORAGE_SLOT = 0x${'0'.repeat(62)}ff;`;

  it('reads the constant', () => {
    expect(parseBaseSlot(`// comment\n${line}\n`)).toBe(255n);
  });

  it('refuses a source with no constant or with two', () => {
    expect(() => parseBaseSlot('')).toThrow('found 0');
    expect(() => parseBaseSlot(`${line}\n${line}`)).toThrow('found 2');
  });
});
