# CointMU-Oracle

Oracle daemon for the CointMU staking pools. Each member of the on-chain
[`OracleCommittee`](https://github.com/Cointmu-ORG/CointMU-Contracts/blob/main/src/oracle/OracleCommittee.sol)
runs one instance. It reads finalized chain data, computes a report for every pool and votes for it.
A report reaches a pool when enough members voted for exactly the same one.

> [!WARNING]
> **In development. Unaudited. It cannot report yet.** It can compute
> the reports and compare them with the members' votes, but it cannot vote.

## Who you trust

**The maintainers run all oracle members on their own servers. The pools currently trust the
maintainers** for validator balances, exits and the timing of withdrawals.

- The committee protects against a failed or misconfigured server. It does not protect against the
  maintainers.
- The guardian, who can reject a reported loss, is also the maintainers.
- All members run the same software, so one bug can affect all of them.

No committee is deployed yet. The first one will have 3 members and a quorum of 2. It grows to 5 members and a quorum of 3 when
five servers exist, and before pools take deposits from anyone other than the maintainers. Members
outside the maintainers are a later goal. Adding one needs a `setMembers` call on the committee and
an instance run by the new member, and no change to this software.

## Check the nodes

```bash
node --env-file=<settings-file> src/cli.ts check
```

[`.env.example`](.env.example) lists the settings. Keep the filled-in file outside this repo. The
command sends no transaction and needs no key. It exits with 1 unless:

- both nodes are on the configured chain, and the beacon chain settings are those the rules assume;
- the latest final beacon state has the state root of its block, and the fork is `fulu`;
- both nodes still have the state from 8 100 slots earlier. Nodes with default pruning may not;
- the pools of the committee run the configured implementation and can be read;
- the Discord webhook file, if there is one, is private.

The beacon node must serve its debug API. Keep that API on localhost or a private network.

## Compute one report

```bash
node --env-file=<settings-file> src/cli.ts compute --pool <address> --ref-slot <slot>
```

Prints the report of one pool for one final slot, and the hash that members vote for. Nothing is sent.
`report` is `null` when the slot is inside a frame and a further report would change nothing. Run
`check` first: both nodes must still have the state of that slot, and inside a frame also the state of
the slot the frame's value report names.

## Dry run

```bash
node --env-file=<settings-file> src/cli.ts run --dry-run
```

Runs the checks above and stops if one fails. Then it follows every pool of the committee, computes
each report as a member would, and compares its hash with the members' votes. It needs no key and sends
no transaction, so it also works as a monitor. New pools are picked up without a restart. It keeps
nothing on disk.

Output is one JSON line per event. With `ORACLE_DISCORD_WEBHOOK_FILE` alerts also go to Discord:

| Level    | When                                                                                                                                                       |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Critical | A member voted for another report; no value report 900 slots after it was due; a report is held; unknown fork or pool implementation                       |
| Warning  | A value report is 300 slots late; no finality for 256 slots; a node fails or lacks history; withdrawals wait for a slashing penalty; a report shows a loss |
| Info     | Start, stop, new pool, changed members                                                                                                                     |

A warning or critical alert is repeated once an hour at most, per pool and kind. Losses that landed
while the instance was down are not reported.

## Development

Requires Node.js 24. The ABIs and the local chain tests also need
[Foundry](https://book.getfoundry.sh/) v1.10.1.

```bash
git clone --recurse-submodules https://github.com/Cointmu-ORG/CointMU-Oracle.git
npm ci
npm run format:check && npm run lint && npm run typecheck && npm test
npm run test:chain
```

```
contracts/      git submodule: CointMU-Contracts at the commit this software is written for
scripts/        development scripts
src/chain/      beacon and execution clients
src/report/     the report rules: chain data in, report out, no I/O
src/pools/      one worker per pool: which slot, which report, which alerts
src/ops/        settings, log, Discord
src/abi/        generated from contracts/: ABIs, commit, storage positions
test/unit/      tests without a chain
test/chain/     tests with the real contracts on a local anvil chain
tools/layout/   Solidity file that makes the compiler print the pool's storage layout
```

### Contract version

The submodule commit is the only place that sets the contract version. To move it:

```bash
git -C contracts fetch && git -C contracts checkout <commit>
git -C contracts submodule update --init
git add contracts
npm run abi:sync
```

Do this in a PR of its own and review the contract changes for new reporting rules. CI fails when
`src/abi/` does not match the pinned commit.

## Rules

The daemon follows the
[staking pool spec](https://github.com/Cointmu-ORG/CointMU-Contracts/blob/main/docs/staking-pool-spec.md),
sections 5 to 5.8.

## Security

See [SECURITY.md](SECURITY.md). Never commit keys, passwords, webhook URLs, server addresses or
hostnames.

## License

[MIT](LICENSE)
