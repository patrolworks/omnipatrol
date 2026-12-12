export type Kind = "message" | "tool" | "usage" | "final" | "error" | "delta" | "other";
export type Event = Record<string, unknown>;
/** `input_tokens` includes the cache reads and writes; `output_tokens` includes the reasoning. */
export type Usage = {
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_write_input_tokens: number;
  /** The part of `cache_write_input_tokens` kept for an hour, which costs more; only `claude` tells it apart. */
  cache_write_1h_input_tokens: number;
  reasoning_output_tokens: number;
  finish_reasons: string[];
  cost_usd: number | null;
};
export type Quota = { until: number; reason: string };

export const PROMPT = "Read /sandbox/patrol/in/task.md and follow it exactly.";

/** A stored turn event: `received_at` is when the bridge read it, in seconds. */
export type TimedEvent = { seq: number; kind: string; payload: unknown; received_at: number };

/** Times are Unix seconds, from the harness when it reports them and from the store otherwise. */
export type ToolCall = {
  name: string;
  call_id: string | null;
  type: "function" | "extension" | "datastore" | null;
  start: number;
  end: number;
  error: string | null;
};

/**
 * How far an adapter turns off the CLI's own discovery of the repository's instructions and skills. `off` means a flag
 * of the installed CLI does it; `possible` means the CLI may still read them, and the live proof tells.
 */
export type Isolation = { projectInstructions: "off" | "possible"; projectSkills: "off" | "possible" };

export interface Harness {
  readonly name: string;
  readonly isolation: Isolation;
  readonly providers: readonly string[];
  argv(model: string, effort: string | null): string[];
  files(model: string): Record<string, Uint8Array>;
  kind(event: Event): Kind;
  finalText(events: readonly Event[]): string | null;
  usage(events: readonly Event[], requested: string): Usage;
  errorText(events: readonly Event[]): string | null;
  toolCalls(events: readonly TimedEvent[]): ToolCall[];
  quota(events: readonly Event[], now: number): Quota | null;
}

export function emptyUsage(): Usage {
  return {
    model: null,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_write_input_tokens: 0,
    cache_write_1h_input_tokens: 0,
    reasoning_output_tokens: 0,
    finish_reasons: [],
    cost_usd: null,
  };
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((item): item is { type?: string; text?: string } => item != null && typeof item === "object")
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("");
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The last reason that is a non-empty string, as the list `gen_ai.response.finish_reasons` takes. */
export function finishReasons(values: readonly unknown[]): string[] {
  const last = values.filter((value): value is string => typeof value === "string" && value !== "").at(-1);
  return last ? [last] : [];
}

export function integer(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? Math.trunc(number) : 0;
}
