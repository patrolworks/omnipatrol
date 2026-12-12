import { expect, test } from "bun:test";
import { MemoryClient, type MemoryConfig, MemoryUnavailable } from "./mcp.ts";
import { openMemory } from "./open.ts";

const SECRET = "hs-sk-secret-value-123";

const cfg: MemoryConfig = {
  enabled: true,
  url: "http://otel.test/mcp",
  secret_env: "PATROL_TRACEPATROL_TOKEN",
  max_tokens: 1500,
};

const RECORD = {
  id: "d1",
  content: "x",
  context: "review",
  occurred_at: "2026-11-20T10:00:00.000Z",
  tags: ["kind:finding", "phase:build"],
  metadata: { card_id: "o/r#1" },
};

test("recall asks one scope and one phase tag, and reads proofCount", async () => {
  const memories = {
    structuredContent: {
      memories: [
        {
          documentId: "d1",
          text: "Reviewers flag missing zero-division tests",
          kind: "finding",
          occurredAt: "2026-11-20T10:00:00Z",
          tags: ["kind:finding", "phase:build"],
          sessionId: null,
          proofCount: 3,
          score: 0.8,
        },
        { documentId: "d2", text: "A note", kind: null, occurredAt: "2026-11-19T10:00:00Z", tags: [], proofCount: 1 },
      ],
    },
  };
  const { calls, fetchImpl } = recorder(() => mcp(memories));
  const items = await new MemoryClient({ config: cfg, token: SECRET, fetchImpl }).recall(
    "o/r",
    "Build: add divide",
    "build",
  );
  expect(calls.length).toBe(1);
  const params = calls[0]?.body.params;
  expect(params?.name).toBe("recall_memories");
  expect(params?.arguments).toEqual({
    scope: "patrol-o_r",
    query: "Build: add divide",
    tags: ["phase:build"],
    maxTokens: 1500,
  });
  expect(calls[0]?.authorization).toBe(`Bearer ${SECRET}`);
  expect(calls[0]?.accept).toBe("application/json, text/event-stream");
  expect(items).toEqual([
    {
      documentId: "d1",
      kind: "finding",
      when: "2026-11-20T10:00:00Z",
      text: "Reviewers flag missing zero-division tests",
      proofCount: 3,
    },
    { documentId: "d2", kind: null, when: "2026-11-19T10:00:00Z", text: "A note", proofCount: 1 },
  ]);
});

test("without a phase, recall asks every phase tag once and merges without repeats", async () => {
  const hit = (documentId: string, text: string) => ({
    documentId,
    text,
    kind: null,
    occurredAt: "2026-11-19T10:00:00Z",
    tags: [],
    proofCount: 1,
  });
  const byTag: Record<string, unknown[]> = {
    "phase:spec": [hit("s1", "spec lesson"), hit("shared", "seen in two phases")],
    "phase:plan": [hit("shared", "seen in two phases")],
    "phase:build": [hit("b1", "build lesson")],
  };
  const { calls, fetchImpl } = recorder(() => {
    const sent = calls[calls.length - 1]?.body.params?.arguments as { tags: string[] } | undefined;
    return mcp({ structuredContent: { memories: byTag[sent?.tags[0] ?? ""] } });
  });
  const items = await new MemoryClient({ config: cfg, token: SECRET, fetchImpl }).recall("o/r", "q", null);
  const asked = calls.map((call) => (call.body.params?.arguments as { tags: string[] } | undefined)?.tags);
  expect(asked).toEqual([["phase:spec"], ["phase:plan"], ["phase:build"]]);
  expect(items.map((item) => item.documentId)).toEqual(["s1", "shared", "b1"]);
});

test("a transport failure throws MemoryUnavailable and hides the secret", async () => {
  const fetchImpl = asFetch(async () => {
    throw new Error(`refused with ${SECRET}`);
  });
  const client = new MemoryClient({ config: cfg, token: SECRET, fetchImpl });
  const failure = await client.recall("o/r", "q", "spec").catch((exc: unknown) => exc);
  expect(failure).toBeInstanceOf(MemoryUnavailable);
  expect(String((failure as Error).message)).not.toContain(SECRET);
  expect(await client.check()).not.toContain(SECRET);
});

