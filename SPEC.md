# OmniPatrol — specification

What the system does. How it is built and how to review it: `docs/architecture.md`.

**Implementation:** TypeScript (Bun) — `apps/bridge` is the process, `packages/kernel` the pure rules, `packages/host`
the adapters, `packages/config` the configuration and `packages/testing` the test world. The telemetry and memory
contract is tracepatrol's (`docs/tracepatrol-contract.md`, version 1).

## 1. Product decisions

- A card goes through **Spec → Plan → Build** and ends in **one** pull request. The merge is always human.
- The board is the bridge's database: each piece of work is a card with its own key (`P-<n>`), title and description, in
  a column (`Backlog`, `Spec`, `Plan`, `Build`, `Done`); a deploy is a request on a done card. It starts with `/start` on an issue of a configured
  repository (operators only) or with `patrol add|start <owner/repo#n>`. The key is not read from inside.
- Three boundaries: **issues** (requests, comments, permission), **code** (branches, pull request, CI, diff) and an
  optional **mirror** of the board (GitHub Project). Moving there to Spec starts; back to Backlog cancels; any other
  move is undone with an explanation; removing the item does not cancel. A mirror that is down does not stop the work.
- Each phase is a **round**: 1 to 3 candidates (letters A, B, C) with any combination of harness, model, effort and
  profile, the same inputs, each in its own sandbox; then a review **per candidate**, blind, by a harness that produced
  no candidate of the phase.
- The reviewer only gives scores 0–4 per category of the phase's rubric, with evidence. The bridge decides with fixed
  rules (`packages/kernel/src/scoring.ts`): the same set of scores and checks always gives the same winner.
- An exhausted quota of a harness (the harness itself says so) does not spend an attempt: the slot waits for the time it
  reports, and a reviewer with `reviewer_fallback` hands over to the reserve until the quota returns. Every failure
  becomes a record in `problems`.
- The sandbox talks to nothing: network denied, no host port, no real credential. All communication starts from the
  bridge through the `openshell` CLI.

Out of scope: automatic merge, more than one winner per phase, mixing candidates, agent orchestration services between
the bridge and OpenShell.

## 2. Components

