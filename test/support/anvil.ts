import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { JsonRpcProvider } from 'ethers';
import { z } from 'zod';
import { hexSchema } from '../../src/chain/hex.ts';
import type { Hex } from '../../src/report/types.ts';

const CHAIN_ID = 31337;
const DEPOSIT_CONTRACT = '0x00000000219ab540356cBB839Cbe05303d7705Fa';
/** First account of anvil's public test mnemonic. Anvil signs for it. */
const SENDER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
/** `forge script --json` prints the whole trace, contract code included. */
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const execFileAsync = promisify(execFile);
const scriptOutput = z.object({
  returns: z.object({
    committee: z.object({ value: hexSchema }),
    pool: z.object({ value: hexSchema }),
    impl: z.object({ value: hexSchema }),
  }),
});

export interface Anvil {
  url: string;
  chainId: number;
  /** Mines one block with this time and returns its hash. */
  mineAt: (timestamp: number) => Promise<Hex>;
  blockHash: (tag: number) => Promise<Hex>;
  /** Mines one block with this time and one transaction, sent by the deployer. */
  sendAt: (timestamp: number, to: string, data: string, value?: bigint) => Promise<void>;
  close: () => void;
}

/** Starts anvil on a free port. Its first block has the time `timestamp`. */
export async function startAnvil(timestamp: number): Promise<Anvil> {
  const args = ['--port', '0', '--chain-id', String(CHAIN_ID), '--timestamp', String(timestamp)];
  const child = spawn('anvil', args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const url = await new Promise<string>((resolve, reject) => {
    let output = '';
    child.on('error', reject);
    child.on('exit', () => {
      reject(new Error(`anvil stopped: ${output}`));
    });
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      const address = /Listening on (\S+)/.exec(output)?.[1];
      if (address !== undefined) resolve(`http://${address}`);
    });
  });
  const provider = new JsonRpcProvider(url, CHAIN_ID, { staticNetwork: true, cacheTimeout: -1 });
  // The pools only need code at the deposit contract's address. One STOP accepts every deposit.
  await provider.send('anvil_setCode', [DEPOSIT_CONTRACT, '0x00']);
  const blockHash = async (tag: number | 'latest'): Promise<Hex> => {
    const hash = (await provider.getBlock(tag))?.hash;
    if (typeof hash !== 'string') throw new Error(`anvil has no block ${String(tag)}`);
    return hexSchema.parse(hash);
  };
  return {
    url,
    chainId: CHAIN_ID,
    blockHash,
    mineAt: async (time) => {
      await provider.send('evm_setNextBlockTimestamp', [time]);
      await provider.send('evm_mine', []);
      return blockHash('latest');
    },
    sendAt: async (time, to, data, value = 0n) => {
      await provider.send('evm_setNextBlockTimestamp', [time]);
      const signer = await provider.getSigner(SENDER);
      await (await signer.sendTransaction({ to, data, value })).wait();
    },
    close: () => {
      provider.destroy();
      child.kill();
    },
  };
}

/** Runs test/chain/TestChain.s.sol and returns the addresses the tests need. */
export async function deployContracts(
  anvil: Anvil,
  genesisTime: number,
  poolCount = 1,
): Promise<{ committee: Hex; pool: Hex; implementation: Hex }> {
  const args = [
    ...['script', 'test/chain/TestChain.s.sol', '--sig', 'run(uint64,uint256)'],
    ...[String(genesisTime), String(poolCount), '--rpc-url', anvil.url, '--broadcast'],
    ...['--unlocked', '--sender', SENDER, '--slow', '--json'],
  ];
  const { stdout } = await execFileAsync('forge', args, { maxBuffer: MAX_OUTPUT_BYTES });
  const line = stdout.split('\n').find((text) => text.includes('"returns"'));
  const { returns } = scriptOutput.parse(JSON.parse(line ?? '{}'));
  return {
    committee: returns.committee.value,
    pool: returns.pool.value,
    implementation: returns.impl.value,
  };
}
