import {
  FetchRequest,
  JsonRpcProvider,
  Network,
  Result,
  type Interface,
  type Log,
  type ParamType,
} from 'ethers';
import type { z } from 'zod';
import type { Hex } from '../report/types.ts';
import { describeError } from './errors.ts';
import { hexSchema } from './hex.ts';

const REQUEST_TIMEOUT_MS = 30_000;

export interface ExecutionBlock {
  hash: Hex;
  number: number;
  timestamp: number;
}

/** Position of a value inside a storage slot. `offsetBytes` counts from the low end. */
export interface StoragePosition {
  slot: string;
  offsetBytes: number;
  sizeBytes: number;
}

/**
 * Reads one execution node. State is read at a block hash, never at `latest`. Errors name the
 * request, never the node's URL.
 */
export class ExecutionClient {
  readonly #provider: JsonRpcProvider;

  constructor(url: string, chainId: number) {
    const request = new FetchRequest(url);
    request.timeout = REQUEST_TIMEOUT_MS;
    const network = Network.from(chainId);
    // No cache: a read right after a new block must not return the block before it.
    const options = { staticNetwork: network, cacheTimeout: -1 };
    this.#provider = new JsonRpcProvider(request, network, options);
  }

  close(): void {
    this.#provider.destroy();
  }

  async chainId(): Promise<number> {
    return Number(await this.#guard('eth_chainId', this.#provider.send('eth_chainId', [])));
  }

  async block(tag: Hex | number | 'latest'): Promise<ExecutionBlock> {
    const block = await this.#guard('block', this.#provider.getBlock(tag));
    if (!block) throw new Error(`execution node: block ${String(tag)} is unknown`);
    return {
      hash: hexSchema.parse(block.hash),
      number: block.number,
      timestamp: block.timestamp,
    };
  }

  /** The balance of `account`. Fails when the node no longer has the state of that block. */
  async balance(account: Hex, blockHash: Hex): Promise<bigint> {
    return this.#guard('eth_getBalance', this.#provider.getBalance(account, blockHash));
  }

  /** An unsigned integer in the storage of `account`. */
  async stored(account: Hex, position: StoragePosition, blockHash: Hex): Promise<bigint> {
    const storage = this.#provider.getStorage(account, position.slot, blockHash);
    const word = BigInt(await this.#guard('eth_getStorageAt', storage));
    return BigInt.asUintN(position.sizeBytes * 8, word >> BigInt(position.offsetBytes * 8));
  }

  /** Logs with these first topics in the blocks `fromBlock` to `toBlock`, both included. */
  async logs(account: Hex, topics: string[], fromBlock: number, toBlock: number): Promise<Log[]> {
    const filter = { address: account, topics, fromBlock, toBlock };
    return this.#guard('eth_getLogs', this.#provider.getLogs(filter));
  }

  /** The call data of a mined transaction. */
  async transactionData(hash: string): Promise<string> {
    const name = 'eth_getTransactionByHash';
    const transaction = await this.#guard(name, this.#provider.getTransaction(hash));
    if (!transaction) throw new Error(`execution node: transaction ${hash} is unknown`);
    return transaction.data;
  }

  /** Calls a view function. Structs become objects, and `schema` checks the result. */
  async call<T>(
    target: { address: Hex; abi: Interface; blockHash: Hex },
    name: string,
    args: unknown[],
    schema: z.ZodType<T>,
  ): Promise<T> {
    const { address, abi, blockHash } = target;
    const data = abi.encodeFunctionData(name, args);
    const request = this.#provider.call({ to: address, data, blockTag: blockHash });
    const returned = await this.#guard(name, request);
    if (returned === '0x') throw new Error(`execution node: ${name}: no contract at ${address}`);
    const values = abi.decodeFunctionResult(name, returned);
    const outputs = abi.getFunction(name)?.outputs ?? [];
    const [only] = outputs;
    const isSingle = only !== undefined && outputs.length === 1;
    return schema.parse(isSingle ? plain(only, values[0]) : struct(outputs, values));
  }

  async #guard<T>(what: string, request: Promise<T>): Promise<T> {
    // No `cause`: the original error can contain the node's URL.
    return request.catch((error: unknown) => {
      throw new Error(`execution node: ${what}: ${describeError(error)}`);
    });
  }
}

/** Turns decoded values of `ethers` into plain arrays, and structs into plain objects. */
function plain(type: ParamType, value: unknown): unknown {
  if (!(value instanceof Result)) return value;
  const { arrayChildren } = type;
  if (arrayChildren) return value.toArray().map((item) => plain(arrayChildren, item));
  return struct(type.components ?? [], value);
}

function struct(fields: readonly ParamType[], values: Result): Record<string, unknown> {
  return Object.fromEntries(fields.map((field, i) => [field.name, plain(field, values[i])]));
}
