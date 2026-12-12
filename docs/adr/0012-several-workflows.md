# 0012. Several named workflows in `omnipatrol.yaml`

**Status:** accepted, 2026-12-06.

**Context.** Previously `omnipatrol.yaml` defined a single `workflow` with one set of stage settings and `workflow.limits`.
Operators want to choose between workflows per card (for example a two-candidate `default` workflow and a one-candidate
`fast` workflow) without losing blind review guarantees or per-harness concurrency bounds across active cards.

**Decision.**

- **Declared in YAML only (`workflows:`).** Workflows are configured statically under `workflows.<name>` (`^[a-z][a-z0-9-]{0,30}$`)
  in `omnipatrol.yaml`, with `workflow_limits` kept global at the top level because harness limits protect machine capacity
  across all running cards. Exactly one workflow sets `default: true`. Neither the HTTP API nor the shell creates or
  edits workflows.
- **Blind review invariant stays intact.** Every phase in every workflow validates that its reviewer (and optional
  `reviewer_fallback`) uses a different harness from all configured candidates in that phase, including one-candidate
  stages.
- **Cards bind immutably at `/start`.** `cards.workflow` starts empty (`""`) in Backlog, is set by `/start [workflow]`
  (defaulting to the single `default: true` workflow) or when a card starts from the mirror, and stays fixed across
  rounds and `/restart`. Unknown workflow names are refused before creating or mutating a card.
- **Removed outright.** `workflow.stages`, `workflow.limits`, and `config.stage(...)` are removed without aliases;
  unknown keys in `omnipatrol.yaml` remain configuration errors.

**Consequences.** Reconcile reads all stage recipes, rubrics, handoff mode, retry limits, and `enabled_through` through
the card's bound workflow (`bridge.config.workflowOf(card.workflow || null)`), while `dispatchPending` enforces
`workflow_limits` globally across cards of any workflow. The read API exposes `GET /api/v1/workflows` and includes
`workflow` on card summaries and views so operators can inspect workflow graphs and choose a workflow when starting a card.
