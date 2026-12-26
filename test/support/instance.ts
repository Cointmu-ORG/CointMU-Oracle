import { JsonRpcProvider, type Interface } from 'ethers';
import { committeeInterface } from '../../src/chain/contracts.ts';
import type { Nodes } from '../../src/chain/finalized-state.ts';
import { Daemon } from '../../src/daemon.ts';
import { Alerts } from '../../src/ops/alerts.ts';
import type { Config } from '../../src/ops/config.ts';
import type { LogFields } from '../../src/ops/logger.ts';
import type { OracleReport } from '../../src/report/build.ts';
import type { Hex } from '../../src/report/types.ts';
import type { Voter } from '../../src/vote/voter.ts';
import { CMU_WEI } from './snapshots.ts';

export type Line = LogFields & { level: string; event: string };
export interface Instance {
  lines: Line[];
  round: () => Promise<void>;
  reports: (pool: Hex) => (Line & { refSlot: bigint; hash: string; report: OracleReport })[];
  alerts: (kind: string) => Line[];
}

/** A daemon in this process whose rounds the test starts. */
export function startInstance(
  config: Config,
  nodes: Nodes,
  voter: Pick<Voter, 'vote'> | null = null,
): Instance {
  const lines: Line[] = [];
  const log = (level: string, event: string, fields: LogFields = {}): void => {
    lines.push({ level, event, ...fields });
  };
  const daemon = new Daemon(config, nodes, {
    alerts: new Alerts(log, null),
    log,
    voter,
  });
  return {
    lines,
    round: async () => {
      await (
        await daemon.round()
      ).finished;
    },
    reports: (pool) =>
      lines.filter((line) => line.event === 'report' && line['pool'] === pool) as ReturnType<
        Instance['reports']
      >,
    alerts: (kind) => lines.filter((line) => String(line['kind']).startsWith(kind)),
  };
}

/** The timelock owns the committee and the pools. */
export async function sendAsOwner(
  provider: JsonRpcProvider,
  committee: Hex,
  call: { to: Hex; abi: Interface; name: string; args: unknown[] },
): Promise<void> {
  const { to, abi, name, args } = call;
  const data = committeeInterface.encodeFunctionData('owner');
  const owner = `0x${(await provider.call({ to: committee, data })).slice(-40)}`;
  await provider.send('anvil_impersonateAccount', [owner]);
  await provider.send('anvil_setBalance', [owner, `0x${CMU_WEI.toString(16)}`]);
  const signer = await provider.getSigner(owner);
  await (await signer.sendTransaction({ to, data: abi.encodeFunctionData(name, args) })).wait();
}
