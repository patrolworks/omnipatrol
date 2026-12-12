-- The OmniPatrol's state. One card is one piece of work, and its key is the Patrol's own.
create table cards (
  id text primary key,
  repo text not null,
  issue_number integer not null,
  issue_source text not null default 'forge' check (issue_source in ('forge', 'native')),
  delivery_kind text not null default 'pr' check (delivery_kind in ('pr', 'branch')),
  workflow text not null default '',
  origin text not null default 'issue',
  proposal_fingerprint text,
  title text not null,
  body text not null,
  mirror_item text,
  comments_from_at timestamptz not null,
  accepted_stage text not null,
  generation integer not null,
  issue_snapshot_hash text,
  issue_artifact text,
  base_sha text,
  candidate_sha text,
  pr_number integer,
  state text not null check (state in ('idle', 'dispatch', 'running', 'awaiting_ci', 'awaiting_approval', 'ready', 'blocked', 'done', 'discarded', 'cancelled', 'accepted')),
  state_since_at timestamptz not null,
  reason text not null,
  cursor_stage text not null,
  cursor_attempt integer not null,
  feedback jsonb not null,
  allow_protected jsonb not null,
  scope jsonb not null,
  updated_at timestamptz not null,
  fix_since_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint cards_repo_issue_number_key unique (repo, issue_number)
);
create index cards_updated_at_idx on cards (updated_at);

create sequence card_numbers_seq;

create table executions (
  id text primary key,
  seq bigint generated always as identity,
  card_id text not null references cards(id),
  generation integer not null,
  stage text not null,
  attempt integer not null,
  slot text not null,
  infra_retry integer not null,
  dispatch_key text not null,
  state text not null check (state in ('intent', 'creating', 'provisioning', 'running', 'collecting', 'accepted', 'failed', 'cancelled', 'uncertain')),
  harness text not null,
  model text not null,
  effort text,
  profile_hash text not null,
  rubric_sha256 text,
  config_hash text not null,
  inputs jsonb not null,
  expected_head text,
  deadline_at timestamptz not null,
  created_at timestamptz not null default now(),
  sandbox text,
  turn text,
  started_at timestamptz,
  finished_at timestamptz,
  reason text not null default '',
  result_status text,
  model_effective text,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cost_usd double precision,
  run_seconds integer,
  events_offset integer not null default 0,
  events_sha256 text,
  tree_hash text,
  candidate_branch text,
  candidate_sha text,
  checks_state text,
  trace_artifact text,
  released_at timestamptz,
  exported_at timestamptz,
  profile text,
  cache_read_input_tokens integer not null default 0,
  cache_write_input_tokens integer not null default 0,
  reasoning_output_tokens integer not null default 0,
  finish_reasons jsonb,
  metrics_exported_at timestamptz,
  cache_write_1h_input_tokens integer not null default 0,
  skills_used jsonb,
  constraint executions_dispatch_key_key unique (dispatch_key),
  constraint executions_sandbox_key unique (sandbox)
);
create index executions_card_id_generation_stage_attempt_idx on executions (card_id, generation, stage, attempt);
create unique index executions_card_id_slot_key on executions (card_id, slot) where state not in ('accepted', 'failed', 'cancelled');

create table artifacts (
  id text primary key,
  seq bigint generated always as identity,
  card_id text not null references cards(id),
  execution_id text references executions(id),
  artifact_kind text not null,
  sha256 text not null,
  data bytea not null,
  size integer not null,
  created_at timestamptz not null default now()
);
create index artifacts_execution_id_idx on artifacts (execution_id);

create table receipts (
  id text primary key,
  seq bigint generated always as identity,
  execution_id text not null references executions(id),
  card_id text not null references cards(id),
  stage text not null,
  generation integer not null,
  receipt_status text not null,
  inputs jsonb not null,
  artifact_refs jsonb not null,
  head_sha text,
  result_json text not null,
  created_at timestamptz not null default now(),
  invalidated_at timestamptz,
  invalidated_reason text,
  constraint receipts_execution_id_key unique (execution_id)
);
create index receipts_card_id_idx on receipts (card_id);

