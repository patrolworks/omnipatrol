import { expect, test } from "bun:test";
import { type Phase, phaseOf, type Stage, sha256Hex } from "@omnipatrol/kernel";
import { single } from "./destinations.ts";
import { Exporter } from "./exporter.ts";
import { openTelemetry } from "./open.ts";
import { bankId } from "./scope.ts";
import { sessionId } from "./session.ts";
import { executionSpan, isExportable, spanId, toolSpans, traceId } from "./traces.ts";
import type { ExecutionView, ScoreView, SelectionView, TelemetrySource, TurnEventView } from "./types.ts";

const W = "o/r#7";
const SECRET = "sk-lf-secret-value";
const META = { instance: "test", epoch: "e" };
const sessionOf = (card: string) => sessionId(META, card);

test("bankId slug matches the gateway and a long name does not", async () => {
  expect(bankId("Shiborgi/omnipatrol.sandbox_X")).toBe("patrol-shiborgi_omnipatrol_dsandbox__x");
  expect(bankId(`${"a".repeat(70)}/repo`)).toBeNull();
});

test("a running turn and a build candidate without CI stay local", async () => {
  expect(isExportable(execution({ state: "running" }))).toBe(false);
  expect(isExportable(execution({ state: "accepted", candidate_sha: "c".repeat(40), checks_state: null }))).toBe(false);
  expect(isExportable(execution({ state: "accepted", candidate_sha: "c".repeat(40), checks_state: "success" }))).toBe(
    true,
  );
  expect(isExportable(execution({ state: "failed" }))).toBe(true);
});

test("finished execution and selection are sent once", async () => {
  const source = new Mem();
  source.executions.push(execution({ execution_id: "e-b", slot: "B" }), execution({ execution_id: "e-c", slot: "C" }));
  source.events.set("e-b", [
    { seq: 1, kind: "message", payload: { text: `token ${SECRET}` }, received_at: 1_011 },
    { seq: 2, kind: "tool", payload: { cmd: "ls" }, received_at: 1_012 },
  ]);
  source.selections.push(selection());
  const { calls, fetchImpl } = recorder(() => ({ status: 200 }));
  const sent = await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl }).flush(source);
  expect(sent).toBe(6);
  expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/v1/traces", "/v1/metrics"]);
  expect(calls[0]?.url).toBe("http://otel.test/v1/traces");
  expect(calls[0]?.authorization).toBe(`Bearer ${SECRET}`);
  const body = calls[0]?.body as TraceBody;
  expect(resourceOf(body)["service.namespace"]).toBe("patrol-o_r");
  expect(resourceOf(body)["service.name"]).toBe("patrol");
  const spans = body.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
  const agentOf = (slot: string) => agents(spans).find((span) => attrs(span)["patrol.slot"] === slot);
  expect(agentOf("B")?.events).toEqual([]);
  const c = attrs(agentOf("C"));
  expect(c["gen_ai.conversation.id"]).toBe(sessionOf(W));
  expect(c["gen_ai.operation.name"]).toBe("invoke_agent");
  expect(c["patrol.reason"]).toBe("the sandbox is failed");
  expect(c["error.type"]).toBe("failed");
  const root = spans.find((span) => span.name === "invoke_workflow patrol-spec");
  expect(attrs(root)["patrol.selection.winner_slot"]).toBe("none");
  const event = attrs(root?.events?.[0] as Span);
  // Totals, eligibility and reasons are the evaluations; the event does not repeat them.
  expect(event["patrol.selection.reasons"]).toBeUndefined();
  expect(String(event["patrol.selection.feedback"])).toContain("invents a feature");
  expect(root?.traceId).toBe(agentOf("B")?.traceId);
  expect(JSON.stringify(body)).not.toContain(SECRET);
  expect(await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl }).flush(source)).toBe(0);
  expect(calls.length).toBe(2);
});

test("503 and a network failure stay for the next flush", async () => {
  const source = new Mem();
  source.executions.push(execution());
  source.selections.push(selection());
  expect(
    await new Exporter({
      destinations: single("http://otel.test", SECRET),
      fetchImpl: recorder(() => ({ status: 503 })).fetchImpl,
    }).flush(source),
  ).toBe(0);
  const down = asFetch(async () => {
    throw new Error("refused");
  });
  expect(await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: down }).flush(source)).toBe(
    0,
  );
  expect(
    await new Exporter({
      destinations: single("http://otel.test", SECRET),
      fetchImpl: recorder(() => ({ status: 200 })).fetchImpl,
    }).flush(source),
  ).toBe(4);
});

