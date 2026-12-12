import type { ExecState, InputRef, Phase, Stage } from "@omnipatrol/kernel";
import type { SessionMeta } from "./session.ts";

/** The columns the exporter reads. Database names stay snake_case. */
export type ExecutionView = {
  /** Where the card is: its key says nothing. */
  repo: string;
  issue_number: number;
  execution_id: string;
  card_id: string;
  generation: number;
  stage: Stage;
  attempt: number;
  slot: string;
  infra_retry: number;
  state: ExecState;
  harness: string;
  model: string;
  effort: string | null;
  profile_hash: string;
  /** Configured profile path, such as `agents/developer`. Null on rows recorded before it was kept. */
  profile?: string | null;
  config_hash: string;
  inputs: InputRef[];
  created_at: number;
  rubric_sha256?: string | null;
  sandbox?: string | null;
  started_at?: number | null;
  finished_at?: number | null;
  reason?: string | null;
  result_status?: string | null;
  model_effective?: string | null;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_write_input_tokens?: number;
  cache_write_1h_input_tokens?: number;
  reasoning_output_tokens?: number;
  finish_reasons?: string[];
  /** The skills of the bundle that the agent said it read, by full name. */
  skills_used?: string[];
  cost_usd?: number | null;
  run_seconds?: number | null;
  events_sha256?: string | null;
  tree_hash?: string | null;
  candidate_sha?: string | null;
  checks_state?: string | null;
  trace_artifact_id?: string | null;
};

export type TurnEventView = {
  seq: number;
  kind: string;
  payload: unknown;
  received_at: number;
};

export type ScoreView = {
  category: string;
  score: number;
  evidence: string;
};

export type SelectionView = {
  /** Where the card is: its key says nothing. */
  repo: string;
  issue_number: number;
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
};

export interface TelemetrySource {
  meta(): Promise<SessionMeta>;
  unexportedExecutions(): Promise<ExecutionView[]>;
  unexportedSelections(): Promise<SelectionView[]>;
  unscoredSelections(): Promise<SelectionView[]>;
  turnEvents(executionId: string): Promise<TurnEventView[]>;
  scores(executionId: string): Promise<ScoreView[]>;
  round(cardId: string, generation: number, stage: Stage, attempt: number): Promise<ExecutionView[]>;
  /** Every attempt of the producer and reviewer stages of one phase. */
  phaseExecutions(cardId: string, generation: number, phase: Phase): Promise<ExecutionView[]>;
  phaseSelections(cardId: string, generation: number, phase: Phase): Promise<SelectionView[]>;
  markExported(executionIds: string[], selectionIds: string[]): Promise<void>;
  /** Finished executions whose metrics were not sent yet. */
  unmeasuredExecutions(): Promise<ExecutionView[]>;
  unmeasuredSelections(): Promise<SelectionView[]>;
  markMetricsExported(executionIds: string[], selectionIds: string[]): Promise<void>;
  markScoresExported(selectionIds: string[]): Promise<void>;
}

/** A curated lesson. It travels as one `gen_ai.memory.records` entry of an `upsert_memory` span. */
export type MemoryRecord = {
  id: string;
  content: string;
  context: string;
  /** ISO-8601 UTC. */
  occurred_at: string;
  tags: string[];
  metadata: Record<string, unknown>;
};
