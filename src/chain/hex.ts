import { hexlify } from 'ethers';
import { z } from 'zod';
import type { Hex } from '../report/types.ts';

export const toHex = (bytes: Uint8Array): Hex => hexlify(bytes) as Hex;

/** Hex text of any case, for example a checksummed address, as lowercase `Hex`. */
export const hexSchema = z
  .string()
  .regex(/^0x[0-9a-f]*$/i)
  .transform((value) => value.toLowerCase() as Hex);