test("partialSuccess and 401 are not sent again", async () => {
  for (const response of [
    { status: 200, json: { partialSuccess: { rejectedSpans: 1, errorMessage: "bad" } } },
    { status: 401, json: {} },
  ]) {
    const source = new Mem();
    source.executions.push(execution());
    const seen = recorder(() => response);
    await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: seen.fetchImpl }).flush(source);
    const again = recorder(() => {
      throw new Error("resent");
    });
    expect(
      await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: again.fetchImpl }).flush(
        source,
      ),
    ).toBe(0);
    expect(again.calls).toHaveLength(0);
    expect(seen.calls.length).toBeGreaterThan(0);
  }
});

test("metrics are sent once, apart from the spans, and a rejection is not resent", async () => {
  const source = new Mem();
  source.executions.push(execution({ state: "accepted", input_tokens: 5 }));
  const failing = recorder((url) => ({ status: url.endsWith("/metrics") ? 503 : 200 }));
  await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: failing.fetchImpl }).flush(source);
  const logs: string[] = [];
  const partial = recorder(() => ({
    status: 200,
    json: { partialSuccess: { rejectedDataPoints: 1, errorMessage: "bad point" } },
  }));
  const exporter = new Exporter({
    destinations: single("http://otel.test", SECRET),
    fetchImpl: partial.fetchImpl,
    log: (message) => logs.push(message),
  });
  expect(await exporter.flush(source)).toBe(1);
  expect(partial.calls.map((call) => new URL(call.url).pathname)).toEqual(["/v1/metrics"]);
  expect(logs.join(" ")).toContain("bad point");
  expect(await exporter.flush(source)).toBe(0);
});

test("check is an empty trace and metric export", async () => {
  const paths: string[] = [];
  const ok = recorder((url, body) => {
    paths.push(new URL(url).pathname);
    expect(body).toEqual({});
    return { status: 200 };
  });
  expect(
    await new Exporter({ destinations: single("http://otel.test/", SECRET), fetchImpl: ok.fetchImpl }).check(),
  ).toBeNull();
  expect(paths).toEqual(["/v1/traces", "/v1/metrics"]);
  expect(
    await new Exporter({
      destinations: single("http://otel.test", SECRET),
      fetchImpl: recorder((url) => ({ status: url.endsWith("/metrics") ? 404 : 200 })).fetchImpl,
    }).check(),
  ).toBe("/v1/metrics: HTTP 404");
  expect(
    await new Exporter({
      destinations: single("http://otel.test", SECRET),
      fetchImpl: recorder(() => ({ status: 401 })).fetchImpl,
    }).check(),
  ).toBe("HTTP 401");
});

test("each turn carries its own usage and each candidate gets double scores", async () => {
  const source = roundWithReviews();
  const seen = recorder(() => ({ status: 200 }));
  const exporter = new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: seen.fetchImpl });
  await exporter.flush(source);
  const traces = seen.calls.find((call) => call.url.endsWith("/traces"));
  const spans = traceSpans(traces?.body);
  expect(spans.filter((span) => attrs(span)["gen_ai.operation.name"] === "chat")).toEqual([]);
  const turns = agents(spans);
  expect(turns).toHaveLength(4);
  const claude = turns.find((span) => attrs(span)["gen_ai.request.model"] === "opus");
  expect(attrs(claude)["gen_ai.response.model"]).toBe("opus");
  expect(attrs(claude)["gen_ai.usage.input_tokens"]).toBe("9000");
  expect(attrs(claude)["gen_ai.usage.output_tokens"]).toBe("10");
  expect(attrs(claude)["tracepatrol.usage.cost"]).toBe(0.5);
  const kimi = turns.find((span) => attrs(span)["gen_ai.request.model"] === "kimi");
  expect(attrs(kimi)["tracepatrol.usage.cost"]).toBeUndefined();

  const notes = seen.calls.find((call) => call.url.endsWith("/logs"));
  const records = logRecords(notes?.body);
  expect(records).toHaveLength(10);
  expect(records.every((record) => record.eventName === "gen_ai.evaluation.result")).toBe(true);
  const fields = records.map((record) => ({
    ...attrs(record),
    spanId: record.spanId,
    traceId: record.traceId,
  })) as (Record<string, unknown> & { spanId: string; traceId: string })[];
  const byName = new Map(fields.map((item) => [`${item["gen_ai.evaluation.name"]}:${item.spanId}`, item]));
  const a = fields.find(
    (item) => item["gen_ai.evaluation.name"] === "spec.total" && item["gen_ai.evaluation.score.value"] === 100,
  );
  const b = fields.find(
    (item) => item["gen_ai.evaluation.name"] === "spec.total" && item["gen_ai.evaluation.score.value"] === 87.5,
  );
  expect(byName.get(`spec.fidelity:${a?.spanId}`)?.["gen_ai.evaluation.score.value"]).toBe(4);
  expect(byName.get(`spec.winner:${a?.spanId}`)?.["gen_ai.evaluation.score.value"]).toBe(1);
  expect(byName.get(`spec.winner:${b?.spanId}`)?.["gen_ai.evaluation.score.value"]).toBe(0);
  expect(byName.get(`spec.fidelity:${b?.spanId}`)?.["gen_ai.evaluation.explanation"]).toBe("ok");
  expect(fields.every((item) => item.traceId && item.spanId)).toBe(true);
  seen.calls.length = 0;
  expect(await exporter.flush(source)).toBe(0);
  expect(seen.calls).toHaveLength(0);
});

