/** Row shapes of the store. Column names stay snake_case. */

import { randomBytes } from "node:crypto";
import type { CommandKind, Cursor } from "@omnipatrol/kernel";
import { type ExecState, type InputRef, type Phase, type Stage, sha256Hex } from "@omnipatrol/kernel";
import { jsonText, nullableSeconds, seconds } from "./db.ts";

export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreError";
  }
}

export class AlreadyActive extends StoreError {
  constructor(message: string) {
    super(message);
    this.name = "AlreadyActive";
  }
}

export class DuplicateDispatch extends StoreError {
  constructor(message: string) {
    super(message);
    this.name = "DuplicateDispatch";
  }
}

export class AtCapacity extends StoreError {
  constructor(message: string) {
    super(message);
    this.name = "AtCapacity";
  }
}

export class StaleGeneration extends StoreError {
  constructor(message: string) {
    super(message);
    this.name = "StaleGeneration";
  }
}

export class IllegalTransition extends StoreError {
  constructor(message: string) {
    super(message);
    this.name = "IllegalTransition";
  }
}

export class LockHeld extends StoreError {
  constructor(message: string) {
    super(message);
    this.name = "LockHeld";
  }
}

export class KeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyError";
  }
}

export type BoardRequest = {
  id: number;
  kind: Exclude<CommandKind, "retry">;
  argument: string | null;
  repo: string;
  issue_number: number;
  requested_at: number;
  handled_at: number | null;
  outcome: string | null;
  source: "cli" | "console";
};

/** `mirror_item_id` of a card taken off the mirror: it returns with its next column, not before. */
export const OFF_MIRROR = "";

export type IssueSource = "forge" | "native";
export type DeliveryKind = "pr" | "branch";

export type Card = {
  card_id: string;
  repo: string;
  issue_number: number;
  issue_source: IssueSource;
  delivery_kind: DeliveryKind;
  workflow: string;
  /** The issue's, kept on the card. */
  title: string;
  body: string;
  /** The item that shows this card on a mirror of the board, when there is one. */
  mirror_item_id: string | null;
  /** Commands in comments written before this are the issue's history, not requests. */
  comments_from: number;
  cursor: Cursor;
  accepted_stage: string;
  generation: number;
  issue_snapshot_hash: string | null;
  issue_artifact_id: string | null;
  base_sha: string | null;
  candidate_sha: string | null;
  pr_number: number | null;
  state: string;
  state_since: number;
  reason: string;
  feedback: string[];
  allow_protected: string[];
  scope: string[];
  updated_at: number;
  /** Epoch seconds: comments on the pull request before this were already handed to a build. */
  fix_since: number;
};

export function newCard(partial: Pick<Card, "card_id" | "repo" | "issue_number" | "cursor"> & Partial<Card>): Card {
  return {
    issue_source: partial.issue_number < 0 ? "native" : "forge",
    delivery_kind: "pr",
    workflow: "",
    title: "",
    body: "",
    mirror_item_id: null,
    comments_from: 0,
    accepted_stage: "Backlog",
    generation: 1,
    issue_snapshot_hash: null,
    issue_artifact_id: null,
    base_sha: null,
    candidate_sha: null,
    pr_number: null,
    state: "idle",
    state_since: 0,
    reason: "",
    feedback: [],
    allow_protected: [],
    scope: [],
    updated_at: 0,
    fix_since: 0,
    ...partial,
  };
}

export type Execution = {
  execution_id: string;
  card_id: string;
  generation: number;
  stage: Stage;
  attempt: number;
  slot: string;
  infra_retry: number;
  dispatch_key: string;
  state: ExecState;
  harness: string;
  model: string;
  effort: string | null;
  profile_hash: string;
  profile: string | null;
  config_hash: string;
  inputs: InputRef[];
  deadline: number;
  created_at: number;
  rubric_sha256: string | null;
  expected_head: string | null;
  sandbox: string | null;
  turn_id: string | null;
  started_at: number | null;
  finished_at: number | null;
  reason: string;
  result_status: string | null;
  model_effective: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_write_input_tokens: number;
  cache_write_1h_input_tokens: number;
  reasoning_output_tokens: number;
  finish_reasons: string[];
  skills_used: string[];
  cost_usd: number | null;
  run_seconds: number | null;
  events_offset: number;
  events_sha256: string | null;
  tree_hash: string | null;
  candidate_branch: string | null;
  candidate_sha: string | null;
  checks_state: string | null;
  trace_artifact_id: string | null;
  released_at: number | null;
  exported_at: number | null;
};

