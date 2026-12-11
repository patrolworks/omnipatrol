/** Shared bridge state. The five responsibilities take this and do not own the clock. */

import { randomBytes } from "node:crypto";
import type { Config, WorkflowConfig } from "@omnipatrol/config";
import type { Pending, Want } from "@omnipatrol/kernel";
import {
  isBuildDelivery,
  isReview,
  type Phase,
  producerOf,
  type Rules,
  type Stage,
  sha256Hex,
  signature,
} from "@omnipatrol/kernel";
import type { ContextPort } from "../contextpatrol/client.ts";
import { ForgeError } from "../forge/github/errors.ts";
import type { Code, Issues, Mirror } from "../forge/ports.ts";
import type { Harness } from "../harness/types.ts";
import type { LogFields, Logger } from "../log.ts";
import { type Persona, personaOf } from "../plugin/index.ts";
import type { PullReviewer } from "../review/port.ts";
import type { AgentRuntime, RuntimeProblem } from "../runtime/types.ts";
import type { Artifact, Card, Execution } from "../store/rows.ts";
import type { Store } from "../store/store.ts";
import type { MemoryPort } from "../tracepatrol/open.ts";
import { providerName } from "../tracepatrol/provider.ts";
import { redact } from "../tracepatrol/redact.ts";
import { roleOf } from "../tracepatrol/traces.ts";
import type { EventReader } from "./events.ts";
import type { Publisher } from "./ports.ts";

export const MAX_PATCH_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_BYTES = 1024 * 1024;
export const MAX_RESULT_BYTES = 256 * 1024;
export const FILENAMES: Record<string, string> = {
  issue: "issue.md",
  spec: "spec.md",
  plan: "plan.md",
  diff: "candidate.diff.txt",
  checks: "checks.json",
  "build-report": "build-report.md",
  rubric: "rubric.yaml",
  telemetry: "telemetry.json",
  memory: "memory.md",
  context: "context.md",
  codebase: "codebase.md",
  repo: "repo.md",
  instructions: "repo-instructions.md",
  handoff: "handoff.md",
  impact: "impact.md",
};

export type RoundDispatch = { pending: Pending; want: Want; generation: number; cursor: Card["cursor"] };

export type Bridge = {
  config: Config;
  store: Store;
  issues: Issues;
  code: Code;
  /** Null when no GitHub Project shows the board. */
  mirror: Mirror | null;
  runtime: AgentRuntime;
  publisher: Publisher;
  harnesses: Record<string, Harness>;
  memory: MemoryPort | null;
  codeContext: ContextPort | null;
  /** Where the `/improve` span goes, when TracePatrol is configured. */
  exporter?: { emitSpan(repo: string, span: Record<string, unknown>, instance: string): Promise<boolean> } | undefined;
  /** Runs one claimed `/improve` request beside the tick; absent until the scout is wired. */
  improveRunner?: ((bridge: Bridge, run: import("../store/improve.ts").ImproveRun) => Promise<void>) | undefined;
  /** Idle unless `open_code_review` is configured. A review runs beside the tick, not inside it. */
  /** The providers that review a pull request, by name. A provider that is off is not here. */
  reviewers: Record<string, PullReviewer>;
  contextQueries: Map<string, Promise<Artifact | null>>;
  reader: EventReader;
  log: Logger;
  draining: boolean;
  commentMark: Map<string, string>;
  pending: RoundDispatch[];
  dispatched: number;
  accepted: number;
  repoTails: Map<string, Promise<void>>;
  rules(item?: Card | null): Rules;
};

export type TickReport = { dispatched: number; accepted: number; errors: string[] };

export function sandboxName(dispatchKey: string): string {
  return `p${sha256Hex(encode(dispatchKey)).slice(0, 17)}`;
}

export function modelsMatch(expected: string, actual: string): boolean {
  const left = expected.split("/").at(-1)?.split("#")[0]?.split(":")[0] ?? expected;
  return left === (actual.split("/").at(-1) ?? actual);
}

/** What a log line says of its card: the key, and where it is. */
export function commentSource(bridge: Bridge, repo: string): string {
  const backend = bridge.config.backend(repo);
  return backend.kind === "forgejo" ? `comment:${new URL(backend.url).href.replace(/\/$/, "")}` : "comment";
}

export function cardFields(card: Card): LogFields {
  return { card_id: card.card_id, repo: card.repo, issue: `${card.repo}#${card.issue_number}` };
}

export async function work(bridge: Bridge, cardId: string): Promise<Card> {
  const item = await bridge.store.getCard(cardId);
  if (!item) throw new Error(`missing card ${cardId}`);
  return item;
}

export function withState(bridge: Bridge, item: Card, state: string, reason = ""): Card {
  return { ...item, state, state_since: bridge.store.now(), reason };
}

export function tokensOf(execution: Execution): number {
  return execution.input_tokens + execution.output_tokens;
}

export function workflowOf(bridge: Bridge, item?: Card | null): WorkflowConfig {
  return bridge.config.workflowOf(item?.workflow || null);
}

export async function pick(bridge: Bridge, stage: Stage, slot: string, item?: Card | null) {
  const cfg = workflowOf(bridge, item).stage(stage);
  if (!isReview(stage)) return cfg.agent(stage, slot);
  if (item) {
    const kept = (await bridge.store.round(item.card_id, item.generation, stage, item.cursor.attempt)).filter(
      (execution) => execution.state !== "failed" && execution.state !== "cancelled",
    );
    const first = kept[0];
    if (first) {
      const same = cfg.agentOf(stage, slot, first.harness);
      if (same) return same;
    }
  }
  return cfg.agent(stage, slot, new Set(Object.keys(await bridge.store.activeQuotas())));
}

