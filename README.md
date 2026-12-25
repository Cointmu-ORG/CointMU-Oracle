# CointMU-Oracle

Oracle daemon for the CointMU staking pools. Each member of the on-chain
[`OracleCommittee`](https://github.com/Cointmu-ORG/CointMU-Contracts/blob/main/src/oracle/OracleCommittee.sol)
runs one instance. It reads finalized chain data, computes a report for every pool and votes for it.
A report reaches a pool when enough members voted for exactly the same one.

> [!WARNING]
> **In development. Unaudited. It cannot report yet.** This repo holds the project setup and the
> contract ABIs only.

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

## Development

Requires Node.js 24. Regenerating the ABIs also needs [Foundry](https://book.getfoundry.sh/)
v1.10.1.

```bash
git clone --recurse-submodules https://github.com/Cointmu-ORG/CointMU-Oracle.git
npm ci
npm run format:check && npm run lint && npm run typecheck && npm test
```

```
contracts/      git submodule: CointMU-Contracts at the commit this software is written for
scripts/        development scripts
src/abi/        generated from contracts/: ABIs, commit, storage positions
test/           tests
tools/layout/   Solidity file that makes the compiler print the pool's storage layout
```

### Contract version

The submodule commit is the only place that sets the contract version. To move it:

```bash
git -C contracts fetch && git -C contracts checkout <commit>
git -C contracts submodule update --init lib/openzeppelin-contracts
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