test("an empty recall is empty", async () => {
  const client = new MemoryClient({
    config: cfg,
    token: SECRET,
    fetchImpl: recorder(() => mcp({ structuredContent: { memories: [] } })).fetchImpl,
  });
  expect(await client.recall("o/r", "q", "spec")).toEqual([]);
});

test("retain posts one upsert_memory span per record and does not call MCP", async () => {
  const seen = recorder(() => new Response("{}", { status: 200 }));
  const logs: string[] = [];
  await new MemoryClient({
    config: cfg,
    token: SECRET,
    telemetryEndpoint: "http://otel.test",
    fetchImpl: seen.fetchImpl,
    log: (message) => logs.push(message),
  }).retain("o/r", [
    { ...RECORD, content: `x with Bearer ${SECRET}` },
    { ...RECORD, id: "d2", content: "   " },
  ]);
  expect(seen.calls).toHaveLength(1);
  const call = seen.calls[0];
  expect(call?.url).toBe("http://otel.test/v1/traces");
  expect(call?.authorization).toBe(`Bearer ${SECRET}`);
  expect(JSON.stringify(call?.body)).not.toContain(SECRET);
  const spans = call?.body.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? [];
  expect(spans).toHaveLength(1);
  const span = spans[0];
  expect(span?.name).toBe("upsert_memory");
  expect(span?.kind).toBe(3);
  expect(span?.endTimeUnixNano).toBe(`${BigInt(Date.parse(RECORD.occurred_at)) * 1_000_000n}`);
  expect(attr(span, "gen_ai.operation.name")).toBe("upsert_memory");
  expect(attr(span, "gen_ai.memory.store.id")).toBe("patrol-o_r");
  expect(attr(span, "gen_ai.conversation.id")).toBe("local-0/o/r#1");
  const records = JSON.parse(attr(span, "gen_ai.memory.records")) as {
    id: string;
    content: string;
    metadata: { tags: string[]; context: string; occurredAt: string; card_id: string };
  }[];
  expect(records).toHaveLength(1);
  expect(records[0]?.id).toBe("d1");
  expect(records[0]?.content).toContain("[redacted]");
  expect(records[0]?.metadata).toEqual({
    card_id: "o/r#1",
    tags: ["kind:finding", "phase:build"],
    context: "review",
    occurredAt: RECORD.occurred_at,
  });
  const namespace = call?.body.resourceSpans?.[0]?.resource.attributes.find((item) => item.key === "service.namespace");
  expect(namespace?.value.stringValue).toBe("patrol-o_r");
  expect(logs.join(" ")).toContain("skipped");
});

test("the same record always gets the same trace and span ids", async () => {
  const seen = recorder(() => new Response("{}", { status: 200 }));
  const client = new MemoryClient({ config: cfg, token: SECRET, fetchImpl: seen.fetchImpl });
  await client.retain("o/r", [RECORD]);
  await client.retain("o/r", [RECORD]);
  const ids = seen.calls.map((call) => {
    const span = call.body.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0];
    return `${span?.traceId}/${span?.spanId}`;
  });
  expect(ids[0]).toBe(ids[1]);
  expect(ids[0]).toMatch(/^[0-9a-f]{32}\/[0-9a-f]{16}$/);
});

test("HTTP 503 is retried and a rejected span is not", async () => {
  const down = new MemoryClient({
    config: cfg,
    token: SECRET,
    fetchImpl: recorder(() => new Response(JSON.stringify({ error: { code: "UNAVAILABLE" } }), { status: 503 }))
      .fetchImpl,
  });
  await expect(down.retain("o/r", [RECORD])).rejects.toBeInstanceOf(MemoryUnavailable);
  const logs: string[] = [];
  const rejected = new MemoryClient({
    config: cfg,
    token: SECRET,
    fetchImpl: recorder(
      () =>
        new Response(JSON.stringify({ partialSuccess: { rejectedSpans: 1, errorMessage: "bad records" } }), {
          status: 200,
        }),
    ).fetchImpl,
    log: (message) => logs.push(message),
  });
  await expect(rejected.retain("o/r", [RECORD])).resolves.toBeUndefined();
  expect(logs.join(" ")).toContain("dropped");
  const invalid = new MemoryClient({
    config: cfg,
    token: SECRET,
    fetchImpl: recorder(() => new Response("no", { status: 400 })).fetchImpl,
  });
  await expect(invalid.retain("o/r", [RECORD])).resolves.toBeUndefined();
});