test("a failed note is retried without resending spans", async () => {
  const source = roundWithReviews();
  const first = recorder((url) => ({ status: url.endsWith("/logs") ? 500 : 200 }));
  await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: first.fetchImpl }).flush(source);
  const second = recorder(() => ({ status: 200 }));
  await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: second.fetchImpl }).flush(source);
  expect(second.calls.some((call) => call.url.endsWith("/traces"))).toBe(false);
  expect(second.calls.filter((call) => call.url.endsWith("/logs"))).toHaveLength(1);
});

test("two repositories are two requests", async () => {
  const source = new Mem();
  source.executions.push(execution({ execution_id: "e-1", card_id: "o/r#7" }));
  source.executions.push(execution({ execution_id: "e-2", card_id: "acme/app#3", slot: "A" }));
  const seen = recorder(() => ({ status: 200 }));
  await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: seen.fetchImpl }).flush(source);
  const namespaces = seen.calls
    .filter((call) => call.url.endsWith("/traces"))
    .map((call) => resourceOf(call.body as TraceBody)["service.namespace"]);
  expect(namespaces.sort()).toEqual(["patrol-acme_app", "patrol-o_r"]);
});

test("an illegal scope is logged and not retried", async () => {
  const source = new Mem();
  const logs: string[] = [];
  source.executions.push(execution({ card_id: `${"a".repeat(70)}/repo#1` }));
  const seen = recorder(() => ({ status: 200 }));
  await new Exporter({
    destinations: single("http://otel.test", SECRET),
    fetchImpl: seen.fetchImpl,
    log: (message) => logs.push(message),
  }).flush(source);
  expect(seen.calls).toHaveLength(0);
  expect(logs.join(" ")).toContain("scope");
  expect(
    await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: seen.fetchImpl }).flush(source),
  ).toBe(0);
});

test("a turn span says whether it had memory", async () => {
  const plain = attrs(
    asSpan(executionSpan(execution({ slot: "A", inputs: [{ kind: "issue", id: "a", sha256: "a".repeat(64) }] }), [])),
  );
  const withMemory = attrs(
    asSpan(
      executionSpan(
        execution({
          slot: "B",
          inputs: [
            { kind: "issue", id: "a", sha256: "a".repeat(64) },
            { kind: "memory", id: "m", sha256: "b".repeat(64) },
          ],
        }),
        [],
      ),
    ),
  );
  expect(plain["patrol.memory"]).toBe("off");
  expect(plain["patrol.memory.sha256"]).toBeUndefined();
  expect(withMemory["patrol.memory"]).toBe("on");
  expect(withMemory["patrol.memory.sha256"]).toBe("b".repeat(64));
});

test("a turn span carries exactly the standard and patrol attributes", async () => {
  const full = execution({
    state: "accepted",
    result_status: "succeeded",
    reason: "done",
    model: "requested",
    model_effective: "effective",
    config_hash: "c",
    rubric_sha256: "r".repeat(64),
    sandbox: "sb",
    inputs: [{ kind: "memory", id: "m", sha256: "b".repeat(64) }],
    input_tokens: 5,
    output_tokens: 6,
    cost_usd: 0.1,
    run_seconds: 10,
    events_sha256: "e".repeat(64),
    candidate_sha: "c".repeat(40),
    tree_hash: "t".repeat(40),
    checks_state: "success",
    trace_artifact_id: "art-1",
  });
  expect(Object.keys(attrs(asSpan(executionSpan(full, [])))).sort()).toEqual(
    [
      "gen_ai.agent.name",
      "gen_ai.conversation.id",
      "gen_ai.operation.name",
      "gen_ai.provider.name",
      "gen_ai.request.model",
      "gen_ai.response.model",
      "gen_ai.usage.input_tokens",
      "gen_ai.usage.output_tokens",
      "tracepatrol.usage.cost",
      "patrol.issue",
      "patrol.instance",
      "patrol.card",
      "patrol.provider.raw",
      "patrol.attempt",
      "patrol.candidate.sha",
      "patrol.ci.state",
      "patrol.config_hash",
      "patrol.effort",
      "patrol.events.sha256",
      "patrol.execution_id",
      "patrol.generation",
      "patrol.harness",
      "patrol.infra_retry",
      "patrol.memory",
      "patrol.memory.sha256",
      "patrol.profile.sha256",
      "patrol.queue_seconds",
      "patrol.reason",
      "patrol.result_status",
      "patrol.rubric.sha256",
      "patrol.sandbox",
      "patrol.slot",
      "patrol.stage",
      "patrol.state",
      "patrol.trace.artifact_id",
      "patrol.tree_hash",
      "patrol.version",
    ].sort(),
  );
  const keys = (executionSpan(full, []) as unknown as Span).attributes.map((item) => item.key);
  expect(new Set(keys).size).toBe(keys.length);
});

