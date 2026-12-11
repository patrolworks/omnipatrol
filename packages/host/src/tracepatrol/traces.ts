/** One trace per card and generation. Spans go to `POST /v1/traces`. */

import { type Phase, phaseOf, sha256Hex } from "@omnipatrol/kernel";
import { HARNESSES } from "../harness/index.ts";
import type { ToolCall, Usage } from "../harness/types.ts";
import { doubleAttr, intAttr, type OtlpAttribute, stringAttr, stringListAttr } from "./otlp.ts";
import { providerName, rawProvider } from "./provider.ts";
import { redact } from "./redact.ts";
import { type SessionMeta, sessionId } from "./session.ts";
import type { ExecutionView, SelectionView, TurnEventView } from "./types.ts";

const LOCAL: SessionMeta = { instance: "local", epoch: "0" };

export const TELEMETRY_VERSION = "1";

const SPAN_KIND_INTERNAL = 1;
const SPAN_KIND_CLIENT = 3;
const MAX_TOOL_SPANS = 500;

export function traceId(cardId: string, generation: number): string {
  return sha256Hex(new TextEncoder().encode(`${cardId}:g${generation}`)).slice(0, 32);
}

export function spanId(executionId: string): string {
  return sha256Hex(new TextEncoder().encode(executionId)).slice(0, 16);
}

/** Finished, and a build candidate only once CI is out of pending. Uncertain stays out. */
export function isExportable(execution: Pick<ExecutionView, "state" | "candidate_sha" | "checks_state">): boolean {
  if (execution.state !== "accepted" && execution.state !== "failed" && execution.state !== "cancelled") return false;
  if (execution.candidate_sha != null && (execution.checks_state ?? "pending") === "pending") return false;
  return true;
}

/** Unix seconds, possibly fractional, as nanoseconds with millisecond precision. */
export function nano(seconds: number): string {
  return `${BigInt(Math.round(seconds * 1000)) * 1_000_000n}`;
}

function sortedJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([key, inner]) => [key, sortJson(inner)]));
  }
  return value;
}

/** The issue of a card, `owner/repo#n`. The session is `instance-epoch/card`, not this string. */
export const issueOf = (at: { repo: string; issue_number: number }): string => `${at.repo}#${at.issue_number}`;

function traceAttrs(
  at: { repo: string; issue_number: number } | undefined,
  generation: number,
  configHash = "",
): OtlpAttribute[] {
  return patrolAttrs({
    issue: at && issueOf(at),
    generation: String(generation),
    version: TELEMETRY_VERSION,
    config_hash: configHash,
  });
}

/** Patrol's own attributes. Whatever has a standard `gen_ai.*` name does not belong here. */
function patrolAttrs(meta: Record<string, unknown>): OtlpAttribute[] {
  const out: OtlpAttribute[] = [];
  for (const [key, value] of Object.entries(meta)) {
    if (value === "" || value === null || value === undefined) continue;
    const name = `patrol.${key}`;
    if (typeof value === "number") out.push(Number.isInteger(value) ? intAttr(name, value) : doubleAttr(name, value));
    else out.push(stringAttr(name, String(value)));
  }
  return out;
}

function span(input: {
  traceId: string;
  spanId: string;
  name: string;
  kind: number;
  start: number;
  end: number;
  attributes: OtlpAttribute[];
  events?: { name: string; timeUnixNano: string; attributes: OtlpAttribute[] }[];
  parent?: string;
  status: number;
}): Record<string, unknown> {
  const out: Record<string, unknown> = {
    traceId: input.traceId,
    spanId: input.spanId,
    name: input.name,
    kind: input.kind,
    startTimeUnixNano: nano(input.start),
    endTimeUnixNano: nano(Math.max(input.end, input.start)),
    status: { code: input.status },
    attributes: input.attributes,
    events: input.events ?? [],
  };
  if (input.parent) out.parentSpanId = input.parent;
  return out;
}

function memoryMeta(execution: ExecutionView): Record<string, string> {
  const ref = execution.inputs.find((item) => item.kind === "memory");
  return ref ? { memory: "on", "memory.sha256": ref.sha256 } : { memory: "off" };
}