create table scores (
  id bigint generated always as identity primary key,
  execution_id text not null references executions(id),
  category text not null,
  score integer not null,
  evidence text not null,
  created_at timestamptz not null default now(),
  constraint scores_execution_id_category_key unique (execution_id, category)
);

create table selections (
  id text primary key,
  seq bigint generated always as identity,
  card_id text not null references cards(id),
  generation integer not null,
  phase text not null,
  attempt integer not null,
  winner_slot text,
  winner_execution text,
  rubric_sha256 text not null,
  totals jsonb not null,
  eligible jsonb not null,
  reasons jsonb not null,
  tiebreak text,
  feedback jsonb not null,
  created_at timestamptz not null default now(),
  invalidated_at timestamptz,
  invalidated_reason text,
  exported_at timestamptz,
  scores_exported_at timestamptz,
  metrics_exported_at timestamptz,
  constraint selections_card_id_generation_phase_attempt_key unique (card_id, generation, phase, attempt)
);

create table turn_events (
  id bigint generated always as identity primary key,
  execution_id text not null references executions(id),
  seq integer not null,
  event_offset integer not null,
  received_at timestamptz not null,
  event_kind text not null,
  payload jsonb not null,
  exported boolean not null default false,
  created_at timestamptz not null default now(),
  constraint turn_events_execution_id_seq_key unique (execution_id, seq)
);
create index turn_events_exported_idx on turn_events (exported) where exported = false;

create table events (
  id bigint generated always as identity primary key,
  source text not null,
  source_event text not null,
  card_id text references cards(id),
  event_type text not null,
  processed_at timestamptz not null,
  outcome text not null,
  created_at timestamptz not null default now(),
  constraint events_source_source_event_key unique (source, source_event)
);

create table outboxes (
  id bigint generated always as identity primary key,
  operation_key text not null,
  card_id text not null references cards(id),
  type text not null check (type in ('status', 'comment', 'create_issue', 'close', 'delete_branch', 'label', 'ready', 'retain', 'draft')),
  payload jsonb not null,
  state text not null check (state in ('pending', 'done')),
  remote_ref text,
  last_error text,
  retry_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint outboxes_operation_key_key unique (operation_key)
);
create index outboxes_card_id_type_state_idx on outboxes (card_id, type, state);

create table quotas (
  id bigint generated always as identity primary key,
  harness text not null,
  expires_at timestamptz not null,
  reason text not null,
  seen_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint quotas_harness_key unique (harness)
);

create table build_quota_closures (
  id bigint generated always as identity primary key,
  card_id text not null references cards(id),
  generation integer not null,
  attempt integer not null,
  slot text not null,
  infra_retry integer not null,
  harness text not null,
  reason text not null,
  expires_at timestamptz not null,
  closed_at timestamptz not null,
  execution_id text not null references executions(id),
  created_at timestamptz not null default now(),
  constraint build_quota_closures_card_id_generation_attempt_slot_key unique (card_id, generation, attempt, slot)
);

create table problems (
  id bigint generated always as identity primary key,
  card_id text not null,
  execution_id text references executions(id),
  problem_kind text not null,
  signature text not null,
  summary text not null,
  happened_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index problems_signature_idx on problems (signature);

create table pr_checks (
  id bigint generated always as identity primary key,
  seq bigint generated always as identity,
  card_id text not null references cards(id),
  sha text not null,
  state text not null check (state in ('pending', 'success', 'failure', 'infra', 'retrying', 'resolved')),
  happened_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint pr_checks_card_id_sha_key unique (card_id, sha)
);

create table board_requests (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('add', 'start', 'discard', 'approve', 'revise', 'allow-path', 'restart', 'stop', 'review', 'fix', 'improve', 'deploy', 'deploy-confirm')),
  repo text not null,
  issue_number integer not null,
  requested_at timestamptz not null,
  handled_at timestamptz,
  outcome text,
  argument text,
  source text not null,
  created_at timestamptz not null default now()
);

create table comment_marks (
  id bigint generated always as identity primary key,
  repo text not null,
  marked_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint comment_marks_repo_key unique (repo)
);