test("disabled telemetry does not open a connection", async () => {
  let calls = 0;
  const fetchImpl = asFetch(async () => {
    calls += 1;
    throw new Error("called");
  });
  const port = openTelemetry(
    { enabled: false, endpoint: "http://127.0.0.1:4318", secret_env: "PATROL_TRACEPATROL_TOKEN" },
    {},
    { fetchImpl },
  );
  expect(port.enabled).toBe(false);
  expect(await port.flush(new Mem())).toBe(0);
  expect(await port.check()).toBeNull();
  expect(calls).toBe(0);
  expect(() =>
    openTelemetry({ enabled: true, endpoint: "http://127.0.0.1:4318", secret_env: "PATROL_TRACEPATROL_TOKEN" }, {}),
  ).toThrow("PATROL_TRACEPATROL_TOKEN");
});

test("a build round is one workflow with an agent per execution", async () => {
  const source = buildRound();
  const seen = recorder(() => ({ status: 200 }));
  await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: seen.fetchImpl }).flush(source);
  const spans = traceSpans(seen.calls.find((call) => call.url.endsWith("/traces"))?.body);
  const rootId = sha16(`wf:${W}:g1:Build`);
  const tree = spans.map((span) => [span.name, span.kind, span.spanId, span.parentSpanId ?? null]).sort();
  const ids = ["e-a", "e-b", "e-ra", "e-rb"];
  const role = (id: string) => (id.startsWith("e-r") ? "code-reviewer" : "developer");
  expect(tree).toEqual(
    [
      ["invoke_workflow patrol-build", 1, rootId, null],
      ...ids.map((id) => [`invoke_agent ${role(id)}`, 3, spanId(id), rootId]),
    ].sort(),
  );
  expect(spans.every((span) => attrs(span)["gen_ai.conversation.id"] === sessionOf(W))).toBe(true);

  const root = spans.find((span) => span.spanId === rootId);
  expect(attrs(root)["gen_ai.operation.name"]).toBe("invoke_workflow");
  expect(attrs(root)["gen_ai.agent.name"]).toBe("patrol-build");
  expect(attrs(root)["patrol.selection.id"]).toBe("s-b");
  expect(attrs(root)["patrol.selection.winner_slot"]).toBe("B");
  expect(attrs(root)["patrol.selection.tie_rule"]).toBe("fewer_tokens");
  expect(root?.startTimeUnixNano).toBe("1010000000000");
  expect(root?.endTimeUnixNano).toBe("1100000000000");
  expect(root?.events?.map((event) => (event as { name: string }).name)).toEqual(["patrol.selection"]);
  expect(attrs(root?.events?.[0] as Span)["patrol.selection.totals"]).toBeUndefined();

  const notes = logRecords(seen.calls.find((call) => call.url.endsWith("/logs"))?.body);
  const totals = notes.filter((record) => attrs(record)["gen_ai.evaluation.name"] === "build.total");
  expect(totals.map((record) => [record.spanId, attrs(record)["gen_ai.evaluation.score.value"]])).toEqual([
    [spanId("e-a"), 80],
    [spanId("e-b"), 90],
  ]);
});

test("the agent says its role, provider and models", async () => {
  const row = execution({
    profile: "agents/developer",
    harness: "claude",
    model: "claude-opus-5-5",
    model_effective: "claude-opus-5-5-20261001",
  });
  const agent = asSpan(executionSpan(row, []));
  expect(agent.name).toBe("invoke_agent developer");
  expect(attrs(agent)["gen_ai.agent.name"]).toBe("developer");
  expect(attrs(agent)["gen_ai.provider.name"]).toBe("anthropic");
  expect(attrs(agent)["patrol.provider.raw"]).toBeUndefined();
  expect(attrs(agent)["gen_ai.request.model"]).toBe("claude-opus-5-5");
  expect(attrs(agent)["gen_ai.response.model"]).toBe("claude-opus-5-5-20261001");
});

