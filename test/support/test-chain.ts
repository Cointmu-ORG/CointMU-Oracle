import type { Config } from '../../src/ops/config.ts';
import { deployContracts, startAnvil, type Anvil } from './anvil.ts';
import { makeState, startBeacon, type FakeBeacon } from './beacon-server.ts';

export const GENESIS_TIME = 1_800_000_000;
export const DEPLOY_SLOT = 9_000;
/** Blocks with a beacon state. The candidates between them are empty slots. */
const STATE_SLOTS = [9_140, 9_300, 9_500, 9_700];
export const FINALIZED_SLOT = 9_920;
export const HEAD_SLOT = 9_950;
const HISTORY_SLOTS = 8_100;

export const timeOf = (slot: number): number => GENESIS_TIME + slot * 6;

export interface TestChain {
  anvil: Anvil;
  beacon: FakeBeacon;
  config: Config;
  close: () => Promise<void>;
}

/** Both nodes with `poolCount` pools that never got a report and have no validators. */
export async function startTestChain(poolCount: number): Promise<TestChain> {
  const oldest = FINALIZED_SLOT - HISTORY_SLOTS;
  const anvil = await startAnvil(timeOf(oldest));
  await anvil.mineAt(timeOf(DEPLOY_SLOT));
  const contracts = await deployContracts(anvil, GENESIS_TIME, poolCount);
  const states = [makeState(oldest, await anvil.blockHash(0))];
  for (const slot of [...STATE_SLOTS, FINALIZED_SLOT]) {
    states.push(makeState(slot, await anvil.mineAt(timeOf(slot))));
  }
  await anvil.mineAt(timeOf(HEAD_SLOT));

  const beacon = await startBeacon(states);
  beacon.finalizedEpoch = FINALIZED_SLOT / 32;
  beacon.spec = {
    PRESET_BASE: 'mainnet',
    SLOTS_PER_EPOCH: '32',
    SECONDS_PER_SLOT: '6',
    EPOCHS_PER_SLASHINGS_VECTOR: '8192',
    PROPORTIONAL_SLASHING_MULTIPLIER_BELLATRIX: '3',
    EFFECTIVE_BALANCE_INCREMENT: '1000000000',
    DEPOSIT_CONTRACT_ADDRESS: '0x00000000219ab540356cBB839Cbe05303d7705Fa',
    DEPOSIT_CHAIN_ID: String(anvil.chainId),
  };
  return {
    anvil,
    beacon,
    config: {
      beaconUrl: beacon.url,
      executionUrl: anvil.url,
      chainId: anvil.chainId,
      genesisTime: GENESIS_TIME,
      committee: contracts.committee,
      poolImplementation: contracts.implementation,
      discordWebhookFile: null,
      keyFiles: null,
      maxFeePerGasCap: null,
    },
    close: async () => {
      anvil.close();
      await beacon.close();
    },
  };
}
