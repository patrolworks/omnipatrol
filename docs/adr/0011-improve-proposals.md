# 0011. `/improve`: one proposal with evidence, a gate in code, and a Backlog card

**Status:** accepted, 2026-12-04.

**Context.** The Patrol learns from the work it performs: a `/fix` comment and the memory of a card are evidence of what
goes wrong. Turning that evidence into improvement work needs a step that does not depend on a card, does not write code
by itself, and does not flood the board with proposals nobody asked for.

**Decision.**

- **One proposal at a time, one per repository.** `/improve` runs the `patrol-workflow:scout` persona with read-only
  access to the default branch. The result carries at most one proposal, and `{"proposal": null}` is a valid, honest
  answer. A repository queue (`improve_runs`) runs one request at a time and `max_open` bounds the open proposals.
- **The gate is code, not a model.** File and line must exist at the base commit, a memory id must be in `memory.md`, a
  metric id must be in `stats.md`, the fingerprint must not repeat a card in any state, and `max_open` is honoured. The
  first failure is the answer, and nothing is created.
- **The run is read-only.** The sandbox is created with the harness providers only: no forge credential, so no push is
  authorized. Only `result.json` is read; anything else the agent wrote is ignored.
- **The proposal is an issue, not a pull request.** An accepted proposal becomes a card in the Backlog through the same
  path as `patrol add`, with origin `proposal`, the fingerprint and the `patrol:proposal` label. A human decides whether
  it enters Spec.

**Consequences.** The function justified itself or not through `patrol stats --proposals`: requests, created, refused
by reason (evidence, duplicate, `max_open`), accepted, done and cancelled, and the median time from request to answer.
A wrong or invented citation costs a failed proposal, never a card. The scout has no write access, so no proposal can
carry a hidden change.
