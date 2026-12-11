import { clamp, lastOf, messageOf, QUOTA_WAIT_SECONDS, quotaFromText } from "../quota.ts";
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
  rate_limit_event: "other",
  stream_event: "delta",
};

export class Claude implements Harness {
  readonly name = "claude";
  readonly providers = ["patrol-claude"];
  /** `--bare` is the only switch for CLAUDE.md and it also stops the login from being read, so it is not used. */
  readonly isolation: Isolation = { projectInstructions: "possible", projectSkills: "off" };

  argv(model: string, effort: string | null): string[] {
    const out = [
      "claude",
      "-p",
      PROMPT,
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      model,
      "--no-session-persistence",
    ];
    if (effort) out.push("--effort", effort);
    // `--setting-sources user`: no project or local settings or hooks. `--disable-slash-commands`: no skills or commands.
    out.push("--setting-sources", "user", "--disable-slash-commands");
    return [...out, "--disallowedTools", "WebFetch,WebSearch", "--allowedTools", "Bash,Read,Edit,Write,Glob,Grep"];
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

  usage(events: readonly Event[], _requested: string): Usage {
    const last = lastOf(events, "result");
    if (!last) return emptyUsage();
    const perModel = asRecord(last.modelUsage);
    const usage = asRecord(last.usage);
    const first = Object.keys(perModel)[0] ?? null;
    // `input_tokens` is the uncached part only; thinking is already inside `output_tokens`.
    const read = integer(usage.cache_read_input_tokens);
    const write = integer(usage.cache_creation_input_tokens);
    return {
      model: first,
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
    let limit: Record<string, unknown> = {};
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]?.type === "rate_limit_event") {
        limit = asRecord(events[i]?.rate_limit_info);
        break;
      }
    }
    if (limit.status === "rejected") {
      const raw = limit.resetsAt;
      const until = clamp(Number(raw ? raw : now + QUOTA_WAIT_SECONDS), now);
      return {
        until,
        reason: `claude ${typeof limit.rateLimitType === "string" ? limit.rateLimitType : "rate"} limit reached`,
      };
    }
    return quotaFromText(this.errorText(events), now);
  }
}
