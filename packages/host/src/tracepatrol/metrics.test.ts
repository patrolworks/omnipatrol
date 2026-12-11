import { expect, test } from "bun:test";
import { sha256Hex } from "@omnipatrol/kernel";
import { metricsBatch } from "./metrics.ts";
import type { ExecutionView, SelectionView, TurnEventView } from "./types.ts";

const execution: ExecutionView = {
  execution_id: "e-1",
  card_id: "o/r#1",
  repo: "o/r",
  issue_number: 1,
  generation: 1,
  stage: "build",
  attempt: 1,
  slot: "A",
  infra_retry: 0,
  state: "accepted",
  result_status: "succeeded",
  harness: "claude",
  model: "claude-opus-5-5",
  effort: null,
  profile: "agents/developer",
  profile_hash: "p".repeat(64),
  config_hash: "c",
  inputs: [],
  created_at: 990,
  started_at: 1_000,
  finished_at: 1_004,
  input_tokens: 100,
  output_tokens: 50,
  cache_read_input_tokens: 30,
};

type Point = {
  attributes: { key: string; value: { stringValue: string } }[];
  startTimeUnixNano: string;
  timeUnixNano: string;
  asInt?: string;
  count?: string;
  sum?: number;
  min?: number;
  max?: number;
  bucketCounts?: string[];
  explicitBounds?: number[];
};
type Metric = {
  name: string;
  unit: string;
  sum?: { aggregationTemporality: number; isMonotonic: boolean; dataPoints: Point[] };
  histogram?: { aggregationTemporality: number; dataPoints: Point[] };
};

function metricsOf(rows: ExecutionView[], events: TurnEventView[] = []): Map<string, Metric> {
  const batch = metricsBatch("patrol-o_r", rows, () => events) as {
    resourceMetrics: { scopeMetrics: { metrics: Metric[] }[] }[];
  } | null;
  const metrics = batch?.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
  return new Map(metrics.map((metric) => [metric.name, metric]));
}

function points(metric: Metric | undefined): Point[] {
  return metric?.sum?.dataPoints ?? metric?.histogram?.dataPoints ?? [];
}

function attrs(point: Point | undefined): Record<string, string> {
  return Object.fromEntries((point?.attributes ?? []).map((item) => [item.key, item.value.stringValue]));
}

/** The end of the execution plus its fixed millisecond offset, in nanoseconds. */
function timeOf(executionId: string, end: number): string {
  const offset = Number.parseInt(sha256Hex(new TextEncoder().encode(executionId)).slice(0, 8), 16) % 1000;
  return `${BigInt(end * 1000 + offset) * 1_000_000n}`;
}

test("one finished execution: delta token counters and the two durations", async () => {
  const metrics = metricsOf([execution]);
  expect([...metrics.keys()].sort()).toEqual([
    "gen_ai.client.inference.usage.cache_read.input_tokens",
    "gen_ai.client.inference.usage.input_tokens",
    "gen_ai.client.inference.usage.output_tokens",
    "gen_ai.client.invoke_agent.duration",
  ]);
  const input = metrics.get("gen_ai.client.inference.usage.input_tokens");
  expect([input?.unit, input?.sum?.aggregationTemporality, input?.sum?.isMonotonic]).toEqual(["{token}", 1, true]);
  expect(points(input)[0]?.asInt).toBe("100");
  expect(points(input)[0]?.startTimeUnixNano).toBe("1000000000000");
  expect(points(input)[0]?.timeUnixNano).toBe(timeOf("e-1", 1_004));
  expect(attrs(points(input)[0])).toEqual({
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.provider.name": "anthropic",
    "gen_ai.request.model": "claude-opus-5-5",
    "gen_ai.token.modality": "unknown",
  });
  expect(points(metrics.get("gen_ai.client.inference.usage.output_tokens"))[0]?.asInt).toBe("50");
  expect(points(metrics.get("gen_ai.client.inference.usage.cache_read.input_tokens"))[0]?.asInt).toBe("30");

  const agent = points(metrics.get("gen_ai.client.invoke_agent.duration"))[0];
  expect(agent?.explicitBounds?.at(-1)).toBe(86400);
  expect([agent?.count, agent?.sum, agent?.min, agent?.max]).toEqual(["1", 4, 4, 4]);
  expect(attrs(agent)).toEqual({
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": "developer",
    "gen_ai.provider.name": "anthropic",
  });
});

test("tool durations are grouped by tool and outcome; a failed turn says its error", async () => {
  const call = (seq: number, at: number, type: string, block: Record<string, unknown>) => ({
    seq,
    kind: "message",
    received_at: at,
    payload: { type, message: { content: [block] } },
  });
  const events = [
    call(1, 1_001, "assistant", { type: "tool_use", id: "a", name: "Bash" }),
    call(2, 1_002, "user", { type: "tool_result", tool_use_id: "a" }),
    call(3, 1_002, "assistant", { type: "tool_use", id: "b", name: "Bash" }),
    call(4, 1_005, "user", { type: "tool_result", tool_use_id: "b" }),
    call(5, 1_005, "assistant", { type: "tool_use", id: "c", name: "Bash" }),
    call(6, 1_006, "user", { type: "tool_result", tool_use_id: "c", is_error: true }),
  ];
  const metrics = metricsOf([{ ...execution, state: "failed", result_status: null }], events);
  const tools = points(metrics.get("gen_ai.execute_tool.duration"));
  expect(tools.map((point) => [attrs(point)["error.type"] ?? "ok", point.count, point.sum])).toEqual([
    ["ok", "2", 4],
    ["tool_error", "1", 1],
  ]);
  expect(attrs(tools[0])["gen_ai.tool.name"]).toBe("Bash");
  expect(attrs(points(metrics.get("gen_ai.client.invoke_agent.duration"))[0])["error.type"]).toBe("failed");
});