function failed(execution: ExecutionView): boolean {
  return execution.state === "failed" || execution.state === "uncertain" || execution.result_status === "blocked";
}

/**
 * When the turn ended: its start plus the time it ran in the sandbox. `finished_at` is when the bridge collected
 * the result, up to a poll later, and is only used when the run time is unknown.
 */
export function endedAt(execution: ExecutionView): number | null {
  const { started_at: started, finished_at: finished, run_seconds: run } = execution;
  if (started == null || run == null) return finished ?? null;
  return finished == null ? started + run : Math.min(finished, started + run);
}

/** The profile's basename: a small set of roles, never an id. */
export function roleOf(execution: Pick<ExecutionView, "profile">): string {
  return execution.profile?.split(/[/:]/).filter(Boolean).at(-1) ?? "patrol";
}

function providerAttrs(execution: ExecutionView): OtlpAttribute[] {
  const name = providerName(execution.harness, execution.model);
  const raw = name === "_OTHER" ? rawProvider(execution.harness, execution.model) : "";
  return [stringAttr("gen_ai.provider.name", name), ...patrolAttrs({ "provider.raw": raw })];
}

export function toolCallsOf(execution: ExecutionView, events: TurnEventView[]): ToolCall[] {
  return HARNESSES[execution.harness]?.toolCalls(events) ?? [];
}

/** One `execute_tool` child of the agent per call. Arguments and results are never sent. */
export function toolSpans(
  execution: ExecutionView,
  events: TurnEventView[],
  meta: SessionMeta = LOCAL,
): Record<string, unknown>[] {
  return toolCallsOf(execution, events)
    .slice(0, MAX_TOOL_SPANS)
    .map((call, index) => {
      const attributes = [
        stringAttr("gen_ai.conversation.id", sessionId(meta, execution.card_id)),
        stringAttr("gen_ai.operation.name", "execute_tool"),
        stringAttr("gen_ai.agent.name", roleOf(execution)),
        stringAttr("gen_ai.tool.name", call.name),
        ...patrolAttrs({ issue: issueOf(execution), execution_id: execution.execution_id }),
      ];
      if (call.call_id) attributes.push(stringAttr("gen_ai.tool.call.id", call.call_id));
      if (call.type) attributes.push(stringAttr("gen_ai.tool.type", call.type));
      if (call.error) attributes.push(stringAttr("error.type", call.error));
      return span({
        traceId: traceId(execution.card_id, execution.generation),
        spanId: sha256Hex(new TextEncoder().encode(`tool:${execution.execution_id}:${index}`)).slice(0, 16),
        parent: spanId(execution.execution_id),
        name: `execute_tool ${call.name}`,
        kind: SPAN_KIND_INTERNAL,
        start: call.start,
        end: call.end,
        attributes,
        status: call.error ? 2 : 1,
      });
    });
}

/** `error.type` of an execution, or "" when it did not fail. */
export function errorType(execution: ExecutionView): string {
  return failed(execution) ? execution.result_status || execution.state : "";
}

