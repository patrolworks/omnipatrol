/**
 * tracepatrol's contract as copied into `contract/` (`bun scripts/sync-contract.ts <tracepatrol>`), and the shape of
 * a payload: which items it carries and under which keys. Producer tests compare shapes, never values.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dir, "../contract");

export type Signal = "traces" | "logs" | "metrics";
export type Payload = { signal: Signal; body: unknown };
export type Shape = {
  signal: Signal;
  /** A span's operation, a log's event name, a metric's name. */
  name: string;
  kind: number | null;
  severity: number | null;
  /** Sorted; for a metric, those of its first point. */
  attributes: string[];
  events: { name: string; attributes: string[] }[];
};

export const contractVersion = (): string => readFileSync(join(DIR, "version"), "utf8").trim();

export const fixture = (name: string): Payload => JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8"));

type Json = Record<string, unknown>;
const list = (raw: unknown): Json[] => (Array.isArray(raw) ? (raw as Json[]) : []);
const keys = (raw: unknown): string[] =>
  list(raw)
    .map((a) => String(a.key))
    .sort();

const items = (body: unknown, resources: string, scopes: string, field: string): Json[] =>
  list((body as Json)[resources]).flatMap((r) => list(r[scopes]).flatMap((s) => list(s[field])));

export function shapes({ signal, body }: Payload): Shape[] {
  const base = { signal, kind: null, severity: null, events: [] };
  if (signal === "traces")
    return items(body, "resourceSpans", "scopeSpans", "spans").map((span) => {
      const operation = list(span.attributes).find((a) => a.key === "gen_ai.operation.name");
      return {
        ...base,
        name: String((operation?.value as Json | undefined)?.stringValue ?? span.name),
        kind: Number(span.kind),
        attributes: keys(span.attributes),
        events: list(span.events).map((e) => ({ name: String(e.name), attributes: keys(e.attributes) })),
      };
    });
  if (signal === "logs")
    return items(body, "resourceLogs", "scopeLogs", "logRecords").map((log) => ({
      ...base,
      name: String(log.eventName ?? ""),
      severity: log.severityNumber === undefined ? null : Number(log.severityNumber),
      attributes: keys(log.attributes),
    }));
  return items(body, "resourceMetrics", "scopeMetrics", "metrics").map((metric) => {
    const data = (metric.sum ?? metric.histogram ?? metric.gauge) as Json;
    return { ...base, name: String(metric.name), attributes: keys(list(data.dataPoints)[0]?.attributes) };
  });
}

/**
 * What a shape lacks of the contract's example, and what it adds. The producer's own `patrol.*` keys may be added:
 * the gateway preserves them.
 */
export function difference(sent: Shape, expected: Shape): { missing: string[]; extra: string[] } {
  return {
    missing: expected.attributes.filter((key) => !sent.attributes.includes(key)),
    extra: sent.attributes.filter((key) => !expected.attributes.includes(key) && !key.startsWith("patrol.")),
  };
}