test("an execution recorded before profiles were kept is the patrol agent", async () => {
  const agent = asSpan(executionSpan(execution({ profile: null, harness: "opencode", model: "vendor/x" }), []));
  expect(agent.name).toBe("invoke_agent patrol");
  expect(attrs(agent)["gen_ai.agent.name"]).toBe("patrol");
  expect(attrs(agent)["gen_ai.provider.name"]).toBe("_OTHER");
  expect(attrs(agent)["patrol.provider.raw"]).toBe("vendor");
});

test("each tool call is a child of the agent span, without arguments or output", async () => {
  const source = new Mem();
  source.executions.push(execution({ execution_id: "e-t", harness: "claude" }));
  source.events.set("e-t", [
    toolEvent(1, 1_011, "assistant", { type: "tool_use", id: "t1", name: "Bash", input: { command: "cat secret" } }),
    toolEvent(2, 1_012, "user", { type: "tool_result", tool_use_id: "t1", is_error: true, content: "the output" }),
  ]);
  const seen = recorder(() => ({ status: 200 }));
  await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: seen.fetchImpl }).flush(source);
  const spans = traceSpans(seen.calls[0]?.body);
  const tool = spans.find((span) => span.name === "execute_tool Bash");
  expect(tool?.kind).toBe(1);
  expect(tool?.parentSpanId).toBe(spanId("e-t"));
  expect(tool?.spanId).toBe(sha16("tool:e-t:0"));
  expect(tool?.status).toEqual({ code: 2 });
  expect([tool?.startTimeUnixNano, tool?.endTimeUnixNano]).toEqual(["1011000000000", "1012000000000"]);
  expect(attrs(tool)).toEqual({
    "gen_ai.conversation.id": sessionOf(W),
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.agent.name": "patrol",
    "gen_ai.tool.name": "Bash",
    "gen_ai.tool.call.id": "t1",
    "gen_ai.tool.type": "function",
    "error.type": "tool_error",
    "patrol.issue": W,
    "patrol.execution_id": "e-t",
  });
  expect(JSON.stringify(seen.calls[0]?.body)).not.toMatch(/cat secret|the output/);
});

test("tool spans stop at 500 per execution and say how many were left out", async () => {
  const row = execution({ execution_id: "e-t", harness: "claude" });
  const many = Array.from({ length: 503 }, (_, index) =>
    toolEvent(index, 1_011, "assistant", { type: "tool_use", id: `t${index}`, name: "Read" }),
  );
  expect(toolSpans(row, many)).toHaveLength(500);
  expect(attrs(asSpan(executionSpan(row, many)))["patrol.tools.truncated"]).toBe("3");
  expect(attrs(asSpan(executionSpan(row, many.slice(0, 2))))["patrol.tools.truncated"]).toBeUndefined();
});

test("fractions of a second survive on spans, events and notes", async () => {
  const row = execution({ started_at: 1000.25, finished_at: 1002.75, state: "accepted", result_status: "succeeded" });
  const agent = asSpan(executionSpan(row, []));
  expect(agent.startTimeUnixNano).toBe("1000250000000");
  expect(BigInt(agent.endTimeUnixNano ?? 0) - BigInt(agent.startTimeUnixNano ?? 0)).toBe(2_500_000_000n);
  const source = new Mem();
  source.executions.push(row);
  source.selections.push(selection({ created_at: 1100.125, eligible: { B: true } }));
  const seen = recorder(() => ({ status: 200 }));
  await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: seen.fetchImpl }).flush(source);
  const notes = logRecords(seen.calls.find((call) => call.url.endsWith("/logs"))?.body);
  expect((notes[0] as unknown as { timeUnixNano: string }).timeUnixNano).toBe("1100125000000");
});

test("the agent carries the usage detail only when there is some", async () => {
  const detailed = asSpan(
    executionSpan(
      execution({
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 70,
        cache_write_input_tokens: 5,
        reasoning_output_tokens: 8,
        finish_reasons: ["end_turn"],
      }),
      [],
    ),
  );
  expect(attrs(detailed)["gen_ai.usage.cache_read.input_tokens"]).toBe("70");
  expect(attrs(detailed)["gen_ai.usage.cache_write.input_tokens"]).toBe("5");
  expect(attrs(detailed)["gen_ai.usage.reasoning.output_tokens"]).toBe("8");
  expect(detailed.attributes.find((item) => item.key === "gen_ai.response.finish_reasons")?.value).toEqual({
    arrayValue: { values: [{ stringValue: "end_turn" }] },
  });
  const plain = Object.keys(attrs(asSpan(executionSpan(execution({ finish_reasons: [] }), []))));
  expect(plain.filter((key) => /cache|reasoning|finish/.test(key))).toEqual([]);
});

