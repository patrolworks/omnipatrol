/** The statements that are too long to read inside the class. */

export const CARD_UPSERT = `INSERT INTO cards(id, repo, issue_number, issue_source, delivery_kind, workflow, title, body, mirror_item,
  comments_from_at, accepted_stage, generation, issue_snapshot_hash, issue_artifact, base_sha,
  candidate_sha, pr_number, state, state_since_at, reason, cursor_stage, cursor_attempt, feedback,
  allow_protected, scope, updated_at, fix_since_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?::text::jsonb,?::text::jsonb,?::text::jsonb,?,?)
ON CONFLICT (id) DO UPDATE SET (repo, issue_number, issue_source, delivery_kind, workflow, title, body,
  mirror_item, comments_from_at, accepted_stage, generation, issue_snapshot_hash, issue_artifact,
  base_sha, candidate_sha, pr_number, state, state_since_at, reason, cursor_stage, cursor_attempt,
  feedback, allow_protected, scope, updated_at, fix_since_at) =
  (excluded.repo, excluded.issue_number, excluded.issue_source, excluded.delivery_kind, excluded.workflow,
  excluded.title, excluded.body, excluded.mirror_item, excluded.comments_from_at, excluded.accepted_stage,
  excluded.generation, excluded.issue_snapshot_hash, excluded.issue_artifact, excluded.base_sha,
  excluded.candidate_sha, excluded.pr_number, excluded.state, excluded.state_since_at, excluded.reason,
  excluded.cursor_stage, excluded.cursor_attempt, excluded.feedback, excluded.allow_protected,
  excluded.scope, excluded.updated_at, excluded.fix_since_at)`;