export function executionSpan(
  execution: ExecutionView,
  events: TurnEventView[],
  meta: SessionMeta = LOCAL,
): Record<string, unknown> {
  const error = failed(execution);
  const attributes = [
    ...traceAttrs(execution, execution.generation, execution.config_hash),
    stringAttr("gen_ai.conversation.id", sessionId(meta, execution.card_id)),
    stringAttr("gen_ai.operation.name", "invoke_agent"),
    stringAttr("gen_ai.agent.name", roleOf(execution)),
    ...providerAttrs(execution),
    ...usageAttrs(execution),
  ];
  if (error) attributes.push(stringAttr("error.type", errorType(execution)));
  if ((execution.skills_used ?? []).length > 0)
    attributes.push(stringListAttr("patrol.skills", execution.skills_used ?? []));
  const start = execution.started_at ?? execution.created_at;
  const queue = execution.started_at != null ? execution.started_at - execution.created_at : null;
  attributes.push(
    ...patrolAttrs({
      instance: meta.instance,
      card: execution.card_id,
      execution_id: execution.execution_id,
      stage: execution.stage,
      attempt: execution.attempt,
      slot: execution.slot,
      infra_retry: execution.infra_retry,
      harness: execution.harness,
      effort: execution.effort,
      state: execution.state,
      result_status: execution.result_status,
      reason: execution.reason,
      "profile.sha256": execution.profile_hash,
      "rubric.sha256": execution.rubric_sha256,
      sandbox: execution.sandbox,
      queue_seconds: queue,
      "events.sha256": execution.events_sha256,
      "candidate.sha": execution.candidate_sha,
      tree_hash: execution.tree_hash,
      "ci.state": execution.checks_state,
      "trace.artifact_id": execution.trace_artifact_id,
      ...memoryMeta(execution),
    }),
  );
  const dropped = toolCallsOf(execution, events).length - MAX_TOOL_SPANS;
  if (dropped > 0) attributes.push(intAttr("patrol.tools.truncated", dropped));
  return span({
    traceId: traceId(execution.card_id, execution.generation),
    spanId: spanId(execution.execution_id),
    name: `invoke_agent ${roleOf(execution)}`,
    kind: SPAN_KIND_CLIENT,
    parent: workflowId(execution.card_id, execution.generation, phaseOf(execution.stage)),
    start,
    end: endedAt(execution) ?? start,
    attributes,
    status: error ? 2 : 1,
  });
}

/** One `/improve` run: its own session `I-<n>`, `stage improve`, and no card. */
export function improveSpan(input: {
  meta: SessionMeta;
  runId: number;
  harness: string;
  model: string;
  effort: string | null;
  skills: readonly string[];
  start: number;
  end: number;
  failed: boolean;
  reason: string | null;
  /** What the harness reported for the turn; absent when it reported nothing. */
  usage?: Usage | null;
}): Record<string, unknown> {
  const attributes = [
    stringAttr("gen_ai.conversation.id", sessionId(input.meta, `I-${input.runId}`)),
    stringAttr("gen_ai.operation.name", "invoke_agent"),
    stringAttr("gen_ai.agent.name", "scout"),
    ...(input.usage
      ? usageAttrs({
          model: input.model,
          model_effective: input.usage.model,
          finish_reasons: input.usage.finish_reasons,
          input_tokens: input.usage.input_tokens,
          output_tokens: input.usage.output_tokens,
          cache_read_input_tokens: input.usage.cache_read_input_tokens,
          cache_write_input_tokens: input.usage.cache_write_input_tokens,
          cache_write_1h_input_tokens: input.usage.cache_write_1h_input_tokens,
          reasoning_output_tokens: input.usage.reasoning_output_tokens,
          cost_usd: input.usage.cost_usd,
        })
      : [stringAttr("gen_ai.request.model", input.model)]),
    ...patrolAttrs({
      instance: input.meta.instance,
      execution_id: `improve-${input.runId}`,
      stage: "improve",
      harness: input.harness,
      effort: input.effort,
      state: input.failed ? "failed" : "succeeded",
      reason: input.reason,
      version: TELEMETRY_VERSION,
    }),
  ];
  if (input.skills.length > 0) attributes.push(stringListAttr("patrol.skills", [...input.skills]));
  return span({
    traceId: traceId(`improve-${input.runId}`, 1),
    spanId: spanId(`improve-${input.runId}`),
    name: "invoke_agent scout",
    kind: SPAN_KIND_CLIENT,
    start: input.start,
    end: input.end,
    attributes,
    status: input.failed ? 2 : 1,
  });
}

/**
 * The one place where tokens, models and cost of a turn are sent. What a harness does not report is left out, never
 * zero: a turn without a usage report says nothing about tokens.
 */
type UsageFields = Pick<
  ExecutionView,
  | "model"
  | "model_effective"
  | "finish_reasons"
  | "input_tokens"
  | "output_tokens"
  | "cache_read_input_tokens"
  | "cache_write_input_tokens"
  | "cache_write_1h_input_tokens"
  | "reasoning_output_tokens"
  | "cost_usd"
>;

