/** What the exporter sends has the shape of tracepatrol's contract examples. */
import { describe, expect, test } from "bun:test";
import { createLogger, LogQueue, memorySpans, openTelemetry, type TelemetrySource } from "@omnipatrol/host";
import { difference, fixture, type Payload, type Shape, shapes } from "./contract.ts";

type View = Awaited<ReturnType<TelemetrySource["unexportedExecutions"]>>[number];

const base = (id: string, harness: string, over: Partial<View> = {}): View => ({
  execution_id: id,
  card_id: "acme/calc#1",
  repo: "acme/calc",
  issue_number: 1,
  generation: 1,
  stage: "build",
  attempt: 1,
  slot: id,
  infra_retry: 0,
  state: "accepted",
  result_status: "succeeded",
  harness,
  model: "claude-opus-5-5",
  model_effective: "claude-opus-5-5",
  effort: "high",
  profile: "agents/developer",
  profile_hash: "p".repeat(64),
  config_hash: "c",
  inputs: [],
  created_at: 1_000,
  started_at: 1_010,
  finished_at: 1_052,
  input_tokens: 41_000,
  output_tokens: 2_100,
  cache_read_input_tokens: 30_000,
  finish_reasons: ["stop"],
  ...over,
});

/** Each harness reports what it reports: the examples say which. */
const HARNESS: Record<string, Partial<View>> = {
  claude: {
    cache_write_input_tokens: 6_000,
    cache_write_1h_input_tokens: 6_000,
    reasoning_output_tokens: 300,
    cost_usd: 0.2,
  },
  codex: { reasoning_output_tokens: 300 },
  opencode: { reasoning_output_tokens: 300, cost_usd: 0.1 },
  pi: {},
};

export async function sent(
  executions: View[],
  events: Record<string, unknown[]> = {},
  selections: unknown[] = [],
): Promise<Payload[]> {
  const out: Payload[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const signal = String(url).split("/v1/")[1] as Payload["signal"];
    out.push({ signal, body: JSON.parse(String(init?.body)) });
    return new Response("{}");
  }) as unknown as typeof fetch;
  const done = new Set<string>();
  const once = <T>(key: string, rows: T[]): T[] => (done.has(key) ? [] : rows);
  const source = {
    unexportedExecutions: () => once("spans", executions),
    unexportedSelections: () => once("spans", selections),
    unscoredSelections: () => once("notes", selections),
    unmeasuredExecutions: () => once("metrics", executions),
    unmeasuredSelections: () => once("metrics", selections),
    turnEvents: (id: string) => events[id] ?? [],
    scores: () => [],
    round: (_: string, __: number, stage: string) => executions.filter((e) => e.stage === stage),
    phaseExecutions: () => executions,
    phaseSelections: () => selections,
    markExported: () => done.add("spans"),
    markMetricsExported: () => done.add("metrics"),
    markScoresExported: () => done.add("notes"),
    meta: () => ({ instance: "test", epoch: "e" }),
  } as unknown as TelemetrySource;
  const exporter = openTelemetry(
    { enabled: true, endpoint: "http://otel.test", secret_env: "T" },
    { T: "token" },
    { fetchImpl },
  );
  await exporter.flush(source);
  return out;
}

export const named = (payloads: Payload[], name: string): Shape[] =>
  payloads.flatMap(shapes).filter((shape) => shape.name === name);

describe("one record per execution", () => {
  for (const [harness, usage] of Object.entries(HARNESS))
    test(`${harness}: the invoke_agent span has the keys of the contract's example`, async () => {
      const payloads = await sent([base("A", harness, usage)]);
      const [agent] = named(payloads, "invoke_agent");
      const [expected] = shapes(fixture(`agent-${harness}`));
      expect(difference(agent as Shape, expected as Shape)).toEqual({ missing: [], extra: [] });
      expect(agent?.attributes).toEqual(expect.arrayContaining(["patrol.instance", "patrol.card", "patrol.issue"]));
      expect(agent?.kind).toBe(3);
      expect(named(payloads, "chat")).toEqual([]);
      for (const gone of ["patrol.repo", "patrol.run_seconds", "patrol.phase"])
        expect(agent?.attributes).not.toContain(gone);
    });

  test("invoke_agent carries patrol.skills from the result", async () => {
    const used = await sent([base("A", "claude", { skills_used: ["patrol-workflow:implementation"] })]);
    const [agent] = named(used, "invoke_agent");
    expect(agent?.attributes).toContain("patrol.skills");
    expect(JSON.stringify(used)).toContain('"stringValue":"patrol-workflow:implementation"');
    const none = await sent([base("A", "claude")]);
    expect(named(none, "invoke_agent")[0]?.attributes).not.toContain("patrol.skills");
  });

  test("a turn without a usage report says nothing about tokens or cost", async () => {
    const payloads = await sent([
      base("A", "claude", {
        state: "failed",
        result_status: null,
        model_effective: null,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        finish_reasons: [],
        cost_usd: null,
      }),
    ]);
    const [agent] = named(payloads, "invoke_agent");
    expect(agent?.attributes.filter((key) => /usage|cost|response/.test(key))).toEqual([]);
    expect(agent?.attributes).toContain("error.type");
  });
});