| Module                                                                                                                        | Responsibility                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host/src/reconcile/` (`loop`, `board`, `mirror`, `discover`, `requests`, `commands`, `round`, `selection`, `outbox`, `turn`) | the bridge loop: cards, mirror, requests, commands, rounds, choice, outbox; idempotent and resumable                                              |
| `host/src/forge/`                                                                                                             | the three ports: `client` (issues and code, GitHub App) and `project` (mirror, Project token)                                                     |
| `kernel/src/` `rounds`, `scheduler`, `workflow`                                                                               | pure: what to dispatch, when the round ended, where to go                                                                                         |
| `kernel/src/` `scoring`, `gates`, `rubrics`, `contracts`                                                                      | pure: objective checks, weighted score, eligibility, tie-break, sandbox contracts (zod → `schemas/*.json`)                                        |
| `host/src/runtime/`, `host/src/openshell/`                                                                                    | port and implementation: sandbox, files, detached turn (`patrol-run`), live read                                                                  |
| `host/src/harness/<cli>/`                                                                                                     | per CLI: non-interactive argv and permissions, configuration files, reading the JSON events                                                       |
| `host/src/reconcile/events.ts`                                                                                                | live events (`tail -F` through `exec`) to the database; at the end of the turn, a full read and sha256                                            |
| `host/src/plugin/` (`task`, `identity`)                                                                                       | `task.md` = role prompt + skill + rubric (reviewers) + envelope; identity redaction                                                               |
| `host/src/git/publisher.ts`                                                                                                   | candidate branches, winner publication (checked tree), PR, branch deletion                                                                        |
| `host/src/store/`                                                                                                             | PostgreSQL (numbered migrations, the `database` convention): cards, requests, executions, receipts, scores, selections, events, outbox            |
| `host/src/tracepatrol/` (`exporter`, `traces`, `evaluations`), `host/src/stats.ts`                                            | optional OTLP to tracepatrol (spans in `/v1/traces`, scores `gen_ai.evaluation.result` in `/v1/logs`); scoreboard per configuration and per issue |
| `host/src/tracepatrol/` (`mcp`, `memory-records`), `kernel/src/problems.ts`                                                   | optional memory: MCP recall for producers, curated lessons as an `upsert_memory` span; problem record                                             |

## 3. Flow of a phase

```
approved inputs (issue, winning spec and plan)
 → candidates A..N: sandbox → checkout → files → patrol-run <harness> (detached) → live events
 → result: valid JSON contract + files in /sandbox/patrol/out (failure = a new attempt of that candidate)
 → Build: patch commit on a patrol/cand/<n>-g<g>-a<a>-<letter> branch; the repository's CI on that branch
 → review per candidate (blind): ScoreResult with a score per category
 → scoring.select: winner → next phase (Build: patrol/issue-N + PR + CI) · nobody → a new attempt with each
   candidate's feedback · attempt limit → blocked
```

Resume: each turn runs under `patrol-run` inside the sandbox and writes `state.json` and `events.jsonl`; a bridge that
restarts finds the turn by the sandbox name (`p` + sha256 of `dispatch_key`) and continues where it stopped.

## 4. Contracts

- `TaskEnvelope` (`schemas/task.schema.json`): execution, phase, attempt, **candidate**, issue, expected base and head,
  profile (sha256), inputs (id and sha256), feedback, deadline.
- Producer (`ProducerResult`): `succeeded` with the exact files of the phase (`spec.md`; `plan.md` + `scope`;
  `changes.patch.txt` + `build-report.md`) or `blocked` with `prerequisite`.
- Reviewer (`ScoreResult`): `scored` with every rubric category (integers 0–4, evidence), findings
  `blocking`/`major`/`minor` (a score ≤ 2 requires a finding in the category; a score 4 that carries one is downgraded to
  3; `blocking` requires a location), `candidate` and `rubric_sha256` equal to the ones received; or `blocked` with `prerequisite`.
- Rubrics (`rubrics/*.yaml`, `patrol.rubric.v1`): categories with weight and floor, bridge checks, threshold,
  `tie_margin`, required sections and maximum size. The file's sha256 versions the scoreboard.

## 4.1 Handoff and memory

**Handoff (local).** The approved output of one phase is the next phase's input, for every slot: the Plan reads the
approved Spec and the Build reads the approved Plan, each with the points of the winning review (`handoff.md`, at most
three, pinned per card, generation, stage and attempt). It needs no index and no network.

**Memory (optional).** With `tracepatrol` configured and `memory: true` on a candidate, each producer receives
`memory.md`: lessons recalled from the repository scope (`patrol-<owner>_<repo>`; in the name `_` becomes `__` and `.`
becomes `_d`). The recall runs **once per card, generation, stage and attempt**, is pinned in `step_context`, and is shared
by every slot of the attempt. It filters by `phase:<stage>`, deduplicates inside the issue and stays under
`tracepatrol.max_tokens` for the whole file. It is data, not instruction, and reviewers never receive it. A gateway that
is down or empty never blocks a turn: the step goes on without `memory.md`.

**Lessons.** Only the bridge writes, through the outbox, as `upsert_memory` spans (`trace/1`, "Memory"): review findings
(`kind:finding`, with the file and line when the reviewer gave one), gate failures (`kind:gate`), `/revise`
(`kind:operator-feedback`), and the CI sequence of the pull request (`kind:ci-failure`, `kind:ci-resolved`,
`kind:ci-superseded`), each tagged `phase:<spec|plan|build>` and carrying `metadata.issue`. Nothing is written for what
was delivered.

**Validation.** `memory: false` on one slot of two otherwise equal slots is the A/B control. `patrol stats --memory`
pairs them by repository and phase; see `docs/memory.md`.

**Per-repository destinations.** `telemetry.repositories` and `memory.repositories` (optional) give an `owner/repo` its
own address and token variable; the rest goes to the default. An empty variable stops the start, and a repository with
its own endpoint in one of the two sections needs its own in the other (the lesson is written by telemetry and read by
the query). A destination that does not answer is kept for the next send, without holding the others. `patrol doctor`
checks each destination.

## 5. Choice

Eligible = every check passes, no `blocking` finding, every category ≥ floor, score ≥ threshold.
Score = `round(100 · Σ(weight·score) / (4·Σweight), 1)`. Among the eligible with score ≥ (best − `tie_margin`), the
first by: fewer `major` findings; higher sum in the highest-weight categories; fewer tokens; lower turn latency;
smaller output; lower letter wins. Without eligible candidates: each candidate reworks with its own findings and failed
checks.

## 6. Security

`docs/security.md`. In short: OpenShell isolates (VM, Landlock, network), providers swap markers for credentials, each
harness runs with an explicit list of what it may do, the bridge is the only one with write access to GitHub, and there
is no merge in the code.

## 7. Operation

`README.md` and `docs/operations.md`. Observability: a comment per round on the issue,
a scoreboard per phase, `key=value` logs per transition, `patrol board`, `patrol status`, `patrol stats`, each turn's
events in the database,
`patrol stats --issues` (result per issue), `patrol problems` (what went wrong, grouped) and,
with telemetry on, in tracepatrol.

OTLP metrics (`POST /v1/metrics`, delta temporality, with telemetry on): the GenAI defaults
(`gen_ai.client.inference.usage.*`, `gen_ai.client.invoke_agent.duration`, `gen_ai.invoke_agent.duration` per phase,
`gen_ai.execute_tool.duration`) and OmniPatrol's. All of OmniPatrol's carry `patrol.phase`; none carries ids.

| Metric                      | Type (unit)                                                        | Other dimensions                                               |
| --------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------- |
| `patrol.round.duration`     | histogram (s), from the attempt's first execution to the selection | —                                                              |
| `patrol.candidate.score`    | histogram (1), total score from 0 to 100                           | `gen_ai.agent.name`, `gen_ai.request.model`                    |
| `patrol.candidate.eligible` | counter (`{candidate}`)                                            | `patrol.eligible`, `gen_ai.agent.name`, `gen_ai.request.model` |
| `patrol.quota.failures`     | counter (`{failure}`)                                              | `patrol.harness`                                               |
| `patrol.ci.result`          | counter (`{result}`)                                               | `patrol.ci.state`, `gen_ai.agent.name`, `gen_ai.request.model` |

Logs: one `level=… event=… key=value` line per transition on stderr (`execution.dispatched|accepted|failed|
uncertain|cancelled`, `selection.recorded`, `work.blocked`; and `tick.timing`, stderr only, with the duration of each
step of the cycles that dispatched or accepted something, or took 5 s or more) and, with telemetry on, the same as a
`LogRecord` in `POST /v1/logs`, linked to the trace and the execution's span. The event name goes in `eventName`,
without a body; `agent`, `provider`, `model` and `error_type` go with the GenAI convention names, the rest as `patrol.*`.
`execution.failed` goes as `gen_ai.client.invoke_agent.exception` (severity 13), with `exception.type` and, when there is
a reason, `exception.message`. Everything goes through redaction first. The send queue stays in
memory (up to 1000 records): what was not sent when the process ends is lost.