test("the agent lasts as long as the turn ran, not until the bridge collected it", async () => {
  const row = execution({ started_at: 1_000, finished_at: 1_076, run_seconds: 42 });
  expect((executionSpan(row, []) as unknown as Span).endTimeUnixNano).toBe("1042000000000");
  const unknown = execution({ started_at: 1_000, finished_at: 1_076, run_seconds: null });
  expect((executionSpan(unknown, []) as unknown as Span).endTimeUnixNano).toBe("1076000000000");
  const longer = execution({ started_at: 1_000, finished_at: 1_030, run_seconds: 42 });
  expect((executionSpan(longer, []) as unknown as Span).endTimeUnixNano).toBe("1030000000000");
});

test("a second export of the same round keeps every span id", async () => {
  const first = recorder(() => ({ status: 200 }));
  const second = recorder(() => ({ status: 200 }));
  for (const seen of [first, second]) {
    await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: seen.fetchImpl }).flush(
      buildRound(),
    );
  }
  const ids = (calls: Call[]) => traceSpans(calls[0]?.body).map((span) => span.spanId);
  expect(ids(second.calls)).toEqual(ids(first.calls));
});

test("the workflow waits for the whole phase when there is no selection", async () => {
  const source = new Mem();
  source.executions.push(
    execution({ execution_id: "e-a", slot: "A", finished_at: 1_020 }),
    execution({ execution_id: "e-b", slot: "B", state: "running", finished_at: null }),
  );
  const seen = recorder(() => ({ status: 200 }));
  const exporter = new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: seen.fetchImpl });
  await exporter.flush(source);
  expect(traceSpans(seen.calls[0]?.body).some((span) => span.name?.startsWith("invoke_workflow"))).toBe(false);

  source.executions[1] = execution({ execution_id: "e-b", slot: "B", state: "failed", finished_at: 1_050 });
  seen.calls.length = 0;
  await exporter.flush(source);
  const root = traceSpans(seen.calls[0]?.body).find((span) => span.name === "invoke_workflow patrol-spec");
  expect(root?.endTimeUnixNano).toBe("1050000000000");
  expect(root?.events).toEqual([]);
});

test("a later attempt keeps the earlier selection as an event of the same workflow", async () => {
  const source = new Mem();
  source.executions.push(execution());
  source.selections.push(selection());
  const seen = recorder(() => ({ status: 200 }));
  const exporter = new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: seen.fetchImpl });
  await exporter.flush(source);
  source.executions.push(execution({ execution_id: "e-2", attempt: 2, state: "accepted" }));
  source.selections.push(selection({ selection_id: "s-2", attempt: 2, winner_slot: "B", created_at: 1_200 }));
  seen.calls.length = 0;
  await exporter.flush(source);
  const root = traceSpans(seen.calls[0]?.body).find((span) => span.name === "invoke_workflow patrol-spec");
  expect(root?.spanId).toBe(sha16(`wf:${W}:g1:Spec`));
  expect(attrs(root)["patrol.selection.id"]).toBe("s-2");
  expect(root?.events?.map((event) => attrs(event as Span)["patrol.selection.id"])).toEqual(["s-1", "s-2"]);
});

type Span = {
  name?: string;
  kind?: number;
  startTimeUnixNano?: string;
  endTimeUnixNano?: string;
  spanId?: string;
  parentSpanId?: string;
  traceId?: string;
  events?: unknown[];
  status?: { code: number };
  attributes: { key: string; value: Record<string, unknown> }[];
};
type TraceBody = { resourceSpans: { resource: { attributes: Span["attributes"] }; scopeSpans: { spans: Span[] }[] }[] };
type LogRecord = { eventName: string; spanId: string; traceId: string; attributes: Span["attributes"] };
type LogBody = { resourceLogs: { scopeLogs: { logRecords: LogRecord[] }[] }[] };

function toolEvent(seq: number, received_at: number, type: string, block: Record<string, unknown>): TurnEventView {
  return {
    seq,
    kind: type === "user" ? "tool" : "message",
    received_at,
    payload: { type, message: { content: [block] } },
  };
}

function sha16(seed: string): string {
  return sha256Hex(new TextEncoder().encode(seed)).slice(0, 16);
}

function agents(spans: Span[]): Span[] {
  return spans.filter((span) => attrs(span)["gen_ai.operation.name"] === "invoke_agent");
}