export async function agentFor(bridge: Bridge, stage: Stage, slot: string, item?: Card | null): Promise<Persona> {
  return personaOf(bridge.config, await pick(bridge, stage, slot, item), `${stage}/${slot}`);
}

export async function agentOf(bridge: Bridge, execution: Execution, item?: Card | null): Promise<Persona | null> {
  const card = item ?? (await bridge.store.getCard(execution.card_id));
  const ref = workflowOf(bridge, card)
    .stage(execution.stage)
    .agentOf(execution.stage, execution.slot, execution.harness);
  return ref ? personaOf(bridge.config, ref, `${execution.stage}/${execution.slot}`) : null;
}

export function rubricOf(bridge: Bridge, phase: Phase, item?: Card | null) {
  return bridge.config.path(workflowOf(bridge, item).stage(phase).rubric);
}

export async function acceptedProducer(
  bridge: Bridge,
  item: Card,
  phase: Phase,
  attempt: number,
  slot: string,
): Promise<Execution | null> {
  const rows = await bridge.store.round(item.card_id, item.generation, producerOf(phase), attempt);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const execution = rows[i];
    if (
      execution &&
      execution.slot === slot &&
      execution.state === "accepted" &&
      execution.result_status === "succeeded"
    ) {
      return execution;
    }
  }
  return null;
}

export async function buildDeliveries(bridge: Bridge, item: Card) {
  const attempt = item.cursor.attempt;
  const closed = new Set(
    (await bridge.store.buildQuotaClosures(item.card_id, item.generation, attempt)).map((closure) => closure.slot),
  );
  const deliveries = new Map(
    (await bridge.store.round(item.card_id, item.generation, "build", attempt))
      .filter(isBuildDelivery)
      .map((row) => [row.slot, row]),
  );
  return workflowOf(bridge, item)
    .stage("Build")
    .slots.flatMap((slot) => {
      const execution = deliveries.get(slot);
      return execution && !closed.has(slot) ? [execution] : [];
    });
}

export async function winnerArtifact(bridge: Bridge, item: Card, phase: Phase, kind: string): Promise<Artifact | null> {
  const selection = await bridge.store.winner(item.card_id, phase);
  if (!selection?.winner_execution_id) return null;
  return (
    (await bridge.store.artifactsOf(selection.winner_execution_id)).find((artifact) => artifact.kind === kind) ?? null
  );
}

export async function candidateArtifact(
  bridge: Bridge,
  item: Card,
  phase: Phase,
  slot: string,
  kind: string,
): Promise<Artifact | null> {
  const execution = await acceptedProducer(bridge, item, phase, item.cursor.attempt, slot);
  if (!execution) return null;
  return (await bridge.store.artifactsOf(execution.execution_id)).find((artifact) => artifact.kind === kind) ?? null;
}

export async function rememberProblem(
  bridge: Bridge,
  cardId: string,
  executionId: string | null,
  kind: string,
  summary: string,
): Promise<void> {
  const clean = redact(summary);
  await bridge.store.addProblem(cardId, executionId, kind, signature(clean), clean.slice(0, 1000));
}

export async function withRepo<T>(bridge: Bridge, repo: string, body: () => Promise<T>): Promise<T> {
  const previous = bridge.repoTails.get(repo) ?? Promise.resolve();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  bridge.repoTails.set(repo, tail);
  await previous;
  try {
    return await body();
  } finally {
    release();
  }
}

/** A state change of an execution, with what ties it to its trace. */
export async function logExecution(
  bridge: Bridge,
  level: keyof Logger,
  event: string,
  execution: Execution,
  extra: LogFields = {},
): Promise<void> {
  const { card_id, generation, execution_id, stage, slot, attempt, harness, model, result_status } = execution;
  const card = await work(bridge, card_id);
  const state = event.slice(event.indexOf(".") + 1);
  const blocked = result_status === "blocked" || extra.result_status === "blocked";
  const failed = state === "failed" || state === "uncertain" || blocked;
  bridge.log[level](event, {
    ...cardFields(card),
    workflow: card.workflow || undefined,
    generation,
    execution_id,
    stage,
    slot,
    attempt,
    harness,
    agent: roleOf(execution),
    provider: providerName(harness, model),
    model,
    // The same value the span of this execution carries.
    error_type: failed ? (blocked ? "blocked" : result_status || state) : null,
    ...extra,
  });
}

export async function guard(
  label: string,
  errors: string[],
  step: () => Promise<void>,
  log: Logger,
  fields: LogFields = {},
): Promise<void> {
  try {
    await step();
  } catch (exc) {
    if (exc instanceof Error && exc.name === "Crash") throw exc;
    const name = exc instanceof Error ? exc.name : "Error";
    const message = exc instanceof Error ? exc.message : String(exc);
    if (!(exc instanceof ForgeError) && !isRuntimeProblem(exc)) {
      const stack = exc instanceof Error ? (exc.stack ?? message) : message;
      log.error("tick.unexpected_failure", { ...fields, error: stack });
    }
    errors.push(`${label}: ${name}: ${redact(message)}`);
  }
}

export function hexId(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

export function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function decode(data: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(data);
}

export function isoUtc(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(".000Z", "+00:00");
}

function isRuntimeProblem(exc: unknown): exc is RuntimeProblem {
  return (
    exc instanceof Error &&
    (exc.name === "RuntimeProblem" ||
      exc.name === "RuntimeDown" ||
      exc.name === "RuntimeAmbiguous" ||
      exc.name === "RuntimeRejected")
  );
}

export function artifactText(data: Uint8Array): string {
  return decode(data);
}

export function must<T>(value: T | null | undefined, message: string): T {
  if (value == null) throw new Error(message);
  return value;
}