function usageAttrs(execution: UsageFields): OtlpAttribute[] {
  const out = [stringAttr("gen_ai.request.model", execution.model)];
  if (execution.model_effective) out.push(stringAttr("gen_ai.response.model", execution.model_effective));
  const reasons = execution.finish_reasons ?? [];
  if (reasons.length > 0) out.push(stringListAttr("gen_ai.response.finish_reasons", reasons));
  const input = execution.input_tokens ?? 0;
  const output = execution.output_tokens ?? 0;
  if (input + output > 0) {
    out.push(intAttr("gen_ai.usage.input_tokens", input), intAttr("gen_ai.usage.output_tokens", output));
  }
  const parts: [string, number | undefined][] = [
    ["gen_ai.usage.cache_read.input_tokens", execution.cache_read_input_tokens],
    ["gen_ai.usage.cache_write.input_tokens", execution.cache_write_input_tokens],
    ["gen_ai.usage.reasoning.output_tokens", execution.reasoning_output_tokens],
    ["tracepatrol.usage.cache_write.1h_input_tokens", execution.cache_write_1h_input_tokens],
  ];
  out.push(...parts.flatMap(([key, value]) => (value ? [intAttr(key, value)] : [])));
  // What the harness says it paid; the gateway prices the tokens itself.
  if (execution.cost_usd != null) out.push(doubleAttr("tracepatrol.usage.cost", execution.cost_usd));
  return out;
}

function workflowId(cardId: string, generation: number, phase: Phase): string {
  return sha256Hex(new TextEncoder().encode(`wf:${cardId}:g${generation}:${phase}`)).slice(0, 16);
}

/** A phase is ready once something was selected, or once none of its executions can still change. */
export function isPhaseExportable(executions: ExecutionView[], selections: SelectionView[]): boolean {
  return selections.length > 0 || (executions.length > 0 && executions.every(isExportable));
}

function selectionAttrs(selection: SelectionView): OtlpAttribute[] {
  return patrolAttrs({
    "selection.id": selection.selection_id,
    "selection.winner_slot": selection.winner_slot || "none",
    "selection.tie_rule": selection.tiebreak,
  });
}

/** Everything one selection decided. Each attempt keeps its own event on the workflow span. */
function selectionEvent(selection: SelectionView): { name: string; timeUnixNano: string; attributes: OtlpAttribute[] } {
  return {
    name: "patrol.selection",
    timeUnixNano: nano(selection.created_at),
    attributes: [
      ...selectionAttrs(selection),
      ...patrolAttrs({
        attempt: selection.attempt,
        "rubric.sha256": selection.rubric_sha256,
        "selection.winner_execution_id": selection.winner_execution_id,
        "selection.feedback": redact(sortedJson(selection.feedback)),
      }),
    ],
  };
}

/** One per card, generation and phase, over every attempt. A resend replaces it. */
export function workflowSpan(
  cardId: string,
  generation: number,
  phase: Phase,
  executions: ExecutionView[],
  selections: SelectionView[],
  meta: SessionMeta = LOCAL,
): Record<string, unknown> {
  const ordered = [...selections].sort((a, b) => a.created_at - b.created_at);
  const latest = ordered.at(-1);
  const starts = executions.map((execution) => execution.started_at ?? execution.created_at);
  const ends = executions.map((execution) => execution.finished_at ?? execution.started_at ?? execution.created_at);
  const start = Math.min(...(starts.length > 0 ? starts : ordered.map((selection) => selection.created_at)));
  const name = `patrol-${phase.toLowerCase()}`;
  return span({
    traceId: traceId(cardId, generation),
    spanId: workflowId(cardId, generation, phase),
    name: `invoke_workflow ${name}`,
    kind: SPAN_KIND_INTERNAL,
    start,
    end: latest ? latest.created_at : Math.max(start, ...ends),
    attributes: [
      ...traceAttrs(executions.at(-1) ?? selections.at(-1), generation, executions.at(-1)?.config_hash),
      stringAttr("gen_ai.conversation.id", sessionId(meta, cardId)),
      stringAttr("gen_ai.operation.name", "invoke_workflow"),
      stringAttr("gen_ai.agent.name", name),
      ...patrolAttrs({ phase }),
      ...(latest ? selectionAttrs(latest) : []),
    ],
    events: ordered.map(selectionEvent),
    status: 1,
  });
}