test("a refused tool call says why in the bridge's log", async () => {
  // The query service answers a tool error as text, `CODE: message`, with no structured content.
  const logs: string[] = [];
  const client = new MemoryClient({
    config: cfg,
    token: SECRET,
    fetchImpl: recorder(() =>
      mcp({ isError: true, content: [{ type: "text", text: "FORBIDDEN: no read access to patrol-o_r" }] }),
    ).fetchImpl,
    log: (message) => logs.push(message),
  });
  await expect(client.recall("o/r", "q", "spec")).rejects.toBeInstanceOf(MemoryUnavailable);
  expect(logs).toContain("memory: FORBIDDEN: no read access to patrol-o_r");
});

test("an unavailable query service is asked again later, and recall sends only what the contract takes", async () => {
  const down = recorder(() => new Response("{}", { status: 503 }));
  const client = new MemoryClient({ config: cfg, token: SECRET, fetchImpl: down.fetchImpl });
  await expect(client.listSessions({ scope: "patrol-o_r" })).rejects.toBeInstanceOf(MemoryUnavailable);
  const seen = recorder(() => mcp({ content: [{ type: "text", text: '{"memories":[],"source":"documents"}' }] }));
  expect(
    await new MemoryClient({ config: cfg, token: SECRET, fetchImpl: seen.fetchImpl }).recall("o/r", "q", "spec"),
  ).toEqual([]);
  const accepted = ["scope", "query", "tags", "maxTokens"];
  for (const call of seen.calls)
    for (const key of Object.keys(call.body.params.arguments)) expect(accepted).toContain(key);
});

test("session reads use the MCP tool names", async () => {
  const seen = recorder(() => mcp({ structuredContent: { sessions: [] } }));
  const client = new MemoryClient({ config: cfg, token: SECRET, fetchImpl: seen.fetchImpl });
  await client.listSessions({ scope: "patrol-o_r", limit: 20 });
  await client.getSession({ scope: "patrol-o_r", sessionId: "o/r#1" });
  expect(seen.calls.map((call) => call.body.params.name)).toEqual(["list_sessions", "get_session"]);
});

test("disabled memory does not open a connection", async () => {
  let calls = 0;
  const fetchImpl = asFetch(async () => {
    calls += 1;
    throw new Error("called");
  });
  const port = openMemory({ ...cfg, enabled: false }, {}, { fetchImpl });
  expect(port.enabled).toBe(false);
  expect(await port.recall("o/r", "q", "spec")).toEqual([]);
  await port.retain("o/r", [RECORD]);
  expect(calls).toBe(0);
  expect(() => openMemory(cfg, {})).toThrow("PATROL_TRACEPATROL_TOKEN");
});

type Attribute = { key: string; value: { stringValue?: string } };
type Span = {
  traceId?: string;
  spanId?: string;
  name?: string;
  kind?: number;
  endTimeUnixNano?: string;
  attributes: Attribute[];
};
type Call = {
  url: string;
  authorization: string;
  accept: string;
  body: {
    params: {
      name: string;
      arguments: {
        scope?: string;
        query?: string;
        tags?: string[];
        maxTokens?: number;
      };
    };
    resourceSpans?: {
      resource: { attributes: Attribute[] };
      scopeSpans: { spans: Span[] }[];
    }[];
  };
};

function attr(span: Span | undefined, key: string): string {
  return span?.attributes.find((item) => item.key === key)?.value.stringValue ?? "";
}

function asFetch(fn: (input: string | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
  return fn as unknown as typeof fetch;
}

function mcp(result: unknown, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status });
}

function recorder(handler: () => Response) {
  const calls: Call[] = [];
  const fetchImpl = asFetch(async (input, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(input),
      authorization: headers.get("authorization") ?? "",
      accept: headers.get("accept") ?? "",
      body: JSON.parse(String(init?.body ?? "{}")) as Call["body"],
    });
    return handler();
  });
  return { calls, fetchImpl };
}
