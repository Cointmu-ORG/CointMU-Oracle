import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ssz, type fulu } from '@lodestar/types';
import { hexlify, toBeHex } from 'ethers';

export interface FakeBeacon {
  url: string;
  /** Slots with a block, and the state after it. */
  states: Map<number, fulu.BeaconState>;
  finalizedEpoch: number;
  fork: string;
  isOptimistic: boolean;
  genesisTime: number;
  spec: Record<string, string>;
  /** Replaces the state root in the header of a slot. */
  stateRoots: Map<number, string>;
  /** Replaces the parent root in the header of a slot. */
  parentRoots: Map<number, string>;
  /** Paths requested so far. */
  requests: string[];
  close: () => Promise<void>;
}

export function makeState(slot: number, executionBlockHash?: string): fulu.BeaconState {
  const state = ssz.fulu.BeaconState.defaultValue();
  state.slot = slot;
  if (executionBlockHash !== undefined) {
    state.latestExecutionPayloadHeader.blockHash = Buffer.from(executionBlockHash.slice(2), 'hex');
  }
  return state;
}

const blockRoot = (slot: number): string => toBeHex(slot + 1, 32);

function header(beacon: FakeBeacon, slot: number, state: fulu.BeaconState): object {
  const parent = Math.max(-1, ...[...beacon.states.keys()].filter((other) => other < slot));
  const message = {
    slot: String(slot),
    proposer_index: '0',
    parent_root: beacon.parentRoots.get(slot) ?? blockRoot(parent),
    state_root: beacon.stateRoots.get(slot) ?? hexlify(ssz.fulu.BeaconState.hashTreeRoot(state)),
    body_root: blockRoot(0),
  };
  return { root: blockRoot(slot), canonical: true, header: { message, signature: '0x' } };
}

function respond(beacon: FakeBeacon, path: string, response: ServerResponse): void {
  const json = (data: unknown): void => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ execution_optimistic: beacon.isOptimistic, data }));
  };
  const slot = Number(path.split('/').at(-1));
  const state = beacon.states.get(slot);
  if (path === '/eth/v1/beacon/genesis') json({ genesis_time: String(beacon.genesisTime) });
  else if (path === '/eth/v1/config/spec') json(beacon.spec);
  else if (path === '/eth/v1/node/syncing') {
    json({ is_syncing: false, is_optimistic: beacon.isOptimistic, el_offline: false });
  } else if (path === '/eth/v1/beacon/states/head/finality_checkpoints') {
    json({ finalized: { epoch: String(beacon.finalizedEpoch), root: blockRoot(0) } });
  } else if (state && path.startsWith('/eth/v1/beacon/headers/')) json(header(beacon, slot, state));
  else if (state && path.startsWith('/eth/v2/debug/beacon/states/')) {
    response.setHeader('eth-consensus-version', beacon.fork);
    response.end(ssz.fulu.BeaconState.serialize(state));
  } else {
    response.statusCode = 404;
    response.end('{}');
  }
}

/** A beacon API on localhost that serves generated states. */
export async function startBeacon(states: fulu.BeaconState[]): Promise<FakeBeacon> {
  const server = createServer((request, response) => {
    const path = request.url ?? '';
    beacon.requests.push(path);
    respond(beacon, path, response);
  });
  const beacon: FakeBeacon = {
    url: '',
    states: new Map(states.map((state) => [state.slot, state])),
    finalizedEpoch: 0,
    fork: 'fulu',
    isOptimistic: false,
    genesisTime: 1_800_000_000,
    spec: {},
    stateRoots: new Map(),
    parentRoots: new Map(),
    requests: [],
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  beacon.url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return beacon;
}