export type Artifact = {
  artifact_id: string;
  card_id: string;
  execution_id: string | null;
  kind: string;
  sha256: string;
  data: Uint8Array;
};

export function newArtifact(cardId: string, executionId: string | null, kind: string, data: Uint8Array): Artifact {
  return {
    artifact_id: `a-${kind}-${randomBytes(6).toString("hex")}`,
    card_id: cardId,
    execution_id: executionId,
    kind,
    sha256: sha256Hex(data),
    data,
  };
}

export type Receipt = {
  receipt_id: string;
  execution_id: string;
  card_id: string;
  stage: Stage;
  generation: number;
  status: string;
  inputs: InputRef[];
  artifact_refs: InputRef[];
  head_sha: string | null;
  result_json: string;
  created_at: number;
  invalidated_at: number | null;
};

export type Score = { category: string; score: number; evidence: string };

export type SelectionRow = {
  selection_id: string;
  card_id: string;
  generation: number;
  phase: Phase;
  attempt: number;
  winner_slot: string | null;
  winner_execution_id: string | null;
  rubric_sha256: string;
  totals: Record<string, number>;
  eligible: Record<string, boolean>;
  reasons: Record<string, string>;
  tiebreak: string | null;
  feedback: Record<string, string[]>;
  created_at: number;
  invalidated_at: number | null;
  exported_at: number | null;
  scores_exported_at: number | null;
};

export type TurnEvent = {
  execution_id: string;
  seq: number;
  offset: number;
  received_at: number;
  kind: string;
  payload: Record<string, unknown>;
};

export type OutboxOp = {
  operation_key: string;
  card_id: string;
  type: string;
  payload: Record<string, unknown>;
};

export type QuotaRow = { harness: string; until: number; reason: string; seen_at: number };
export type ProblemRow = {
  card_id: string;
  execution_id: string | null;
  kind: string;
  signature: string;
  summary: string;
  at: number;
};

export const EXEC_FIELDS = [
  "reason",
  "sandbox",
  "turn_id",
  "started_at",
  "deadline",
  "model_effective",
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_write_input_tokens",
  "cache_write_1h_input_tokens",
  "reasoning_output_tokens",
  "finish_reasons",
  "skills_used",
  "cost_usd",
  "run_seconds",
  "events_sha256",
  "tree_hash",
  "candidate_branch",
  "candidate_sha",
  "checks_state",
  "trace_artifact_id",
  "released_at",
] as const;

export type ExecField = (typeof EXEC_FIELDS)[number];
export type FieldValue = string | number | null;

export function dumpRefs(refs: readonly InputRef[]): string {
  return JSON.stringify(refs.map((ref) => ({ kind: ref.kind, id: ref.id, sha256: ref.sha256 })));
}

export function parseRefs(raw: string): InputRef[] {
  const value = JSON.parse(raw) as unknown;
  if (!Array.isArray(value)) throw new StoreError("expected input refs");
  return value.map((item) => {
    const ref = item as Partial<InputRef>;
    if (typeof ref.kind !== "string" || typeof ref.id !== "string" || typeof ref.sha256 !== "string") {
      throw new StoreError("expected input refs");
    }
    return { kind: ref.kind, id: ref.id, sha256: ref.sha256 };
  });
}

