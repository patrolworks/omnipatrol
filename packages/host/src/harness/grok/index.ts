import { lastOf, messageOf, quotaFromText } from "../quota.ts";
import { ToolCalls, toolType } from "../tools.ts";
import {
  asRecord,
  type Event,
  emptyUsage,
  finishReasons,
  type Harness,
  type Isolation,
  integer,
  type Kind,
  PROMPT,
  type TimedEvent,
  type ToolCall,
  type Usage,
} from "../types.ts";

const KINDS: Record<string, Kind> = {
  assistant: "message",
  user: "tool",
  result: "final",
  system: "other",
  stream_event: "delta",
};

/** Tools a turn may run without a person answering. Anything else is refused (`dontAsk`). */
const ALLOWED = ["Bash", "Read", "Edit", "Write", "Glob", "Grep"];

export class Grok implements Harness {
  readonly name = "grok";
  /** `--no-memory` is the cross-session memory, not the project files; `grok --help` has no other switch. */
  readonly isolation: Isolation = { projectInstructions: "possible", projectSkills: "possible" };
  readonly providers = ["patrol-grok"];

  argv(model: string, effort: string | null): string[] {
    // The prompt is the next argument of `-p`. Later flags, including repeatable `--allow`, stay after it.
    const out = [
      "grok",
      "-p",
      PROMPT,
      "--output-format",
      "streaming-messages-json",
      "--model",
      model,
      "--permission-mode",
      "dontAsk",
      "--no-memory",
      "--no-subagents",
      "--disable-web-search",
    ];
    if (effort) out.push("--effort", effort);
    return [...out, ...ALLOWED.flatMap((tool) => ["--allow", tool])];
  }

  files(_model: string): Record<string, Uint8Array> {
    return {};
  }

  kind(event: Event): Kind {
    if (event.type === "result" && event.is_error) return "error";
    return KINDS[String(event.type)] ?? "other";
  }

  finalText(events: readonly Event[]): string | null {
    const last = lastOf(events, "result");
    if (!last || last.is_error) return null;
    const text = String(last.result ?? "");
    return text || null;
  }

  usage(events: readonly Event[], requested: string): Usage {
    const last = lastOf(events, "result");
    if (!last) return emptyUsage();
    const usage = asRecord(last.usage);
    // `input_tokens` is the uncached part. Thinking, when reported, is already inside `output_tokens`.
    const read = integer(usage.cache_read_input_tokens);
    const write = integer(usage.cache_creation_input_tokens);
    return {
      // `modelUsage` names an internal route (`grok-4.7-build`). The assistant message names the requested model.
      model: this.model(events) ?? requested,
      input_tokens: integer(usage.input_tokens) + read + write,
      output_tokens: integer(usage.output_tokens),
      cache_read_input_tokens: read,
      cache_write_input_tokens: write,
      cache_write_1h_input_tokens: integer(asRecord(usage.cache_creation).ephemeral_1h_input_tokens),
      reasoning_output_tokens: integer(asRecord(usage.output_tokens_details).thinking_tokens),
      finish_reasons: finishReasons([last.stop_reason]),
      cost_usd: typeof last.total_cost_usd === "number" ? last.total_cost_usd : null,
    };
  }

  toolCalls(events: readonly TimedEvent[]): ToolCall[] {
    const timeOf = (event: TimedEvent) => {
      const own = Date.parse(String(asRecord(event.payload).timestamp ?? ""));
      return Number.isFinite(own) ? own / 1000 : event.received_at;
    };
    const calls = new ToolCalls();
    events.forEach((event, index) => {
      const content = asRecord(asRecord(event.payload).message).content;
      for (const block of Array.isArray(content) ? content.map(asRecord) : []) {
        if (block.type === "tool_use") calls.start(index, block.name, block.id, toolType(block.name), timeOf(event));
        if (block.type === "tool_result") calls.end(block.tool_use_id, block.is_error === true, timeOf(event));
      }
    });
    return calls.finish(events, timeOf);
  }

  errorText(events: readonly Event[]): string | null {
    const last = lastOf(events, "result");
    if (last == null || last.is_error !== true) return null;
    const result = String(last.result ?? "");
    return result || messageOf(last.errors) || String(last.subtype ?? "error");
  }

  quota(events: readonly Event[], now: number) {
    return quotaFromText(this.errorText(events), now);
  }

  private model(events: readonly Event[]): string | null {
    const names = events
      .filter((event) => event.type === "assistant")
      .map((event) => asRecord(event.message).model)
      .filter((name): name is string => typeof name === "string" && name !== "" && name !== "unknown");
    return names.at(-1) ?? null;
  }
}
