/**
 * Bridge logs: one `key=value` line on stderr and, with telemetry on, an OTLP `LogRecord` sent by the next
 * export flush. Both are redacted. A line without a `card_id` and its `repo` has no scope, so it stays local.
 */

import { redact } from "./tracepatrol/redact.ts";
import { bankId } from "./tracepatrol/scope.ts";
import { type SessionMeta, sessionId } from "./tracepatrol/session.ts";
import { spanId, traceId } from "./tracepatrol/traces.ts";

export type LogFields = Record<string, string | number | boolean | null | undefined>;

export type Logger = {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
};

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

type Level = keyof Logger;
export type QueuedLog = { repo: string; scope: string; record: Record<string, unknown> };

const SEVERITY: Record<Level, number> = { info: 9, warn: 13, error: 17 };
const MAX_QUEUED = 1000;
const MAX_VALUE = 2000;
/** Fields the GenAI conventions name; every other field is `patrol.<name>`. */
const STANDARD: Record<string, string> = {
  agent: "gen_ai.agent.name",
  provider: "gen_ai.provider.name",
  model: "gen_ai.request.model",
  error_type: "error.type",
};

/** Records waiting for the next flush. In memory only: the oldest go first when it is full. */
export class LogQueue {
  private entries: QueuedLog[] = [];

  push(entry: QueuedLog): void {
    this.entries.push(entry);
    this.trim();
  }

  take(): QueuedLog[] {
    const out = this.entries;
    this.entries = [];
    return out;
  }

  /** Put back what could not be sent, ahead of anything logged meanwhile. */
  restore(entries: readonly QueuedLog[]): void {
    this.entries = [...entries, ...this.entries];
    this.trim();
  }

  private trim(): void {
    if (this.entries.length > MAX_QUEUED) this.entries = this.entries.slice(-MAX_QUEUED);
  }
}

function clean(fields: LogFields): [string, string | number | boolean][] {
  return Object.entries(fields).flatMap(([key, value]) => {
    if (value === null || value === undefined || value === "") return [];
    return [[key, typeof value === "string" ? redact(value).slice(0, MAX_VALUE) : value]];
  });
}

function line(level: Level, event: string, fields: [string, string | number | boolean][]): string {
  const pairs = [["level", level], ["event", event], ...fields].map(([key, value]) => {
    const text = String(value);
    return `${key}=${/[\s"=]/.test(text) ? JSON.stringify(text) : text}`;
  });
  return pairs.join(" ");
}

function attribute(key: string, value: string | number | boolean): Record<string, unknown> {
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  if (typeof value === "number" && Number.isInteger(value)) return { key, value: { intValue: String(value) } };
  if (typeof value === "number") return { key, value: { doubleValue: value } };
  return { key, value: { stringValue: value } };
}

function queued(level: Level, event: string, fields: LogFields, millis: number, meta: SessionMeta): QueuedLog | null {
  const { card_id: cardId, repo, generation, execution_id: executionId } = fields;
  const scope = typeof repo === "string" ? bankId(repo) : null;
  if (!scope || typeof repo !== "string" || typeof cardId !== "string") return null;
  // A failed execution is the standard exception event; its reason is the exception's message.
  const exception = event === "execution.failed";
  const attributes = [attribute("gen_ai.conversation.id", sessionId(meta, cardId))];
  if (exception) attributes.push(attribute("exception.type", String(fields.error_type || "failed")));
  for (const [key, value] of clean(fields)) {
    if (key === "card_id" || key === "repo") continue;
    const name = exception && key === "reason" ? "exception.message" : (STANDARD[key] ?? `patrol.${key}`);
    attributes.push(attribute(name, value));
  }
  const record: Record<string, unknown> = {
    timeUnixNano: `${BigInt(millis) * 1_000_000n}`,
    severityNumber: SEVERITY[level],
    severityText: level.toUpperCase(),
    eventName: exception ? "gen_ai.client.invoke_agent.exception" : event,
    attributes,
  };
  if (typeof generation === "number") {
    record.traceId = traceId(cardId, generation);
    if (typeof executionId === "string") record.spanId = spanId(executionId);
  }
  return { repo, scope, record };
}

export function createLogger(
  write: (text: string) => void,
  queue: LogQueue | null = null,
  now: () => number = Date.now,
  meta: SessionMeta = { instance: "local", epoch: "0" },
): Logger {
  const at =
    (level: Level) =>
    (event: string, fields: LogFields = {}) => {
      write(line(level, event, clean(fields)));
      const entry = queue ? queued(level, event, fields, now(), meta) : null;
      if (entry) queue?.push(entry);
    };
  return { info: at("info"), warn: at("warn"), error: at("error") };
}
