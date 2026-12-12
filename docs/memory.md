# Validating memory

Memory exists to make OmniPatrol better, and that has to be measured, not assumed. This page is how to run the
comparison and how to decide.

## Setting up the A/B

1. Pick a repository with `tracepatrol` configured and give a phase two candidates that are equal in everything but
   `memory`: the same `harness`, `model` and `effort`, with `memory: true` on slot A and `memory: false` on slot B.
2. Let real cards run. The recall is read once per attempt and shared, so the two slots differ only by that file. The
   reviewer is blind and unchanged, and it never sees memory.
3. Keep the rubric and the personas fixed for the whole comparison: the score is versioned by the rubric file hash.

## Reading `patrol stats --memory`

```sh
patrol stats --memory [--since 2026-12-01] [--repo owner/repo] [--json]
```

One row for each **repository and phase**; two repositories never share a row. A **pair** is a first attempt in which
one slot received a non-empty `memory` and another did not, with the same harness, model and effort.

| Column                                       | Meaning                                                         |
| -------------------------------------------- | --------------------------------------------------------------- |
| `pairs`                                      | first attempts compared                                         |
| `eligible_first_attempt_memory` / `_control` | share of the pairs whose slot was eligible on the first attempt |
| `delta_pp`                                   | memory minus control, in percentage points                      |
| `mean_score_memory` / `_control`             | mean reviewer score over every category of the pair             |
| `ci_pass_memory` / `_control`                | share of pairs whose candidate passed the required checks       |

The row `excluded` counts attempts whose memory was empty or unavailable. They are never paired, so an outage cannot
look like a result.

## Deciding

- Collect at least 20 pairs for a repository and phase before reading `delta_pp`.
- Memory stays on for that phase only if eligibility and score do not drop and the cost in tokens is acceptable.
- A difference inside the spread of the control is noise. Run longer, do not tune the lessons to the sample.
- If memory does not help, turn it off for the phase. The handoff between phases is local and does not depend on it.
