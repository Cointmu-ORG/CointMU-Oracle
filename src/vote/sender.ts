import { setTimeout as sleep } from 'node:timers/promises';
import { isError, Transaction, type JsonRpcProvider, type Wallet } from 'ethers';
import { describeError } from '../chain/errors.ts';
import type { Hex } from '../report/types.ts';

/** With the doubling below, the last try offers 32 times the first fee. */
const MAX_REPLACEMENTS = 5;

export interface SendTiming {
  pollMs: number;
  /** How long a transaction may stay unmined before it is sent again with a higher fee. */
  replaceAfterMs: number;
}

export interface SenderOptions {
  provider: JsonRpcProvider;
  wallet: Wallet;
  chainId: number;
  timing: SendTiming;
  /** No transaction offers more than this, in wei per gas. */
  maxFeePerGasCap: bigint;
}

export interface Call {
  to: Hex;
  data: string;
  gasLimit: bigint;
}

interface Fees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/**
 * Sends the transactions of one key, one at a time. The nonce is always the next one the chain
 * expects, so a transaction left over from before a restart is replaced, never added to.
 */
export class Sender {
  readonly #provider: JsonRpcProvider;
  readonly #wallet: Wallet;
  readonly #chainId: number;
  readonly #timing: SendTiming;
  readonly #maxFeePerGasCap: bigint;

  constructor({ provider, wallet, chainId, timing, maxFeePerGasCap }: SenderOptions) {
    this.#provider = provider;
    this.#wallet = wallet;
    this.#chainId = chainId;
    this.#timing = timing;
    this.#maxFeePerGasCap = maxFeePerGasCap;
  }

  /** Gives transactions sent before a restart the time to be mined. */
  async settle(): Promise<void> {
    const next = await this.#nonce('pending');
    if (next > 0) await this.#isUsed(next - 1);
  }

  /** Returns the hash once the transaction is mined and did not revert. */
  async send(call: Call): Promise<Hex> {
    const nonce = await this.#nonce('latest');
    const hashes: Hex[] = [];
    let fees = await this.#suggestedFees();
    let problem = '';
    for (let replacements = 0; replacements <= MAX_REPLACEMENTS; replacements += 1) {
      if (replacements > 0) {
        const higher = this.#capped(higherFees(fees, await this.#suggestedFees()));
        if (!isReplacement(higher, fees)) {
          problem = `, and the fee cap of ${String(this.#maxFeePerGasCap)} wei per gas stops a higher offer${problem}`;
          break;
        }
        fees = higher;
      }
      const sent = await this.#broadcast({ ...call, ...fees, nonce });
      hashes.push(sent.hash);
      if (sent.error !== undefined) problem = `: ${describeError(sent.error)}`;
      // Nothing is on its way yet, so there is nothing to wait for.
      if (replacements === 0 && isError(sent.error, 'INSUFFICIENT_FUNDS')) break;
      const isLast = replacements === MAX_REPLACEMENTS;
      if (isError(sent.error, 'REPLACEMENT_UNDERPRICED') && !isLast) continue;
      if (await this.#isUsed(nonce)) return this.#mined(hashes);
    }
    throw new Error(`transaction with nonce ${String(nonce)} was not mined${problem}`);
  }

  /** Never throws: the node may have the transaction although the request failed. */
  async #broadcast(call: Call & Fees & { nonce: number }): Promise<{ hash: Hex; error?: unknown }> {
    const raw = await this.#wallet.signTransaction({ ...call, type: 2, chainId: this.#chainId });
    const hash = Transaction.from(raw).hash as Hex;
    try {
      await this.#provider.send('eth_sendRawTransaction', [raw]);
      return { hash };
    } catch (error) {
      return { hash, error };
    }
  }

  /** Waits until a transaction with this nonce is mined. False when that takes too long. */
  async #isUsed(nonce: number): Promise<boolean> {
    const deadline = performance.now() + this.#timing.replaceAfterMs;
    while ((await this.#nonce('latest')) <= nonce) {
      if (performance.now() >= deadline) return false;
      await sleep(this.#timing.pollMs);
    }
    return true;
  }

  async #mined(hashes: readonly Hex[]): Promise<Hex> {
    for (const hash of hashes) {
      const receipt = await guard('receipt', this.#provider.getTransactionReceipt(hash));
      if (receipt?.status === 0) throw new Error(`transaction ${hash} reverted`);
      if (receipt) return hash;
    }
    throw new Error('another transaction of this key was mined instead');
  }

  #nonce(tag: 'latest' | 'pending'): Promise<number> {
    return guard('nonce', this.#provider.getTransactionCount(this.#wallet.address, tag));
  }

  async #suggestedFees(): Promise<Fees> {
    const { maxFeePerGas, maxPriorityFeePerGas } = await guard('fees', this.#provider.getFeeData());
    if (maxFeePerGas === null || maxPriorityFeePerGas === null) {
      throw new Error('execution node: the chain has no EIP-1559 fees');
    }
    return this.#capped({ maxFeePerGas, maxPriorityFeePerGas });
  }

  #capped({ maxFeePerGas, maxPriorityFeePerGas }: Fees): Fees {
    const cap = (fee: bigint): bigint =>
      fee < this.#maxFeePerGasCap ? fee : this.#maxFeePerGasCap;
    return {
      maxFeePerGas: cap(maxFeePerGas),
      maxPriorityFeePerGas: cap(maxPriorityFeePerGas),
    };
  }
}

/** Nodes accept a replacement only when both fees rise by at least a tenth. */
function isReplacement(fees: Fees, last: Fees): boolean {
  return (
    fees.maxFeePerGas * 10n >= last.maxFeePerGas * 11n &&
    fees.maxPriorityFeePerGas * 10n >= last.maxPriorityFeePerGas * 11n
  );
}

function higherFees(last: Fees, suggested: Fees): Fees {
  const higher = (a: bigint, b: bigint): bigint => (a * 2n > b ? a * 2n : b) || 1n;
  return {
    maxFeePerGas: higher(last.maxFeePerGas, suggested.maxFeePerGas),
    maxPriorityFeePerGas: higher(last.maxPriorityFeePerGas, suggested.maxPriorityFeePerGas),
  };
}

/** Errors without their `cause`: the original can contain the node's URL. */
export async function guard<T>(what: string, request: Promise<T>): Promise<T> {
  return request.catch((error: unknown) => {
    throw new Error(`execution node: ${what}: ${describeError(error)}`);
  });
}
