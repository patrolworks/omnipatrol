/**
 * Delta points to `POST /v1/metrics`: the standard GenAI metrics per finished execution, and `patrol.*` per
 * execution and selection. Dimensions are low cardinality: never an id.
 */

import { phaseOf, producerOf, QUOTA_PREFIX, sha256Hex } from "@omnipatrol/kernel";
import { type OtlpAttribute, resource, stringAttr } from "./otlp.ts";
import { providerName } from "./provider.ts";
import { endedAt, errorType, roleOf, TELEMETRY_VERSION, toolCallsOf } from "./traces.ts";
import type { ExecutionView, SelectionView, TurnEventView } from "./types.ts";

const DELTA = 1;
const SHORT_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
const AGENT_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600, 7200, 18000, 43200, 86400];

const SCORE_BUCKETS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

type Window = { startTimeUnixNano: string; timeUnixNano: string };
type Metric = { name: string; unit: string; kind: "sum" | "histogram"; points: Record<string, unknown>[] };
type Group<T> = { attributes: OtlpAttribute[]; values: T[] };

/**
 * The gateway identifies a point by its series and time. A fixed offset per execution keeps two that end together
 * apart, and a resend still lands on the same point.
 */
function window(id: string, start: number, end: number): Window {
  const offset = Number.parseInt(sha256Hex(new TextEncoder().encode(id)).slice(0, 8), 16) % 1000;
  const nanos = (millis: number) => `${BigInt(Math.round(millis)) * 1_000_000n}`;
  return { startTimeUnixNano: nanos(start * 1000), timeUnixNano: nanos(end * 1000 + offset) };
}

class Batch {
  private readonly metrics = new Map<string, Metric>();

  private add(name: string, unit: string, kind: Metric["kind"], point: Record<string, unknown>): void {
    const metric = this.metrics.get(name) ?? { name, unit, kind, points: [] };
    metric.points.push(point);
    this.metrics.set(name, metric);
  }

  count(name: string, unit: string, value: number, attributes: OtlpAttribute[], at: Window): void {
    if (value > 0) this.add(name, unit, "sum", { ...at, attributes, asInt: String(value) });
  }

  histogram(name: string, unit: string, bounds: number[], values: number[], attributes: OtlpAttribute[], at: Window) {
    const buckets = new Array<number>(bounds.length + 1).fill(0);
    for (const value of values) {
      const index = bounds.findIndex((bound) => value <= bound);
      const at = index === -1 ? bounds.length : index;
      buckets[at] = (buckets[at] ?? 0) + 1;
    }
    this.add(name, unit, "histogram", {
      ...at,
      attributes,
      count: String(values.length),
      sum: values.reduce((total, value) => total + value, 0),
      min: Math.min(...values),
      max: Math.max(...values),
      explicitBounds: bounds,
      bucketCounts: buckets.map(String),
    });
  }

  otlp(): Record<string, unknown>[] {
    return [...this.metrics.values()].map(({ name, unit, kind, points }) => ({
      name,
      unit,
      [kind]: {
        aggregationTemporality: DELTA,
        ...(kind === "sum" ? { isMonotonic: true } : {}),
        dataPoints: points,
      },
    }));
  }
}

/** Values that share a series within one window go into one point, or they would overwrite each other. */
function gather<T>(groups: Map<string, Group<T>>, attributes: OtlpAttribute[], value: T): void {
  const key = JSON.stringify(attributes);
  const group = groups.get(key) ?? { attributes, values: [] };
  group.values.push(value);
  groups.set(key, group);
}