function buildRound(): Mem {
  const source = new Mem();
  const rows: [string, ExecutionView["stage"], string, string][] = [
    ["e-a", "build", "A", "pi"],
    ["e-b", "build", "B", "claude"],
    ["e-ra", "build-review", "A", "codex"],
    ["e-rb", "build-review", "B", "codex"],
  ];
  for (const [id, stage, slot, harness] of rows) {
    source.executions.push(
      execution({
        execution_id: id,
        stage,
        slot,
        harness,
        model: `m-${harness}`,
        profile: stage === "build" ? "agents/developer" : "agents/code-reviewer",
        state: "accepted",
        result_status: stage === "build" ? "succeeded" : "scored",
        reason: "",
      }),
    );
  }
  source.selections.push(
    selection({
      selection_id: "s-b",
      phase: "Build",
      winner_slot: "B",
      winner_execution_id: "e-b",
      totals: { A: 80, B: 90 },
      eligible: { A: true, B: true },
      reasons: { A: "", B: "" },
      tiebreak: "fewer_tokens",
      feedback: {},
    }),
  );
  return source;
}

function traceSpans(body: unknown): Span[] {
  if (!isTraceBody(body)) return [];
  return body.resourceSpans.at(0)?.scopeSpans.at(0)?.spans ?? [];
}

function logRecords(body: unknown): LogRecord[] {
  if (!isLogBody(body)) return [];
  return body.resourceLogs.at(0)?.scopeLogs.at(0)?.logRecords ?? [];
}

function isTraceBody(body: unknown): body is TraceBody {
  return typeof body === "object" && body !== null && "resourceSpans" in body;
}

function isLogBody(body: unknown): body is LogBody {
  return typeof body === "object" && body !== null && "resourceLogs" in body;
}

function asSpan(value: Record<string, unknown>): Span {
  return value as unknown as Span;
}

function asFetch(fn: (input: string | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
  return fn as unknown as typeof fetch;
}

function attrs(span: Span | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const attribute of span?.attributes ?? []) {
    const key = Object.keys(attribute.value)[0];
    if (key) out[attribute.key] = attribute.value[key];
  }
  return out;
}

function resourceOf(body: TraceBody): Record<string, string> {
  return attrs({ attributes: body.resourceSpans[0]?.resource.attributes ?? [] }) as Record<string, string>;
}

/** In these tests a card's key happens to name its issue, which says where it is. */
function placeOf(key: string): { repo: string; issue_number: number } {
  const [repo, issue] = key.split("#");
  return { repo: repo as string, issue_number: Number(issue) };
}

function execution(over: Partial<ExecutionView> = {}): ExecutionView {
  return {
    execution_id: "e-b",
    card_id: W,
    ...placeOf(over.card_id ?? W),
    generation: 1,
    stage: "spec",
    attempt: 1,
    slot: "B",
    infra_retry: 0,
    state: "failed",
    harness: "claude",
    model: "m",
    effort: "high",
    profile_hash: "p".repeat(64),
    config_hash: "c",
    inputs: [{ kind: "issue", id: "a", sha256: "a".repeat(64) }],
    created_at: 1_000,
    started_at: 1_010,
    finished_at: 1_020,
    reason: "the sandbox is failed",
    input_tokens: 0,
    output_tokens: 0,
    ...over,
  };
}

function selection(over: Partial<SelectionView> = {}): SelectionView {
  return {
    selection_id: "s-1",
    card_id: W,
    ...placeOf(over.card_id ?? W),
    generation: 1,
    phase: "Spec",
    attempt: 1,
    winner_slot: null,
    winner_execution_id: null,
    rubric_sha256: "r".repeat(64),
    totals: { B: 62.5 },
    eligible: { B: false },
    reasons: { B: "total below 70" },
    tiebreak: null,
    feedback: { B: ["[major] scope: invents a feature"] },
    created_at: 1_100,
    ...over,
  };
}

class Mem implements TelemetrySource {
  async meta() {
    return META;
  }

  executions: ExecutionView[] = [];
  selections: SelectionView[] = [];
  events = new Map<string, TurnEventView[]>();
  scoreRows = new Map<string, ScoreView[]>();
  private exportedExec = new Set<string>();
  private exportedSel = new Set<string>();
  private scoredSel = new Set<string>();
  private measured = new Set<string>();
  private measuredSel = new Set<string>();

  async unmeasuredSelections(): Promise<SelectionView[]> {
    return this.selections.filter((row) => !this.measuredSel.has(row.selection_id));
  }

  async unmeasuredExecutions(): Promise<ExecutionView[]> {
    return this.executions.filter((row) => !this.measured.has(row.execution_id) && isExportable(row));
  }
  async markMetricsExported(executionIds: string[], selectionIds: string[]): Promise<void> {
    for (const id of executionIds) this.measured.add(id);
    for (const id of selectionIds) this.measuredSel.add(id);
  }

