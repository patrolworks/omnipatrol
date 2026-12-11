# Acceptance criteria

`simulated` = tested with fake GitHub, OpenShell and agents (`bun test`, world in `packages/testing/src/world.ts`).
`real` = a real sandbox, model or GitHub (`bun run test:live`).

| AC   | Scenario                                                                                                                     | Test (`describe` › `test`)                                                                                                     | Evidence             |
| ---- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| AC01 | An issue in Spec starts the candidates with the right providers                                                              | `flow.test.ts` › "moving an old issue to Spec starts one analyst"                                                              | simulated            |
| AC02 | The next phase receives exactly the winning artifact                                                                         | `flow.test.ts` › "plan receives the winning spec bytes"; `candidates.test.ts` › "the higher score wins"                        | simulated            |
| AC03 | Scores below the threshold rework each candidate with its own feedback                                                       | `candidates.test.ts` › "each ineligible candidate is reworked with its own feedback"                                           | simulated            |
| AC04 | A third round without a winner blocks                                                                                        | `flow.test.ts` › "a third failing round blocks and there is no fourth"                                                         | simulated            |
| AC05 | An infrastructure failure repeats only that candidate                                                                        | `flow.test.ts` › "infra retries stay on the same attempt"; `candidates.test.ts` › "a failed candidate does not stop the other" | simulated            |
| AC06 | Deterministic choice, with a tie-break by findings, weighted categories, tokens, latency, size and letter                    | `packages/kernel/src/scoring.test.ts`; `candidates.test.ts` › "fewer tokens then latency break ties"                           | simulated            |
| AC07 | Objective checks (`R<n>` requirements, plan coverage, patch applies, CI, deleted tests)                                      | `packages/kernel/src/scoring.test.ts` (gates); `candidates.test.ts` › "a patch that does not apply is ineligible"              | simulated            |
| AC08 | Blind review                                                                                                                 | `flow.test.ts` › "a reviewer does not see who wrote the candidate"                                                             | simulated            |
| AC09 | Only the winner becomes `patrol/issue-N`, with the same tree that passed CI                                                  | `candidates.test.ts` › "only the build winner is published"; `publish.test.ts` › "publish refuses a different tree"            | simulated + real git |
| AC10 | Limit per harness (the test uses Codex one at a time)                                                                        | `candidates.test.ts` › "codex reviews never overlap"                                                                           | simulated            |
| AC11 | A bridge crash mid-round resumes only what was missing                                                                       | `candidates.test.ts` › "reopen mid-round resumes only the running slot"; `crash.test.ts`                                       | simulated            |
| AC12 | Live events, durable copy and checked sha256                                                                                 | `flow.test.ts` › "turn events and usage are recorded"; `packages/host/src/live/openshell.live.test.ts`                         | simulated + real     |
| AC13 | A profile or rubric changed mid-cycle blocks                                                                                 | `flow.test.ts` › "a profile change mid-cycle blocks", "a rubric change mid-cycle blocks"                                       | simulated            |
| AC14 | Red CI does not get ready; merge becomes Done; a closed PR blocks                                                            | `build.test.ts`                                                                                                                | simulated            |
| AC15 | Operator interventions                                                                                                       | `intervention.test.ts`                                                                                                         | simulated            |
| AC16 | One real turn per harness, with the effective model and tokens                                                               | `packages/host/src/live/harness.live.test.ts`                                                                                  | real                 |
| AC17 | A complete real issue with two candidates per stage                                                                          | real script, below                                                                                                             | real                 |
| AC18 | A recorded lesson comes back in the recall (end-to-end memory)                                                               | `packages/host/src/tracepatrol/live.test.ts`                                                                                   | real                 |
| AC19 | Without a Project, `/start` leads to the pull request; a failing mirror does not stop the work; an old comment is not obeyed | `mirror.test.ts`, `discover.test.ts`                                                                                           | simulated            |
| AC20 | `patrol add`, `start` and `stop` are applied by the bridge and answered                                                      | `requests.test.ts`                                                                                                             | simulated            |

Files without a path are in `packages/testing/src/`.

`test:live` variables: `PATROL_TRACEPATROL_TOKEN` (tracepatrol; `PATROL_TRACEPATROL_URL` and `PATROL_TRACEPATROL_MCP`
optional) and, for GitHub, `PATROL_OMNIPATROL_APP_ID`, `PATROL_OMNIPATROL_APP_KEY_FILE`, `PATROL_OMNIPATROL_APP_INSTALLATION`, `PATROL_OMNIPATROL_APP_LOGIN`,
`PATROL_OMNIPATROL_PROJECT_TOKEN`, `PATROL_LIVE_REPO`, `PATROL_LIVE_PROJECT` (`owner/number`), `PATROL_LIVE_OPERATOR` and
`PATROL_LIVE_CHECKS` (comma-separated list).

## Suite rehearsal

`bun run test:suite` exercises ContextPatrol on three fixture stacks (`packages/testing/fixtures/suite/`: `ts-web`,
`py-api`, `java-lib`). Every test is skipped unless the environment names a test instance:

- `PATROL_SUITE_CONTEXTPATROL_URL`, `PATROL_SUITE_CONTEXTPATROL_TOKEN_FILE` and `PATROL_SUITE_CONTEXTPATROL_MIRRORS`
  (the mirrors folder that instance reads; in the ContextPatrol checkout, start it with `bun run serve`
  (`bun apps/mcp/main.ts`) on a free port);
- `PATROL_SUITE_TRACEPATROL_URL` and `PATROL_SUITE_TRACEPATROL_TOKEN_FILE` (a test stack with its own prefix, see the
  TracePatrol operations guide).

Implemented: the implementation and review profiles on each stack, and the lexical-only answer for `java-lib`.
Listed as `todo` and not yet implemented: the cross-module cases that need a Patrol world wired to real clients
(handoff with the outbox stopped, lessons by phase and by stack, equal codebase hash across plan slots, impact at the
candidate sha, `/review` and `/fix`, `/improve`, modules off).

## Real script

1. `PATROL_LIVE=1 bun test packages/host/src/live/openshell.live.test.ts packages/host/src/live/harness.live.test.ts`.
2. `deployment/service/run.sh doctor --probe` all PASS.
3. A new issue in `omnipatrol-sandbox` → Spec. Follow it to the ready PR: two candidates per stage, two reviews, a
   commented scoreboard, only the winner published, candidate branches deleted, green CI. Human merge → Done.
4. Check times, scores, winners, tie-breaks and tokens with `patrol stats` and `patrol stats --issues`.