export function parseStrings(raw: string): string[] {
  const value = JSON.parse(raw) as unknown;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new StoreError("expected a string list");
  return value;
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function num(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

export function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function nullableNum(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

export function executionFrom(row: object): Execution {
  const record = row as Record<string, unknown>;
  return executionFromRecord(record);
}

function executionFromRecord(row: Record<string, unknown>): Execution {
  return {
    execution_id: str(row.execution_id),
    card_id: str(row.card_id),
    generation: num(row.generation),
    stage: str(row.stage) as Stage,
    attempt: num(row.attempt),
    slot: str(row.slot),
    infra_retry: num(row.infra_retry),
    dispatch_key: str(row.dispatch_key),
    state: str(row.state) as ExecState,
    harness: str(row.harness),
    model: str(row.model),
    effort: nullableString(row.effort),
    profile_hash: str(row.profile_hash),
    profile: nullableString(row.profile),
    config_hash: str(row.config_hash),
    inputs: parseRefs(jsonText(row.inputs)),
    deadline: seconds(row.deadline),
    created_at: seconds(row.created_at),
    rubric_sha256: nullableString(row.rubric_sha256),
    expected_head: nullableString(row.expected_head),
    sandbox: nullableString(row.sandbox),
    turn_id: nullableString(row.turn_id),
    started_at: nullableSeconds(row.started_at),
    finished_at: nullableSeconds(row.finished_at),
    reason: str(row.reason),
    result_status: nullableString(row.result_status),
    model_effective: nullableString(row.model_effective),
    input_tokens: num(row.input_tokens),
    output_tokens: num(row.output_tokens),
    cache_read_input_tokens: num(row.cache_read_input_tokens),
    cache_write_input_tokens: num(row.cache_write_input_tokens),
    cache_write_1h_input_tokens: num(row.cache_write_1h_input_tokens),
    reasoning_output_tokens: num(row.reasoning_output_tokens),
    finish_reasons: row.finish_reasons == null ? [] : (JSON.parse(jsonText(row.finish_reasons)) as string[]),
    skills_used: row.skills_used == null ? [] : (JSON.parse(jsonText(row.skills_used)) as string[]),
    cost_usd: nullableNum(row.cost_usd),
    run_seconds: nullableNum(row.run_seconds),
    events_offset: num(row.events_offset),
    events_sha256: nullableString(row.events_sha256),
    tree_hash: nullableString(row.tree_hash),
    candidate_branch: nullableString(row.candidate_branch),
    candidate_sha: nullableString(row.candidate_sha),
    checks_state: nullableString(row.checks_state),
    trace_artifact_id: nullableString(row.trace_artifact_id),
    released_at: nullableSeconds(row.released_at),
    exported_at: nullableSeconds(row.exported_at),
  };
}

export function workFrom(row: object): Card {
  const record = row as Record<string, unknown>;
  const issueNumber = num(record.issue_number);
  return {
    card_id: str(record.card_id),
    repo: str(record.repo),
    issue_number: issueNumber,
    issue_source: record.issue_source === "native" ? "native" : "forge",
    delivery_kind: record.delivery_kind === "branch" ? "branch" : "pr",
    workflow: str(record.workflow),
    title: str(record.title),
    body: str(record.body),
    mirror_item_id: nullableString(record.mirror_item_id),
    comments_from: seconds(record.comments_from),
    cursor: { stage: str(record.cursor_stage) as Stage, attempt: num(record.cursor_attempt) },
    accepted_stage: str(record.accepted_stage),
    generation: num(record.generation),
    issue_snapshot_hash: nullableString(record.issue_snapshot_hash),
    issue_artifact_id: nullableString(record.issue_artifact_id),
    base_sha: nullableString(record.base_sha),
    candidate_sha: nullableString(record.candidate_sha),
    pr_number: nullableNum(record.pr_number),
    state: str(record.state),
    state_since: seconds(record.state_since),
    reason: str(record.reason),
    feedback: parseStrings(jsonText(record.feedback)),
    allow_protected: parseStrings(jsonText(record.allow_protected)),
    scope: parseStrings(jsonText(record.scope)),
    updated_at: seconds(record.updated_at),
    fix_since: seconds(record.fix_since),
  };
}