const toolEvent = (seq: number, type: string, block: Record<string, unknown>) => ({
  seq,
  kind: type === "user" ? "tool" : "message",
  received_at: 1_011 + seq,
  payload: { type, message: { content: [block] } },
});
const tools = [
  toolEvent(1, "assistant", { type: "tool_use", id: "t1", name: "Bash", input: {} }),
  toolEvent(2, "user", { type: "tool_result", tool_use_id: "t1", content: "ok" }),
];
const selection = {
  selection_id: "s-1",
  card_id: "acme/calc#1",
  repo: "acme/calc",
  issue_number: 1,
  generation: 1,
  phase: "Build",
  attempt: 1,
  winner_slot: "B",
  winner_execution_id: "B",
  rubric_sha256: "r".repeat(64),
  totals: { A: 80, B: 90 },
  eligible: { A: true, B: true },
  reasons: { A: "types checked", B: "" },
  tiebreak: null,
  feedback: {},
  created_at: 1_100,
};
const same = (sent: Shape | undefined, name: string) =>
  expect(difference(sent as Shape, shapes(fixture(name))[0] as Shape)).toEqual({ missing: [], extra: [] });

describe("phase, tool, note and memory", () => {
  const round = () => sent([base("A", "claude"), base("B", "claude")], { A: tools }, [selection]);

  test("a phase is a workflow named like an agent, and its selections keep no totals", async () => {
    const [workflow] = named(await round(), "invoke_workflow");
    same(workflow, "workflow");
    const [event] = workflow?.events ?? [];
    expect(event?.name).toBe("patrol.selection");
    for (const key of shapes(fixture("workflow"))[0]?.events[0]?.attributes ?? [])
      expect(event?.attributes).toContain(key);
    for (const gone of ["totals", "eligible", "reasons"])
      expect(event?.attributes).not.toContain(`patrol.selection.${gone}`);
  });

  test("a tool says whose it was", async () => {
    same(named(await round(), "execute_tool")[0], "tool");
  });

  test("a note has the keys of the example", async () => {
    const notes = named(await round(), "gen_ai.evaluation.result");
    expect(notes.length).toBeGreaterThan(0);
    // Without a review there is no explanation to give.
    const explained = notes.find((note) => note.attributes.includes("gen_ai.evaluation.explanation"));
    same(explained ?? notes[0], "evaluation");
  });

  test("a lesson is one record, with its id on the span", async () => {
    const spans = memorySpans("patrol-acme_calc", [
      {
        id: "selection:s-1:B",
        content: "check the type",
        context: "review",
        occurred_at: "2026-11-28T00:00:00Z",
        tags: ["phase:build"],
        metadata: { card_id: "acme/calc#1" },
      },
    ]);
    const body = { resourceSpans: [{ scopeSpans: [{ spans }] }] };
    same(shapes({ signal: "traces", body })[0], "memory");
  });
});

describe("metrics", () => {
  const metrics = async (executions = [base("A", "claude", HARNESS.claude)]) =>
    (await sent(executions, { A: tools }, [selection])).filter((p) => p.signal === "metrics").flatMap(shapes);
  const expected = shapes(fixture("metrics"));

  test("every standard metric of the contract, with its attributes, and no inference duration", async () => {
    const found = await metrics();
    for (const metric of expected) {
      const sentMetric = found.find((m) => m.name === metric.name);
      expect([metric.name, sentMetric?.attributes]).toEqual([metric.name, metric.attributes]);
    }
    expect(found.map((m) => m.name)).not.toContain("gen_ai.client.inference.duration");
    expect(found.filter((m) => m.name.startsWith("gen_ai.") && !expected.some((e) => e.name === m.name))).toEqual([]);
  });

  test("tokens of a failed turn say so", async () => {
    const found = await metrics([base("A", "claude", { ...HARNESS.claude, state: "failed", result_status: null })]);
    const tokens = found.filter((m) => m.name.startsWith("gen_ai.client.inference.usage."));
    expect(tokens.length).toBeGreaterThan(0);
    for (const metric of tokens) expect(metric.attributes).toContain("error.type");
  });
});

test("a failed execution logs the exception of the contract's example", async () => {
  const queue = new LogQueue();
  const log = createLogger(() => {}, queue);
  log.warn("execution.failed", {
    card_id: "acme/calc#1",
    repo: "acme/calc",
    issue_number: 1,
    generation: 1,
    execution_id: "e-claude",
    reason: "the sandbox could not be created",
    error_type: "failed",
    agent: "developer",
    provider: "anthropic",
    model: "claude-opus-5-5",
  });
  const record = queue.take()[0]?.record;
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [record] }] }] };
  const [exception] = shapes({ signal: "logs", body });
  expect(difference(exception as Shape, shapes(fixture("exception"))[0] as Shape)).toEqual({ missing: [], extra: [] });
  expect(exception?.severity).toBe(13);
});
