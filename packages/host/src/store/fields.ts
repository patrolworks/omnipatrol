/** The database column of each execution field, and how its value is stored. */
import type { ExecField } from "./rows.ts";

/** The column of each execution field, which is not always its name. */
export const FIELD_COLUMN: Record<ExecField, string> = {
  reason: "reason",
  sandbox: "sandbox",
  turn_id: "turn",
  started_at: "started_at",
  deadline: "deadline_at",
  model_effective: "model_effective",
  input_tokens: "input_tokens",
  output_tokens: "output_tokens",
  cache_read_input_tokens: "cache_read_input_tokens",
  cache_write_input_tokens: "cache_write_input_tokens",
  cache_write_1h_input_tokens: "cache_write_1h_input_tokens",
  reasoning_output_tokens: "reasoning_output_tokens",
  finish_reasons: "finish_reasons",
  skills_used: "skills_used",
  cost_usd: "cost_usd",
  run_seconds: "run_seconds",
  events_sha256: "events_sha256",
  tree_hash: "tree_hash",
  candidate_branch: "candidate_branch",
  candidate_sha: "candidate_sha",
  checks_state: "checks_state",
  trace_artifact_id: "trace_artifact",
  released_at: "released_at",
};
export const INSTANTS = new Set<ExecField>(["started_at", "deadline", "released_at"]);
export const JSON_FIELDS = new Set<ExecField>(["finish_reasons", "skills_used"]);
