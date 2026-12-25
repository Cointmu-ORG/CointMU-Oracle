import { zeroPadValue, type Interface, type Log } from 'ethers';
import { z } from 'zod';
import { hashReport, type OracleReport } from '../report/build.ts';
import type { Hex } from '../report/types.ts';
import { committeeInterface, poolInterface } from './contracts.ts';
import type { ExecutionClient } from './execution-client.ts';
import { hexSchema } from './hex.ts';

const voteSchema = z.object({ refSlot: z.bigint(), member: hexSchema, reportHash: hexSchema });
const appliedSchema = z.object({
  refSlot: z.bigint(),
  rewards: z.bigint(),
  unrecognisedAssets: z.bigint(),
});

export interface Vote extends z.infer<typeof voteSchema> {
  transactionHash: string;
}
export type AppliedReport = z.infer<typeof appliedSchema>;

export interface BlockRange {
  fromBlock: number;
  toBlock: number;
}

/** Votes of the committee's members for reports of `pool`. */
export async function readVotes(
  execution: ExecutionClient,
  { committee, pool }: { committee: Hex; pool: Hex },
  { fromBlock, toBlock }: BlockRange,
): Promise<Vote[]> {
  const topics = [topicOf(committeeInterface, 'ReportVoted'), zeroPadValue(pool, 32)];
  const logs = await execution.logs(committee, topics, fromBlock, toBlock);
  return logs.map((log) => ({
    ...voteSchema.parse(valuesOf(committeeInterface, log)),
    transactionHash: log.transactionHash,
  }));
}

export async function readAppliedReports(
  execution: ExecutionClient,
  pool: Hex,
  { fromBlock, toBlock }: BlockRange,
): Promise<AppliedReport[]> {
  const topics = [topicOf(poolInterface, 'ReportApplied')];
  const logs = await execution.logs(pool, topics, fromBlock, toBlock);
  return logs.map((log) => appliedSchema.parse(valuesOf(poolInterface, log)));
}

/** The full report behind a vote. `null` when the vote was not a direct call of the committee. */
export async function readVotedReport(
  execution: ExecutionClient,
  { transactionHash, reportHash }: Vote,
): Promise<OracleReport | null> {
  const data = await execution.transactionData(transactionHash);
  const call = committeeInterface.parseTransaction({ data });
  if (call?.name !== 'submitReport') return null;
  const [, report] = call.args.toArray(true) as [string, unknown[]];
  const fields = call.fragment.inputs[1]?.components ?? [];
  const voted = Object.fromEntries(
    fields.map(({ name }, i) => [name, report[i]]),
  ) as unknown as OracleReport;
  // The hash also proves that the fields were decoded correctly.
  return hashReport(voted) === reportHash ? voted : null;
}

function topicOf(abi: Interface, name: string): string {
  const event = abi.getEvent(name);
  if (!event) throw new Error(`the ABI has no ${name} event`);
  return event.topicHash;
}

function valuesOf(abi: Interface, log: Log): unknown {
  return abi.parseLog(log)?.args.toObject();
}
