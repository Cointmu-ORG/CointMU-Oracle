import { Interface, type InterfaceAbi } from 'ethers';
import { z } from 'zod';
import { oracleCommitteeAbi } from '../abi/oracle-committee.ts';
import { stakingPoolRegistryAbi } from '../abi/registry.ts';
import { stakingPoolAbi } from '../abi/staking-pool.ts';
import type { Hex } from '../report/types.ts';
import type { ExecutionClient } from './execution-client.ts';
import { hexSchema } from './hex.ts';

/** Page limit of both `getPools` and `getValidators`. */
export const PAGE_SIZE = 100;

const toInterface = (abi: unknown): Interface => new Interface(abi as InterfaceAbi);
export const poolInterface = toInterface(stakingPoolAbi);
export const committeeInterface = toInterface(oracleCommitteeAbi);
const registryInterface = toInterface(stakingPoolRegistryAbi);
// OpenZeppelin's UpgradeableBeacon, which is not one of the generated ABIs.
const beaconInterface = new Interface(['function implementation() view returns (address)']);

const poolPage = z.object({
  pools: z.array(z.object({ pool: hexSchema })),
  total: z.bigint(),
});

export interface Committee {
  registry: Hex;
  members: Hex[];
  quorum: number;
  /** Goes up with every `setMembers`, which voids all open votes. */
  membersVersion: bigint;
}

export async function readCommittee(
  execution: ExecutionClient,
  committee: Hex,
  blockHash: Hex,
): Promise<Committee> {
  const target = { address: committee, abi: committeeInterface, blockHash };
  const [registry, members, quorum, membersVersion] = await Promise.all([
    execution.call(target, 'registry', [], hexSchema),
    execution.call(target, 'members', [], z.array(hexSchema)),
    execution.call(target, 'quorum', [], z.bigint()),
    execution.call(target, 'membersVersion', [], z.bigint()),
  ]);
  return { registry, members, quorum: Number(quorum), membersVersion };
}

/** The implementation all pools of the registry run. */
export async function readPoolImplementation(
  execution: ExecutionClient,
  registry: Hex,
  blockHash: Hex,
): Promise<Hex> {
  const target = { address: registry, abi: registryInterface, blockHash };
  const beacon = await execution.call(target, 'beacon', [], hexSchema);
  return execution.call(
    { address: beacon, abi: beaconInterface, blockHash },
    'implementation',
    [],
    hexSchema,
  );
}

/** Pools that take their reports from `committee`, whatever their status in the registry. */
export async function readPools(
  execution: ExecutionClient,
  { registry, committee }: { registry: Hex; committee: Hex },
  blockHash: Hex,
): Promise<Hex[]> {
  const target = { address: registry, abi: registryInterface, blockHash };
  const pools: Hex[] = [];
  let total = 1n;
  for (let offset = 0; offset < total; offset += PAGE_SIZE) {
    const page = await execution.call(target, 'getPools', [offset, PAGE_SIZE], poolPage);
    total = page.total;
    pools.push(...page.pools.map((info) => info.pool));
  }
  const oracles = await Promise.all(
    pools.map((address) =>
      execution.call({ address, abi: poolInterface, blockHash }, 'oracle', [], hexSchema),
    ),
  );
  return pools.filter((_, index) => oracles[index] === committee);
}
