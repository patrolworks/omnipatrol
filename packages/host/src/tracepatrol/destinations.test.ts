import { describe, expect, test } from "bun:test";
import { openObservability, tracepatrolClients } from "../observe.ts";
import { destinations } from "./destinations.ts";
import { openMemory, openTelemetry } from "./open.ts";
import type { ExecutionView, MemoryRecord, TelemetrySource } from "./types.ts";

const ENV = { MAIN: "main-token", OTHER: "other-token" };
const { telemetry, memory } = tracepatrolClients({
  endpoint: "http://main:4318",
  query_url: "http://main:3202/mcp",
  secret_env: "MAIN",
  max_tokens: 1500,
  repositories: {
    "Acme/Other": { endpoint: "http://other:4318", query_url: "http://other:3202/mcp", secret_env: "OTHER" },
  },
});

const execution = (repo: string): ExecutionView => ({
  execution_id: `e-${repo}`,
  card_id: `${repo}#1`,
  repo,
  issue_number: 1,
  generation: 1,
  stage: "spec",
  attempt: 1,
  slot: "A",
  infra_retry: 0,
  state: "accepted",
  result_status: "succeeded",
  harness: "claude",
  model: "m",
  effort: null,
  profile_hash: "p".repeat(64),
  config_hash: "c",
  inputs: [],
  created_at: 1_000,
  input_tokens: 1,
  output_tokens: 1,
});

function source(repos: string[]) {
  const spans = new Set<string>();
  const metrics = new Set<string>();
  const rows = repos.map(execution);
  const port: TelemetrySource = {
    meta: async () => ({ instance: "test", epoch: "e" }),
    unexportedExecutions: async () => rows.filter((row) => !spans.has(row.execution_id)),
    unexportedSelections: async () => [],
    unscoredSelections: async () => [],
    unmeasuredExecutions: async () => rows.filter((row) => !metrics.has(row.execution_id)),
    unmeasuredSelections: async () => [],
    turnEvents: async () => [],
    scores: async () => [],
    round: async () => [],
    phaseExecutions: async () => [],
    phaseSelections: async () => [],
    markExported: async (ids) => {
      for (const id of ids) spans.add(id);
    },
    markScoresExported: async () => {},
    markMetricsExported: async (ids) => {
      for (const id of ids) metrics.add(id);
    },
  };
  return { port, spans, metrics };
}

type Call = { url: string; token: string; body: string };
function recorder(reply: (url: string) => Response = () => new Response("{}")) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    calls.push({ url: String(url), token, body: String(init?.body ?? "") });
    return reply(String(url));
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("destinations", async () => {
  const to = destinations(telemetry, ENV, "telemetry");

  test("a repository with its own entry goes there; the others go to the default", async () => {
    expect(to("acme/other")).toEqual({ endpoint: "http://other:4318", token: "other-token" });
    expect(to("acme/calc")).toEqual({ endpoint: "http://main:4318", token: "main-token" });
    expect(to.all.map((item) => item.endpoint)).toEqual(["http://main:4318", "http://other:4318"]);
  });

  test("an entry whose token variable is empty stops the start", async () => {
    expect(() => destinations(telemetry, { MAIN: "x" }, "telemetry")).toThrow(
      "telemetry of Acme/Other needs OTHER, which is not set",
    );
  });

  test("a repository sent elsewhere by telemetry must be read from there too", async () => {
    expect(() =>
      openObservability(
        {
          tracepatrol: {
            endpoint: "http://main:4318",
            query_url: "http://main:3202/mcp",
            secret_env: "MAIN",
            max_tokens: 1500,
            repositories: { "Acme/Other": { endpoint: "http://other:4318", secret_env: "OTHER" } },
          },
        } as never,
        ENV,
        () => {},
      ),
    ).toThrow("acme/other");
  });
});

describe("two destinations", async () => {
  test("each gets its own repository, with its own token", async () => {
    const seen = recorder();
    await openTelemetry(telemetry, ENV, { fetchImpl: seen.fetchImpl }).flush(source(["acme/calc", "acme/other"]).port);
    for (const call of seen.calls) {
      const mine = call.url.startsWith("http://other");
      expect(call.token).toBe(mine ? "other-token" : "main-token");
      expect(call.body.includes("patrol-acme_other")).toBe(mine);
    }
    expect(new Set(seen.calls.map((call) => new URL(call.url).host))).toEqual(new Set(["main:4318", "other:4318"]));
  });

  test("one that is down neither holds back nor marks what belongs to the other", async () => {
    const seen = recorder((url) => {
      if (url.startsWith("http://other")) throw new Error("refused");
      return new Response("{}");
    });
    const rows = source(["acme/other", "acme/calc"]);
    await openTelemetry(telemetry, ENV, { fetchImpl: seen.fetchImpl }).flush(rows.port);
    expect([...rows.spans]).toEqual(["e-acme/calc"]);
    expect([...rows.metrics]).toEqual(["e-acme/calc"]);
    // Found down once, it is not tried again in the same flush.
    expect(seen.calls.filter((call) => call.url.startsWith("http://other"))).toHaveLength(1);
  });

  test("the check asks every destination", async () => {
    const seen = recorder((url) => new Response("{}", { status: url.startsWith("http://other") ? 401 : 200 }));
    const problem = await openTelemetry(telemetry, ENV, { fetchImpl: seen.fetchImpl }).check();
    expect(problem).toBe("http://other:4318: HTTP 401");
  });

  test("lessons are written and recalled where the repository lives", async () => {
    const seen = recorder(() => new Response(JSON.stringify({ result: { structuredContent: { memories: [] } } })));
    const opened = openMemory(memory, ENV, { fetchImpl: seen.fetchImpl, telemetry });
    const record: MemoryRecord = {
      id: "l-1",
      content: "lesson",
      context: "patrol",
      occurred_at: "2026-11-28T00:00:00Z",
      tags: [],
      metadata: {},
    };
    await opened.retain("acme/other", [record]);
    await opened.recall("acme/other", "q", "spec");
    expect(seen.calls.map((call) => [call.url, call.token])).toEqual([
      ["http://other:4318/v1/traces", "other-token"],
      ["http://other:3202/mcp", "other-token"],
    ]);
  });
});
