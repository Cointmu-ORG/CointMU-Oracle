import type { Config } from '../ops/config.ts';
import { BeaconClient } from './beacon-client.ts';
import { ExecutionClient } from './execution-client.ts';
import type { Nodes } from './finalized-state.ts';

/** Clients for both nodes. The caller closes `execution`. */
export async function connect(config: Config): Promise<Nodes> {
  const beacon = new BeaconClient(config.beaconUrl);
  const secondsPerSlot = await beacon.secondsPerSlot();
  return {
    beacon,
    execution: new ExecutionClient(config.executionUrl, config.chainId),
    clock: { genesisTime: config.genesisTime, secondsPerSlot },
  };
}
