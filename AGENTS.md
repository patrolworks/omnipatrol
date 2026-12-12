# omnipatrol

The Patrol bridge: it takes an issue through Spec, Plan and Build with parallel candidate agents and exposes a backend
HTTP API for the Patrol shell, which is the interface. Read `README.md` for usage, `SPEC.md` for what it does,
`docs/architecture.md` for how it is built, `docs/api.md` for the HTTP API and `docs/operations.md` for running it.

## Commands

| Command              | When                                                                     |
| -------------------- | ------------------------------------------------------------------------ |
| `bun run check`      | every change (no Docker needed)                                          |
| `bun run db:migrate` | the schema changed (it applies `packages/host/src/store/migrations/`)    |
| `bun run schemas`    | a `kernel` contract changed                                              |
| `bun run test:live`  | real OpenShell, GitHub and harnesses; spends tokens, run only on request |

## Where each change goes

| Change                                                       | Place                                 |
| ------------------------------------------------------------ | ------------------------------------- |
| Pure rule: states, scores, gates, commands                   | `packages/kernel`                     |
| GitHub, OpenShell, harness, PostgreSQL, telemetry and memory | `packages/host`                       |
| Configuration                                                | `packages/config`                     |
| Test world, fakes, repository rules                          | `packages/testing`                    |
| Bridge process                                               | `apps/bridge`                         |
| Backend HTTP API                                             | `apps/api`                            |
| Table or column                                              | `packages/host/src/store/migrations/` |
| Decision that changes a boundary                             | an ADR in `docs/adr/`                 |

## Rules

Write published code, comments, identifiers, error messages and documents in English. Keep secrets out of the chat, out
of arguments and out of the repository. Run a live test only on request: `bun run test:live` spends tokens.

The `patrol-*` skills in `.agents/skills/`, the contracts (`contract/`, `docs/correlation.md`,
`docs/tracepatrol-contract.md`) and the examples in `packages/testing/contract/` are copies of the
[`patrol`](https://github.com/patrolworks/patrol) repository; the revision is in `patrol.lock.json`. Do not edit the
copies: change them there and sync. The texts the bridge hands to the agents live in `plugins/`.
