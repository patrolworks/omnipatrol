import { expect, test } from "bun:test";
import { createLogger, LogQueue } from "./log.ts";
import { single } from "./tracepatrol/destinations.ts";
import { Exporter } from "./tracepatrol/exporter.ts";
import { spanId, traceId } from "./tracepatrol/traces.ts";
import type { TelemetrySource } from "./tracepatrol/types.ts";

const TOKEN = `ghp_${"a".repeat(36)}`;
const FIELDS = {
  card_id: "o/r#7",
  generation: 2,
  execution_id: "e-1",
  reason: `push failed for ${TOKEN}`,
  repo: "o/r",
};

const source: TelemetrySource = {
  meta: async () => ({ instance: "test", epoch: "e" }),
  unexportedExecutions: async () => [],
  unexportedSelections: async () => [],
  unscoredSelections: async () => [],
  unmeasuredExecutions: async () => [],
  unmeasuredSelections: async () => [],
  turnEvents: async () => [],
  scores: async () => [],
  round: async () => [],
  phaseExecutions: async () => [],
  phaseSelections: async () => [],
  markExported: async () => {},
  markScoresExported: async () => {},
  markMetricsExported: async () => {},
};

type Sent = { path: string; body: unknown };

function exporterTo(statuses: number[], queue: LogQueue) {
  const sent: Sent[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent.push({ path: new URL(url).pathname, body: JSON.parse(String(init.body)) });
    return new Response("{}", { status: statuses.shift() ?? 200 });
  }) as unknown as typeof fetch;
  return { sent, exporter: new Exporter({ destinations: single("http://otel.test", "t"), fetchImpl, logs: queue }) };
}

test("stderr gets one key=value line, redacted", async () => {
  const lines: string[] = [];
  createLogger((line) => lines.push(line)).warn("execution.failed", { ...FIELDS, slot: "A", empty: null });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith(
    'level=warn event=execution.failed card_id=o/r#7 generation=2 execution_id=e-1 reason="',
  );
  expect(lines[0]).toEndWith(" slot=A");
  expect(lines[0]).not.toContain(TOKEN);
});

test("a transition is sent as a LogRecord of its execution on the next flush, once", async () => {
  const queue = new LogQueue();
  createLogger(
    () => {},
    queue,
    () => 1_000_250,
  ).warn("execution.uncertain", FIELDS);
  const { sent, exporter } = exporterTo([200], queue);
  await exporter.flush(source);
  await exporter.flush(source);
  expect(sent.map((call) => call.path)).toEqual(["/v1/logs"]);
  const body = sent[0]?.body as {
    resourceLogs: {
      resource: { attributes: { key: string; value: { stringValue: string } }[] };
      scopeLogs: { logRecords: Record<string, unknown>[] }[];
    }[];
  };
  expect(body.resourceLogs[0]?.resource.attributes[1]?.value.stringValue).toBe("patrol-o_r");
  const record = body.resourceLogs[0]?.scopeLogs[0]?.logRecords[0];
  expect(record).toMatchObject({
    timeUnixNano: "1000250000000",
    severityNumber: 13,
    severityText: "WARN",
    eventName: "execution.uncertain",
    traceId: traceId("o/r#7", 2),
    spanId: spanId("e-1"),
  });
  const keys = ((record?.attributes ?? []) as { key: string }[]).map((item) => item.key);
  expect(keys).toEqual(["gen_ai.conversation.id", "patrol.generation", "patrol.execution_id", "patrol.reason"]);
  // The name is the event: nothing repeats it in a body.
  expect(record).not.toHaveProperty("body");
  expect(JSON.stringify(sent)).not.toContain(TOKEN);
});

type Record_ = {
  eventName: string;
  severityNumber: number;
  attributes: { key: string; value: { stringValue: string } }[];
};

async function failure(fields: Record<string, string>): Promise<{ record: Record_; attrs: Record<string, string> }> {
  const queue = new LogQueue();
  createLogger(() => {}, queue).warn("execution.failed", { ...FIELDS, reason: "", ...fields });
  const { sent, exporter } = exporterTo([200], queue);
  await exporter.flush(source);
  const body = sent[0]?.body as { resourceLogs: { scopeLogs: { logRecords: Record_[] }[] }[] };
  const record = body.resourceLogs[0]?.scopeLogs[0]?.logRecords[0] as Record_;
  return { record, attrs: Object.fromEntries(record.attributes.map((a) => [a.key, a.value.stringValue])) };
}

test("a failed execution is the standard exception event, with a masked message", async () => {
  const { record, attrs } = await failure({
    reason: `push failed for ${TOKEN}`,
    error_type: "failed",
    agent: "developer",
    provider: "anthropic",
    model: "claude-opus-5-5",
  });
  expect([record.eventName, record.severityNumber]).toEqual(["gen_ai.client.invoke_agent.exception", 13]);
  expect(attrs["exception.type"]).toBe("failed");
  expect(attrs["error.type"]).toBe("failed");
  expect(attrs["exception.message"]).toStartWith("push failed for ");
  expect(attrs["exception.message"]).not.toContain(TOKEN);
  expect(attrs["patrol.reason"]).toBeUndefined();
  expect(attrs["gen_ai.agent.name"]).toBe("developer");
  expect(attrs["gen_ai.provider.name"]).toBe("anthropic");
  expect(attrs["gen_ai.request.model"]).toBe("claude-opus-5-5");
  expect(attrs["patrol.model"]).toBeUndefined();
});

test("a failure without a message says only what failed", async () => {
  const { attrs } = await failure({ error_type: "failed" });
  expect(Object.keys(attrs).filter((key) => key.startsWith("exception."))).toEqual(["exception.type"]);
});

test("an unavailable gateway keeps the logs; a line without a card stays local", async () => {
  const queue = new LogQueue();
  const log = createLogger(() => {}, queue);
  log.info("telemetry.export", { message: "local only" });
  log.info("selection.recorded", { card_id: "o/r#7", repo: "o/r", generation: 1 });
  const { sent, exporter } = exporterTo([503, 200], queue);
  await exporter.flush(source);
  await exporter.flush(source);
  await exporter.flush(source);
  expect(sent).toHaveLength(2);
  expect(JSON.stringify(sent)).not.toContain("local only");
});