function measure(batch: Batch, execution: ExecutionView, events: TurnEventView[]): void {
  const started = execution.started_at ?? execution.created_at;
  const at = window(execution.execution_id, started, execution.finished_at ?? started);
  const provider = stringAttr("gen_ai.provider.name", providerName(execution.harness, execution.model));
  const model = stringAttr("gen_ai.request.model", execution.model);
  const error = errorType(execution);
  const errorAttrs = error ? [stringAttr("error.type", error)] : [];

  // Totals of the whole turn: the harnesses do not say which part was text, image or audio.
  const tokenAttrs = [stringAttr("gen_ai.operation.name", "invoke_agent"), provider, model, ...errorAttrs];
  const tokens: [string, number | undefined][] = [
    ["input_tokens", execution.input_tokens],
    ["output_tokens", execution.output_tokens],
    ["cache_read.input_tokens", execution.cache_read_input_tokens],
    ["cache_write.input_tokens", execution.cache_write_input_tokens],
    ["reasoning.output_tokens", execution.reasoning_output_tokens],
  ];
  for (const [name, value] of tokens) {
    const modality = name.startsWith("reasoning.") ? [] : [stringAttr("gen_ai.token.modality", "unknown")];
    batch.count(`gen_ai.client.inference.usage.${name}`, "{token}", value ?? 0, [...tokenAttrs, ...modality], at);
  }

  const ended = endedAt(execution);
  if (execution.started_at != null && ended != null) {
    const seconds = [Math.max(0, ended - execution.started_at)];
    batch.histogram(
      "gen_ai.client.invoke_agent.duration",
      "s",
      AGENT_BUCKETS,
      seconds,
      [
        stringAttr("gen_ai.operation.name", "invoke_agent"),
        stringAttr("gen_ai.agent.name", roleOf(execution)),
        provider,
        ...errorAttrs,
      ],
      at,
    );
  }

  const tools = new Map<string, { name: string; error: string | null; seconds: number[] }>();
  for (const call of toolCallsOf(execution, events)) {
    const key = JSON.stringify([call.name, call.error]);
    const group = tools.get(key) ?? { name: call.name, error: call.error, seconds: [] };
    group.seconds.push(Math.max(0, call.end - call.start));
    tools.set(key, group);
  }
  for (const group of tools.values()) {
    const attributes = [
      stringAttr("gen_ai.operation.name", "execute_tool"),
      stringAttr("gen_ai.agent.name", roleOf(execution)),
      stringAttr("gen_ai.tool.name", group.name),
      ...(group.error ? [stringAttr("error.type", group.error)] : []),
    ];
    batch.histogram("gen_ai.execute_tool.duration", "s", SHORT_BUCKETS, group.seconds, attributes, at);
  }

  const phase = stringAttr("patrol.phase", phaseOf(execution.stage));
  if (execution.reason?.startsWith(QUOTA_PREFIX)) {
    const attributes = [phase, stringAttr("patrol.harness", execution.harness)];
    batch.count("patrol.quota.failures", "{failure}", 1, attributes, at);
  }
  if (execution.checks_state) {
    const attributes = [phase, stringAttr("patrol.ci.state", execution.checks_state), ...agentAttrs(execution)];
    batch.count("patrol.ci.result", "{result}", 1, attributes, at);
  }
}

function agentAttrs(execution: ExecutionView): OtlpAttribute[] {
  return [stringAttr("gen_ai.agent.name", roleOf(execution)), stringAttr("gen_ai.request.model", execution.model)];
}

/** The producer of a slot: the one that succeeded, else its last try. */
function producerFor(round: ExecutionView[], selection: SelectionView, slot: string): ExecutionView | undefined {
  const tries = round.filter((row) => row.stage === producerOf(selection.phase) && row.slot === slot);
  return tries.find((row) => row.state === "accepted" && row.result_status === "succeeded") ?? tries.at(-1);
}

function measureSelection(batch: Batch, selection: SelectionView, round: ExecutionView[]): void {
  const starts = round.map((row) => row.started_at ?? row.created_at);
  const start = starts.length > 0 ? Math.min(...starts) : selection.created_at;
  const at = window(selection.selection_id, start, selection.created_at);
  const phase = stringAttr("patrol.phase", selection.phase);
  const seconds = Math.max(0, selection.created_at - start);
  batch.histogram("patrol.round.duration", "s", AGENT_BUCKETS, [seconds], [phase], at);
  // The same time as the standard has it, for the phase's workflow.
  const workflow = [
    stringAttr("gen_ai.operation.name", "invoke_workflow"),
    stringAttr("gen_ai.agent.name", `patrol-${selection.phase.toLowerCase()}`),
  ];
  batch.histogram("gen_ai.invoke_agent.duration", "s", AGENT_BUCKETS, [seconds], workflow, at);

  const scores = new Map<string, Group<number>>();
  const eligible = new Map<string, Group<number>>();
  for (const [slot, ok] of Object.entries(selection.eligible)) {
    const producer = producerFor(round, selection, slot);
    const agent = producer ? agentAttrs(producer) : [];
    const total = selection.totals[slot];
    if (total !== undefined) gather(scores, [phase, ...agent], total);
    gather(eligible, [phase, stringAttr("patrol.eligible", String(ok)), ...agent], 1);
  }
  for (const group of scores.values()) {
    batch.histogram("patrol.candidate.score", "1", SCORE_BUCKETS, group.values, group.attributes, at);
  }
  for (const group of eligible.values()) {
    batch.count("patrol.candidate.eligible", "{candidate}", group.values.length, group.attributes, at);
  }
}

/** One `ExportMetricsServiceRequest` for a scope, or null when there is nothing to report. */
export function metricsBatch(
  scope: string,
  executions: ExecutionView[],
  eventsOf: (executionId: string) => TurnEventView[],
  selections: SelectionView[] = [],
  roundOf: (selection: SelectionView) => ExecutionView[] = () => [],
  instance = "local",
): Record<string, unknown> | null {
  const batch = new Batch();
  for (const execution of executions) measure(batch, execution, eventsOf(execution.execution_id));
  for (const selection of selections) measureSelection(batch, selection, roundOf(selection));
  const metrics = batch.otlp();
  if (metrics.length === 0) return null;
  return {
    resourceMetrics: [
      {
        resource: resource(scope, instance),
        scopeMetrics: [{ scope: { name: "patrol", version: TELEMETRY_VERSION }, metrics }],
      },
    ],
  };
}
