# omnipatrol architecture

For whoever will understand, change or review the system. The visible behavior is in `SPEC.md`; the decisions in
`docs/adr/`; security in `docs/security.md`. Here is how the pieces fit, what must always be true and where to look for
defects.

## 1. What it is

A deterministic process (the **bridge**) that takes a GitHub issue through three phases, **Spec → Plan → Build**, to a
pull request. In each phase, several **candidate** agents work in parallel in isolated sandboxes; a reviewer from another
vendor gives blind scores; a fixed rule chooses. The merge is human. The bridge calls no model: only the agents inside
the sandboxes call.

```
human ──/start comment──► GitHub (issues, code, CI)          GitHub Project (mirror, optional)
  │                          ▲        │                                ▲     │
  └─ patrol add|start|stop ──►  bridge ◄──┴────────────────────────────────┴─────┘
                                │  PostgreSQL: the board and all the evidence
                                ├──► OpenShell: one sandbox per turn (claude, codex, opencode, pi, grok, agy)
                                └──► tracepatrol: telemetry (OTLP) and memory (MCP to read) — optional
```

## 2. Packages and dependency rules

| Package            | Role                                                                                                              | May import                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `packages/kernel`  | pure rules: contracts, rounds, scheduler, transitions, gates, score, commands, problems                           | only itself and `zod` (three exceptions listed in the test, which may only shrink) |
| `packages/config`  | `omnipatrol.yaml` and `versions.lock.yaml` validated                                                              | `kernel`                                                                           |
| `packages/host`    | everything that touches the world: GitHub, OpenShell, harnesses, Git, PostgreSQL, telemetry, memory, loop and CLI | `kernel`, `config`                                                                 |
| `apps/bridge`      | the bridge process: calls `host`'s `main`                                                                         | `host`                                                                             |
| `apps/api`         | the backend HTTP API consumed by the Patrol shell                                                                 | `host`, `config`                                                                   |
| `packages/testing` | fake world, fakes, flow tests and the repository's rules                                                          | all                                                                                |

Rules checked in test: production file up to 600 lines; `kernel` purity; no secret tracked; nobody reads the content of
a card's key (`keys.test.ts`).

### Inside `host`

| Folder                                    | Files and responsibility                                                                                                                                                                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reconcile/`                              | `loop` (the round), `board` (start, snapshot, cancel, pull request), `mirror`, `discover`, `requests`, `commands`, `round`, `turn`, `selection`, `outbox`, `events`, `context`                                                                     |
| `forge/`                                  | `ports` (the three ports), `open` (the only assembly point), `local/`, `github/` (`client`, `project`, `http`, `graphql`) and `forgejo/`                                                                                                           |
| `store/`                                  | PostgreSQL: `migrations/0001_init.sql` is the schema (convention `database`); `db` (the pool and one transaction per call), `store`, `flow` (transitions), `board` (selections, outbox, problems), `view-queries`, `columns`, `mappers`, `migrate` |
| `runtime/`, `openshell/`                  | sandbox port and its implementation in the `openshell` CLI                                                                                                                                                                                         |
| `plugin/`                                 | open-format persona plugins: `load` and `validate` (manifest, `AGENTS.md`, skills), `index` (resolves the persona and its hash), `task` (the `task.md` and the bundle), `skills-used`, `identity` (the blind reviewer)                             |
| `harness/<cli>/`                          | non-interactive argv, configuration files and reading each CLI's events                                                                                                                                                                            |
| `git/publisher.ts`                        | the only one with Git write access                                                                                                                                                                                                                 |
| `tracepatrol/`                            | OTLP exporter (spans, scores, metrics, logs, memory) and read MCP client                                                                                                                                                                           |
| `cli.ts`, `cli-board.ts`, `cli-doctor.ts` | command line                                                                                                                                                                                                                                       |

## 3. The three ports of the external world (`forge/ports.ts`)

| Port     | What it does                                                        | Required    | Who implements  |
| -------- | ------------------------------------------------------------------- | ----------- | --------------- |
| `Issues` | read issue, comments and permission; comment, label, close          | yes         | `GitHubClient`  |
| `Code`   | branches, pull request, checks, diff                                | yes         | `GitHubClient`  |
| `Mirror` | `listItems`, `addItem`, `column` (column and revision), `setColumn` | no (`null`) | `GitHubProject` |

`Issues.get` returns `null` for what is not an issue of that repository (deleted, transferred, pull request).
There is no merge operation in any port.

## 4. Data

One PostgreSQL database, named by `PATROL_OMNIPATROL_DATABASE_URL` in the module's secrets file (`~/.config/patrol/omnipatrol-secrets.env`, mode 0600). The bridge is the only writer of the rules; the API and `patrol show` read through a connection Postgres itself refuses to write through.

| Table                             | What it holds                                                                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cards`                           | the board: key `P-<n>`, repository and issue (unique together), title, body, accepted column (`accepted_stage`), state, cursor (phase and attempt), generation, SHAs, PR, mirror item, `comments_from` |
| `card_numbers_seq`                | the sequence the keys come from                                                                                                                                                                        |
| `executions`                      | one turn of a candidate or reviewer, with a unique `dispatch_key` `card:generation:phase:attempt:letter:retry`                                                                                         |
| `artifacts`                       | immutable bytes (triggers prevent update and delete) with sha256                                                                                                                                       |
| `receipts`                        | an execution's accepted result, invalidatable by generation                                                                                                                                            |
| `scores`, `selections`            | scores per category and each round's winner                                                                                                                                                            |
| `turn_events`                     | harness events                                                                                                                                                                                         |
| `events`                          | external events already applied (comments): idempotence                                                                                                                                                |
| `outboxes`                        | pending external effects                                                                                                                                                                               |
| `board_requests`                  | command-line requests and what happened                                                                                                                                                                |
| `comment_marks`                   | how far each repository's comments were read                                                                                                                                                           |
| `quotas`, `problems`, `pr_checks` | exhausted quota, everything that went wrong, PR CI                                                                                                                                                     |