test("two executions ending in the same second do not share a point time", async () => {
  const input = metricsOf([execution, { ...execution, execution_id: "e-2" }]).get(
    "gen_ai.client.inference.usage.input_tokens",
  );
  expect(points(input).map((point) => point.timeUnixNano)).toEqual([timeOf("e-1", 1_004), timeOf("e-2", 1_004)]);
  expect(new Set(points(input).map((point) => point.timeUnixNano)).size).toBe(2);
});

test("an execution that never ran and used nothing has no metrics", async () => {
  const idle = { ...execution, started_at: null, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
  expect(metricsBatch("patrol-o_r", [idle], () => [])).toBeNull();
});

const selection: SelectionView = {
  selection_id: "s-1",
  card_id: "o/r#1",
  repo: "o/r",
  issue_number: 1,
  generation: 1,
  phase: "Build",
  attempt: 1,
  winner_slot: "A",
  winner_execution_id: "e-1",
  rubric_sha256: "r".repeat(64),
  totals: { A: 91, B: 55 },
  eligible: { A: true, B: false, C: false },
  reasons: {},
  tiebreak: null,
  feedback: {},
  created_at: 1_120,
};

function selectionMetrics(round: ExecutionView[]): Map<string, Metric> {
  const batch = metricsBatch(
    "patrol-o_r",
    [],
    () => [],
    [selection],
    () => round,
  ) as {
    resourceMetrics: { scopeMetrics: { metrics: Metric[] }[] }[];
  };
  return new Map(batch.resourceMetrics[0]?.scopeMetrics[0]?.metrics.map((metric) => [metric.name, metric]));
}

test("a selection reports the round duration, each score and eligibility, without ids", async () => {
  const metrics = selectionMetrics([
    execution,
    { ...execution, execution_id: "e-2", slot: "B", harness: "opencode", model: "deepseek-v4.1-flash" },
    // C has the model and role of B: both land on one series and must not overwrite each other.
    { ...execution, execution_id: "e-3", slot: "C", harness: "opencode", model: "deepseek-v4.1-flash" },
    { ...execution, execution_id: "e-r", slot: "A", stage: "build-review", started_at: 1_010, finished_at: 1_100 },
  ]);
  const round = points(metrics.get("patrol.round.duration"));
  expect([metrics.get("patrol.round.duration")?.unit, round[0]?.sum]).toEqual(["s", 120]);
  expect(attrs(round[0])).toEqual({ "patrol.phase": "Build" });

  const scores = points(metrics.get("patrol.candidate.score"));
  expect(scores.map((point) => [attrs(point)["gen_ai.request.model"], point.count, point.sum])).toEqual([
    ["claude-opus-5-5", "1", 91],
    ["deepseek-v4.1-flash", "1", 55],
  ]);
  expect(scores[0]?.explicitBounds).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  expect(attrs(scores[0])).toEqual({
    "patrol.phase": "Build",
    "gen_ai.agent.name": "developer",
    "gen_ai.request.model": "claude-opus-5-5",
  });

  const eligible = points(metrics.get("patrol.candidate.eligible"));
  expect(eligible.map((point) => [attrs(point)["patrol.eligible"], point.asInt])).toEqual([
    ["true", "1"],
    ["false", "2"],
  ]);
});

test("quota failures and CI results are counted from the execution", async () => {
  const metrics = metricsOf([
    { ...execution, state: "failed", result_status: null, reason: "quota: limit reached", checks_state: null },
    { ...execution, execution_id: "e-2", checks_state: "failure" },
  ]);
  const quota = points(metrics.get("patrol.quota.failures"));
  expect(quota.map((point) => [attrs(point), point.asInt])).toEqual([
    [{ "patrol.phase": "Build", "patrol.harness": "claude" }, "1"],
  ]);
  const ci = points(metrics.get("patrol.ci.result"));
  expect(ci.map((point) => attrs(point))).toEqual([
    {
      "patrol.phase": "Build",
      "patrol.ci.state": "failure",
      "gen_ai.agent.name": "developer",
      "gen_ai.request.model": "claude-opus-5-5",
    },
  ]);
});

test("durations are the turn's run time, not the wait until it was collected", async () => {
  const metrics = metricsOf([{ ...execution, finished_at: 1_076, run_seconds: 42 }]);
  expect(points(metrics.get("gen_ai.client.invoke_agent.duration"))[0]?.sum).toBe(42);
});