create table native_issues (
  id bigint generated always as identity primary key,
  card_id text not null references cards(id),
  repo text not null,
  destination text,
  marker text not null,
  remote_number integer,
  remote_url text,
  created_at timestamptz not null default now(),
  constraint native_issues_card_id_key unique (card_id),
  constraint native_issues_marker_key unique (marker)
);
create unique index native_issues_repo_remote_number_key on native_issues (repo, remote_number);

create table native_deliveries (
  id bigint generated always as identity primary key,
  card_id text not null references cards(id),
  url text not null,
  created_at timestamptz not null default now(),
  constraint native_deliveries_card_id_key unique (card_id)
);

create table local_checks (
  id text primary key,
  state text not null check (state in ('pending', 'success', 'failure', 'infra', 'retrying', 'resolved')),
  deadline_at timestamptz not null,
  released_at timestamptz,
  created_at timestamptz not null default now()
);

create table metas (
  id bigint generated always as identity primary key,
  key text not null,
  value text not null,
  created_at timestamptz not null default now(),
  constraint metas_key_key unique (key)
);

create table step_contexts (
  id bigint generated always as identity primary key,
  card_id text not null references cards(id),
  generation integer not null,
  stage text not null,
  attempt integer not null,
  commit_sha text not null,
  kind text not null check (kind in ('codebase', 'repo', 'instructions', 'handoff', 'memory', 'impact')),
  outcome text not null,
  artifact_id text references artifacts(id),
  created_at timestamptz not null default now(),
  constraint step_contexts_card_id_generation_stage_attempt_commit_sha_kind_key unique (card_id, generation, stage, attempt, commit_sha, kind)
);

create table pull_reviews (
  id bigint generated always as identity primary key,
  card_id text not null references cards(id),
  provider text not null,
  head_sha text not null,
  state text not null check (state in ('requested', 'done', 'failed')),
  requested_at timestamptz not null,
  finished_at timestamptz,
  request_ref text,
  findings_json jsonb,
  reason text,
  created_at timestamptz not null default now(),
  constraint pull_reviews_card_id_provider_head_sha_key unique (card_id, provider, head_sha)
);

create table ci_events (
  id bigint generated always as identity primary key,
  card_id text not null references cards(id),
  delivery text not null,
  sha text not null,
  check_name text not null,
  sequence integer not null,
  run text,
  state text not null check (state in ('pending', 'success', 'failure', 'infra', 'retrying', 'resolved', 'superseded')),
  created_at timestamptz not null default now(),
  constraint ci_events_card_id_delivery_sha_check_name_key unique (card_id, delivery, sha, check_name)
);

create table improve_runs (
  id bigint generated always as identity primary key,
  repo text not null,
  requested_by text not null,
  source text not null check (source in ('comment', 'cli', 'console', 'schedule')),
  source_ref text not null,
  focus text,
  state text not null check (state in ('queued', 'running', 'done', 'failed')),
  base_sha text,
  execution_id text references executions(id),
  outcome text,
  reason text,
  card_id text references cards(id),
  inputs jsonb not null default '[]'::jsonb,
  restarts integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null,
  constraint improve_runs_source_ref_key unique (source_ref)
);
create index improve_runs_repo_state_created_at_idx on improve_runs (repo, state, created_at);

create table deploys (
  id bigint generated always as identity primary key,
  card_id text not null references cards(id),
  sha text not null,
  request text not null,
  state text not null check (state in ('requested', 'ok', 'needs_confirm', 'failed')),
  confirm boolean not null default false,
  requested_by text not null,
  requested_at timestamptz not null,
  finished_at timestamptz,
  message text,
  created_at timestamptz not null default now(),
  constraint deploys_card_id_sha_key unique (card_id, sha)
);
create unique index deploys_request_key on deploys (request);

create function artifacts_immutable() returns trigger language plpgsql as $$
begin
  raise exception 'artifacts are immutable';
end;
$$;
create trigger artifacts_no_update before update on artifacts for each row execute function artifacts_immutable();
create trigger artifacts_no_delete before delete on artifacts for each row execute function artifacts_immutable();
