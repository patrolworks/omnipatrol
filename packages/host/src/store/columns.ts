/** The column lists of the tables, aliased to the names the rows keep: the contract key is `id` in Postgres. */

export const CARD_COLUMNS = `cards.id as card_id, cards.repo, cards.issue_number, cards.issue_source,
  cards.delivery_kind, cards.workflow, cards.origin, cards.proposal_fingerprint, cards.title, cards.body,
  cards.mirror_item as mirror_item_id, cards.comments_from_at as comments_from, cards.accepted_stage,
  cards.generation, cards.issue_snapshot_hash, cards.issue_artifact as issue_artifact_id, cards.base_sha,
  cards.candidate_sha, cards.pr_number, cards.state, cards.state_since_at as state_since, cards.reason,
  cards.cursor_stage, cards.cursor_attempt, cards.feedback, cards.allow_protected, cards.scope, cards.updated_at,
  cards.fix_since_at as fix_since`;

export const EXECUTION_COLUMNS = `id as execution_id, card_id, generation, stage, attempt, slot, infra_retry,
  dispatch_key, state, harness, model, effort, profile_hash, rubric_sha256, config_hash, inputs, expected_head,
  deadline_at as deadline, created_at, sandbox, turn as turn_id, started_at, finished_at, reason, result_status,
  model_effective, input_tokens, output_tokens, cost_usd, run_seconds, events_offset, events_sha256, tree_hash,
  candidate_branch, candidate_sha, checks_state, trace_artifact as trace_artifact_id, released_at, exported_at,
  profile, cache_read_input_tokens, cache_write_input_tokens, reasoning_output_tokens, finish_reasons,
  metrics_exported_at, cache_write_1h_input_tokens, skills_used`;

export const SELECTION_COLUMNS = `id as selection_id, card_id, generation, phase, attempt, winner_slot,
  winner_execution as winner_execution_id, rubric_sha256, totals, eligible, reasons, tiebreak, feedback, created_at,
  invalidated_at, invalidated_reason, exported_at, scores_exported_at, metrics_exported_at`;

export const RECEIPT_COLUMNS = `id as receipt_id, execution_id, card_id, stage, generation, receipt_status as status,
  inputs, artifact_refs, head_sha, result_json, created_at, invalidated_at, invalidated_reason`;

export const ARTIFACT_COLUMNS = `id as artifact_id, card_id, execution_id, artifact_kind as kind, sha256, data,
  size, created_at`;

export const TURN_EVENT_COLUMNS = `id, execution_id, seq, event_offset as offset, received_at, event_kind as kind,
  payload, exported, created_at`;

export const DEPLOY_COLUMNS = `id, card_id, sha, request as request_id, state, confirm, requested_by, requested_at,
  finished_at, message, created_at`;

export const PULL_REVIEW_COLUMNS = `id, card_id, provider, head_sha, state, requested_at, finished_at, request_ref,
  findings_json, reason, created_at`;

export const IMPROVE_COLUMNS = `id, repo, requested_by, source, source_ref, focus, state, base_sha, execution_id,
  outcome, reason, card_id, inputs, restarts, created_at, updated_at`;

export const CLOSURE_COLUMNS = `id, card_id, generation, attempt, slot, infra_retry, harness, reason,
  expires_at as until, closed_at, execution_id as delivery_execution_id, created_at`;