  async unexportedExecutions(): Promise<ExecutionView[]> {
    return this.executions.filter((row) => !this.exportedExec.has(row.execution_id) && isExportable(row));
  }
  async unexportedSelections(): Promise<SelectionView[]> {
    return this.selections.filter((row) => !this.exportedSel.has(row.selection_id));
  }
  async unscoredSelections(): Promise<SelectionView[]> {
    return this.selections.filter(
      (row) => this.exportedSel.has(row.selection_id) && !this.scoredSel.has(row.selection_id),
    );
  }
  async turnEvents(executionId: string): Promise<TurnEventView[]> {
    return this.events.get(executionId) ?? [];
  }
  async scores(executionId: string): Promise<ScoreView[]> {
    return this.scoreRows.get(executionId) ?? [];
  }
  async round(cardId: string, generation: number, stage: Stage, attempt: number): Promise<ExecutionView[]> {
    return this.executions.filter(
      (row) =>
        row.card_id === cardId && row.generation === generation && row.stage === stage && row.attempt === attempt,
    );
  }
  async phaseExecutions(cardId: string, generation: number, phase: Phase): Promise<ExecutionView[]> {
    return this.executions.filter(
      (row) => row.card_id === cardId && row.generation === generation && phaseOf(row.stage) === phase,
    );
  }
  async phaseSelections(cardId: string, generation: number, phase: Phase): Promise<SelectionView[]> {
    return this.selections.filter(
      (row) => row.card_id === cardId && row.generation === generation && row.phase === phase,
    );
  }
  async markExported(executionIds: string[], selectionIds: string[]): Promise<void> {
    for (const id of executionIds) this.exportedExec.add(id);
    for (const id of selectionIds) this.exportedSel.add(id);
  }
  async markScoresExported(selectionIds: string[]): Promise<void> {
    for (const id of selectionIds) this.scoredSel.add(id);
  }
}

function roundWithReviews(): Mem {
  const source = new Mem();
  const rows: [string, ExecutionView["stage"], string, string, string, number, number | null][] = [
    ["e-a", "spec", "A", "pi", "kimi", 900, null],
    ["e-b", "spec", "B", "claude", "opus", 9000, 0.5],
    ["e-ra", "spec-review", "A", "opencode", "ds", 50, null],
    ["e-rb", "spec-review", "B", "opencode", "ds", 60, null],
  ];
  for (const [id, stage, slot, harness, model, tokens, cost] of rows) {
    const review = stage === "spec-review";
    source.executions.push(
      execution({
        execution_id: id,
        stage,
        slot,
        harness,
        model,
        model_effective: model,
        state: "accepted",
        result_status: review ? "scored" : "succeeded",
        reason: "",
        input_tokens: tokens,
        output_tokens: 10,
        cost_usd: cost,
        effort: null,
      }),
    );
    if (review) {
      source.scoreRows.set(id, [
        { category: "fidelity", score: slot === "A" ? 4 : 3, evidence: "ok" },
        { category: "scope", score: 4, evidence: "ok" },
      ]);
    }
  }
  source.selections.push(
    selection({
      selection_id: "s-9",
      winner_slot: "A",
      winner_execution_id: "e-a",
      totals: { A: 100, B: 87.5 },
      eligible: { A: true, B: true },
      reasons: { A: "", B: "" },
      feedback: {},
    }),
  );
  return source;
}

type Call = { url: string; body: unknown; authorization: string };

function recorder(statusFor: (url: string, body: unknown) => { status: number; json?: unknown } | never) {
  const calls: Call[] = [];
  const fetchImpl = asFetch(async (input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as unknown;
    const url = String(input);
    calls.push({ url, body, authorization: new Headers(init?.headers).get("authorization") ?? "" });
    const result = statusFor(url, body);
    return new Response(JSON.stringify(result.json ?? {}), { status: result.status });
  });
  return { calls, fetchImpl };
}

test("the scope comes from the card's repository, the session from instance, epoch and key", async () => {
  const source = new Mem();
  source.executions.push({ ...execution({ execution_id: "e-1" }), card_id: "P-9", repo: "acme/app", issue_number: 3 });
  const seen = recorder(() => ({ status: 200 }));
  await new Exporter({ destinations: single("http://otel.test", SECRET), fetchImpl: seen.fetchImpl }).flush(source);
  const sent = seen.calls.find((call) => call.url.endsWith("/traces"))?.body as TraceBody;
  expect(resourceOf(sent)["service.namespace"]).toBe("patrol-acme_app");
  const said = JSON.stringify(sent);
  expect(said).toContain(`"gen_ai.conversation.id","value":{"stringValue":"${sessionOf("P-9")}"}`);
  expect(said).toContain('"patrol.issue","value":{"stringValue":"acme/app#3"}');
  expect(said).toContain(traceId("P-9", 1));
});