Index `one_active_per_slot`: at most one non-terminal execution per card and letter.

`mirror_item_id`: `null` = never shown; `""` = removed from the mirror (comes back only on the next column change).

### States

- **Column** (`accepted_stage`): `Backlog`, `Spec`, `Plan`, `Build`, `Done`. A deploy has no column: the card stays in `Done`.
- **Card state:** `idle`, `dispatch`, `running`, `awaiting_approval`, `awaiting_ci`, `ready`, `blocked`,
  `cancelled`, `done`; a proposal card can be `discarded`.
- **Execution:** `intent → creating → provisioning → running → collecting → accepted | failed | cancelled`, and
  `uncertain` when it is not confirmed that the sandbox stopped (holds the slot; only a person releases it with `/retry`).
- **Generation:** rises on cancellation, blocked with discard, `/retry`, `/revise`, `/restart`, `/fix`; what is from an
  a previous generation does not count as input. `/fix`, on the pull request, reopens Build only for the harness that won, with
  the findings of the current OpenCodeReview round. The review itself is optional and, when on, runs in the bridge with
  Patrol's GitHub App; it does not use the repository's workflow.

### `/deploy` (`reconcile/deploy.ts`)

On a delivered card (a `/deploy [confirm]` comment on the issue read by discovery, or `patrol deploy`; a comment on the
pull request is ignored) the bridge records one row in `deploys` for the card and its merge commit, writes a request in
`<state_dir>/deploy/requests` and comments that it asked. The card stays in `Done`. When the deploy service leaves its
answer in `results`, the bridge closes the row (`ok`, `needs_confirm` or `failed`, with the message) and comments once on
the issue. A failed or unconfirmed deploy can be asked again, with `/deploy confirm` when the script wants it; an
installed commit is not asked twice. The request identifier has only letters, digits, `_` and `-`, which is what the
service accepts. It executes no commands ([deploy](https://github.com/patrolworks/patrol/blob/main/docs/deploy.md)).

## 5. One round of the loop (`reconcile/loop.ts`)

The order matters and is this sequence:

1. **Delivery:** for each non-`done` card, reads the issue and, if there is a PR, the PR (merge → `Done`). It comes
   first so that a Project automation that puts the item in `Done` is not undone. A card whose read fails **waits** for
   the next round.
2. **Mirror** (if any): `listItems`, then `reconcileMirror`. A failure becomes a round error and does not stop the rest.
3. The machine's **requests** (`board_requests`) and **discovery** of `/start` in each repository's new comments.
4. **Cards:** a closed issue cancels; otherwise commands, title and body snapshot, execution progress, round.
5. **Dispatch** with the global per-harness limits (`workflow_limits`) and the global maximum (`kernel/scheduler`).
6. **Outbox**, **labels**, sandbox release, **outbox** again.

Each card runs inside `guard`: an error becomes a line in `errors` and does not bring down the others.

### 5.1 Mirror (`mirror.ts`)

The database leads. For each Project item:

- issue without a card, open, in a work column → creates the card (in `Backlog`) and treats the column as a request;
- a pending column change in the outbox → it is a delay, not a request;
- a card whose delivery was not read in this round → nothing is decided about it (neither by the mirror nor by a request);
- empty column → restores;
- `Backlog` → cancels; `Spec` from `Backlog` → starts; anything else → undoes with an explanation.

A card without an item gets one; an item that disappeared from the list marks the card as removed (does not cancel).

**A single pending column change per card** (`store.supersedeColumn`): the new one replaces the pending change and keeps in
`earlier` the columns where the item may still be. `outbox.showColumn` tries each one; elsewhere it is `conflict` and the
next round reads it as a request. Before each move it writes `seen` (column and revision read, and the target): on a new
attempt the item is moved only if it is at the previous target (the attempt was applied) or exactly as it was read
(nothing happened). A column returned to what it was has another revision (`updatedAt` on GitHub) and belongs to
someone.

### 5.2 Commands and discovery

A comment counts if: exact first line, operator author with write permission, not edited, not yet applied (`events`) and
written after `cards.comments_from`. A card created by `/start`: `comments_from` is the instant of that comment. Created
by a request or by the Project: creation minus 120 s.

Discovery: `commentedSince(repo, mark)`, one query per repository and round. The first time the mark is now minus 120 s
(what came before is history). The mark only advances after everything is handled.

### 5.3 Round (`round.ts`, `kernel/rounds`)

A card starts in `Backlog` with `workflow = ""` and binds to the requested workflow on `/start [workflow]` (or the
single `default: true` workflow when omitted), kept immutable across `/restart`.

Round = the candidates of one phase in the card's bound workflow for one attempt. A letter without an execution → dispatches; infrastructure failure →
repeats up to `max_infra_retries`; quota failure (the harness says so) does not count, up to 24. Once the producers' round
ends, the review is **one turn per candidate**, blind (`redactIdentity` removes harness, model and vendor names). In
Build, the reviewer waits for the candidate branch's CI. A profile, rubric or configuration changed mid-round blocks.

### 5.4 Turn (`turn.ts`)

Creates the sandbox (name = `p` + sha256 of `dispatch_key`), checks out, sends the files, starts the detached harness
under `patrol-run`, follows the events, downloads the output, validates the contract (`schemas/result.schema.json`) and
accepts or fails. When collecting that execution's sandbox response, the host fills the execution ID and the input
references from the persisted envelope, without depending on the model copying them. The observed SHA, the outputs, the
stage and, in reviews, the candidate and the rubric remain subject to the contract validations.
A bridge that restarts finds the turn again by name. In Build, the patch becomes a commit on a `patrol/cand/*` branch
through the publisher, without executing anything from the content.

### 5.5 Choice (`selection.ts`, `kernel/scoring`, `kernel/gates`)

Eligible = objective checks pass, no `blocking` finding, categories at the floor, score at the threshold. Deterministic
tie-break (SPEC §5). `kernel/workflow.decide` says the next step. In Build, it publishes only the winner whose tree is
the same that passed CI, and opens the PR.

### 5.6 Outbox (`outbox.ts`)

Every external effect (comment, column, ready/draft PR, close issue, remove label, delete branch, memory lesson) is
written in the same transaction as the state change and executed afterwards, with an operation key and a new attempt.
A GitHub failure on one item holds the card's other items **on that pass**.

### 5.7 `/improve` (`improve/`)

Its own queue, `improve_runs`, holds one request at a time per repository (a single resume after a restart and
`interrupted twice` on the second one). The request arrives by comment, CLI, HTTP API or schedule; the answer is a comment
with the marker updated in place. `improve/inputs.ts` writes `codebase.md`, `memory.md`, `stats.md`, `proposals.md` and
`repo-instructions.md`, with each one's sha256 on the execution row; an unavailable module leaves its input out and is
recorded. `improve/run.ts` creates the sandbox with only the harness providers — no forge credential —, checks out the
`base_sha`, runs the `scout` persona and reads only `result.json`. `improve/gate.ts` is pure code: it checks file and
line at the commit, memory and metric ids, a repeated fingerprint and `max_open`; `improve/publish.ts` creates the card
through the `add` path, with `origin = 'proposal'`. `patrol stats --proposals` reads the queue and the cards.

## 6. What must always be true

| Invariant                                                           | Where it is ensured                        | Test                                              |
| ------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------- |
| There is no merge in the code                                       | ports without the operation                | "the bridge never merges"                         |
| The same set of scores and checks gives the same winner             | `kernel/scoring`                           | `scoring.test.ts`                                 |
| The reviewer does not know who wrote                                | `plugin/identity.ts` (`redactIdentity`)    | "a reviewer does not see who wrote the candidate" |
| Published = what passed CI                                          | `git/publisher.publish`                    | "publish refuses a different tree"                |
| A crash at any point resumes without duplicating                    | `dispatch_key`, sandbox by name, outbox    | `crash.test.ts`                                   |
| A mirror delay is not a request                                     | `mirror.ts`, `supersedeColumn`             | `mirror.test.ts`                                  |
| A mirror that is down does not stop the work                        | `loop.followMirror`                        | `mirror.test.ts`                                  |
| An old command is not obeyed; a new one is not lost                 | `comments_from`, `comment_marks`, `events` | `discover.test.ts`                                |
| A machine request does not write to the card                        | `board_requests` + `requests.ts`           | `requests.test.ts`, `cli.test.ts`                 |
| Artifacts do not change                                             | SQL triggers                               | `store.test.ts`                                   |
| A secret does not go to a log, comment, event database or telemetry | `tracepatrol/redact`                       | redaction tests                                   |
| Telemetry follows the tracepatrol contract                          | examples in `testing/contract/`            | `telemetry.test.ts`, `contract.test.ts`           |

## 7. Telemetry and memory

Contract: `docs/tracepatrol-contract.md`, version 1, with examples in `packages/testing/contract/`, copied from the
`patrol` repository. Scope per repository, never the same for two: `patrol-<owner>_<repo>` (in the name, `_` becomes
`__` and `.` becomes `_d`). Session
(`gen_ai.conversation.id`) = the card's key; the issue goes in `patrol.issue`. `traceId` derives from key and
generation. One `invoke_agent` per execution (with reported usage and cost), `execute_tool` as children (no arguments or
output), `invoke_workflow` per phase, scores as `gen_ai.evaluation.result`, delta metrics without ids.

Handoff and memory (SPEC §4.1): the winning review of a phase goes to the next one through `reconcile/handoff.ts`. The
recall enters `memory.md` of producers with `memory: true` through `reconcile/memory-input.ts`, once per card, generation,
stage and attempt, pinned in `step_context` and shared by all slots; reviewers never receive it. Only the bridge writes
lessons (`reconcile/outbox.ts`, `reconcile/ci-memory.ts`). TracePatrol being down never blocks a turn.

Pull request review: `/review` asks each provider of `repos.<r>.review` (`review/open-code-review.ts`,
`review/codex-github.ts`, both behind `review/port.ts`) and keeps the answer in `pull_reviews`; `/fix` (`review/fix.ts`)
hands the Build winner the findings and the comments written on the pull request since the last build.

## 8. Configuration and secrets

`~/.config/patrol/omnipatrol.yaml` (`omnipatrol.example.yaml`, `version: 1`, unknown keys are an error), or the file
`PATROL_OMNIPATROL_CONFIG` names. Secrets in `~/.config/patrol/omnipatrol-secrets.env` (0600), loaded by
`deployment/service/run.sh`, which runs the bridge with a clean environment. `PATROL_OMNIPATROL_PROJECT_TOKEN` is required
only with `github.project`.

The integrations are optional sections of the same file: `tracepatrol` and `contextpatrol` are absent when those modules
are not installed, and the bridge runs a card without them. The configuration carries no address: the API binds
`PATROL_OMNIPATROL_HOST` and `PATROL_OMNIPATROL_PORT`, which the deploy gives it and keeps on the loopback, and nothing
else in the module names a host or a port.

## 9. What the deploy runs

`patrol.module.json` declares the module to the `patrol` deploy: the services, the secrets, the `listen.port` of the API,
the `health` routes and the `lifecycle` commands (`scripts/lifecycle.ts install|upgrade|rollback|verify|drain on|off`).
The deploy gives each service `PATROL_OMNIPATROL_HOST` and `PATROL_OMNIPATROL_PORT` and nothing else; the module reads
those two and never writes an address of its own. An integration whose provider is not installed turns its section off
and never blocks an install.

## 10. Tests

| Level                        | Command             | What it uses                                                                       |
| ---------------------------- | ------------------- | ---------------------------------------------------------------------------------- |
| All, without network or keys | `bun run check`     | types, Biome, tests, build; fake GitHub, OpenShell and agents (`testing/world.ts`) |
| Real                         | `bun run test:live` | OpenShell, GitHub, harnesses, tracepatrol; **spends tokens, only on request**      |

The fake world (`testing/fakes/`) implements the three ports, the runtime and the publisher, with a controlled clock and
injectable failures (`failNext`). What it does **not** imitate: real token permissions, eventual consistency and GitHub
Project automations, rate limits.

## 11. Known limits

1. **Project with a private repository:** the `project`-only token cannot see the issue; Patrol does not include it.
   Workaround in `README.md` ("The board").
2. An item included by hand while there is a pending change may answer `conflict` once; the next round gets it right.
3. Each open card (including `Backlog` and cancelled) costs one issue read per round: it was not measured with many
   cards.
4. A write failure in the Project postpones the same card's other operations by one pass.
5. `patrol add|start|stop` compares the repository name case-sensitively.
6. Keys start over at `P-1` in a new database: recreating the database mixes sessions and memory documents in tracepatrol.
7. `patrol.issue` does not appear in the tracepatrol contract examples.
8. Discovery depends on the machine clock; with a difference of more than 120 s from GitHub a `/start` may escape.
9. A reviewer that reads old issue comments may see identities from earlier rounds.
10. The telemetry log queue stays in memory (up to 1000): it is lost if the process ends.
11. The bridge service and the deploy were not rehearsed on real `launchd`; `test:live` was not run after the three
    ports.
12. A column returned by someone during a failure is only noticed on the new attempt (up to 15 min later). The revision
    is GitHub's `updatedAt`, of one second: returning it in the same second the original column was set cannot be
    distinguished. It was not exercised against a real Project.
13. A repository whose scope exceeds 64 characters gets no telemetry and no memory (it warns in the log).

## 12. How to review

1. `bun install --frozen-lockfile && bun run check` (Bun 1.4.0). Do not run `test:live` or operate Patrol: it writes to
   GitHub and spends a model. Do not read `~/.config/patrol/`.
2. Read in this order: this document, `SPEC.md`, `reconcile/loop.ts`, `mirror.ts`, `discover.ts`, `commands.ts`,
   `outbox.ts`, `round.ts`, `turn.ts`, `selection.ts`, `kernel/`, `git/publisher.ts`.
3. Where a defect costs most:
   - **authorization:** does any path start work (spend a model) without an operator asking?
   - **mirror:** is there a failure order in which a delay becomes a request, or a real request is lost?
   - **idempotence:** does a crash between the external effect and the database mark duplicate a comment, branch, PR or
     turn?
   - **isolation:** does issue, comment or agent output content reach a shell, a file path or an unredacted text on the
     host?
   - **publication:** can the publisher write outside `patrol/cand/*` and `patrol/issue-N`, or publish another tree?
   - **blindness:** can the reviewer find out who wrote?
4. Prove each finding with a test that fails in the fake world. Report file, line, input and effect.

### Backend HTTP API (`apps/api`)

`apps/api` opens the database in read-only mode on the host and projects cards, rounds, live executions, SSE logs,
and improve runs through the same view used by the CLI. The UI lives in the Patrol shell (the `patrol` repository), which proxies browser requests
with `Authorization: Bearer <token>` (read and operator tokens paired with the shell by the deploy), `X-Patrol-Request: 1`, and `Host` validation. Writes only insert into `board_requests`.
See [docs/api.md](api.md).
