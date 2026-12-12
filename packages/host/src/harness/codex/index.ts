import { messageOf, quotaFromText } from "../quota.ts";
import { ToolCalls } from "../tools.ts";
import {
  asRecord,
  type Event,
  emptyUsage,
  type Harness,
  type Isolation,
  integer,
  type Kind,
  PROMPT,
  type TimedEvent,
  type ToolCall,
  type Usage,
} from "../types.ts";

const FORBIDDEN = [["git", "push"], ["git", "remote"], ["gh"], ["curl"], ["wget"], ["ssh"], ["scp"], ["nc"]];
export const CODEX_RULES = FORBIDDEN.map(
  (cmd) => `prefix_rule(pattern=[${cmd.map((part) => JSON.stringify(part)).join(", ")}], decision="forbidden")\n`,
).join("");

const KINDS: Record<string, Kind> = {
  "turn.completed": "usage",
  error: "error",
  "turn.failed": "error",
  "thread.started": "other",
};
const NOISE = ["Reconnecting", "Falling back"];
const TOOL_ITEMS: Record<string, { name: string; type: ToolCall["type"] }> = {
  command_execution: { name: "shell", type: "function" },
  file_change: { name: "file_change", type: "function" },
  mcp_tool_call: { name: "mcp_tool_call", type: "extension" },
  web_search: { name: "web_search", type: "extension" },
};

export class Codex implements Harness {
  readonly name = "codex";
  /** No switch for AGENTS.md or repository skills in `codex exec --help`; `--disable` takes the features `plugins` and `hooks`. */
  readonly isolation: Isolation = { projectInstructions: "possible", projectSkills: "possible" };
  readonly providers = ["patrol-codex"];

  argv(model: string, effort: string | null): string[] {
    const out = [
      "codex",
      "exec",
      "--json",
      "-s",
      "danger-full-access",
      "--ephemeral",
      "--disable",
      "plugins",
      "--disable",
      "hooks",
      "-m",
      model,
    ];
    if (effort) out.push("-c", `model_reasoning_effort=${effort}`);
    return [...out, PROMPT];
  }

  files(_model: string): Record<string, Uint8Array> {
    return { "/sandbox/.codex/rules/patrol.rules": new TextEncoder().encode(CODEX_RULES) };
  }

  kind(event: Event): Kind {
    const type = String(event.type);
    if (type.startsWith("item.")) {
      const item = asRecord(event.item);
      if (item.type === "agent_message") return "message";
      return item.type === "error" ? "other" : "tool";
    }
    return KINDS[type] ?? "other";
  }

  finalText(events: readonly Event[]): string | null {
    if (!events.some((event) => event.type === "turn.completed")) return null;
    const messages = events
      .filter((event) => event.type === "item.completed" && asRecord(event.item).type === "agent_message")
      .map((event) => String(asRecord(event.item).text ?? ""));
    return messages.length > 0 ? (messages.at(-1) ?? null) : null;
  }

  usage(events: readonly Event[], requested: string): Usage {
    const done = events.filter((event) => event.type === "turn.completed").map((event) => asRecord(event.usage));
    if (done.length === 0) return emptyUsage();
    // Cached and reasoning counts are parts of the totals, as in the OpenAI API.
    const total = (field: string) => done.reduce((sum, usage) => sum + integer(usage[field]), 0);
    return {
      model: requested,
      input_tokens: total("input_tokens"),
      output_tokens: total("output_tokens"),
      cache_read_input_tokens: total("cached_input_tokens"),
      cache_write_input_tokens: total("cache_write_input_tokens"),
      reasoning_output_tokens: total("reasoning_output_tokens"),
      cache_write_1h_input_tokens: 0,
      finish_reasons: [],
      cost_usd: null,
    };
  }

  toolCalls(events: readonly TimedEvent[]): ToolCall[] {
    // `exec --json` carries no times, so the store's are the only ones.
    const timeOf = (event: TimedEvent) => event.received_at;
    const calls = new ToolCalls();
    events.forEach((event, index) => {
      const payload = asRecord(event.payload);
      const item = asRecord(payload.item);
      const kind = TOOL_ITEMS[String(item.type)];
      if (!kind) return;
      const done = payload.type === "item.completed";
      if (!done && payload.type !== "item.started") return;
      if (!calls.has(item.id)) {
        const name = item.type === "mcp_tool_call" ? item.tool : kind.name;
        calls.start(index, name ?? kind.name, item.id, kind.type, event.received_at);
      }
      if (done) calls.end(item.id, item.status === "failed", event.received_at);
    });
    return calls.finish(events, timeOf);
  }

  errorText(events: readonly Event[]): string | null {
    const failed = events.filter((event) => event.type === "turn.failed").map((event) => messageOf(event.error));
    const lastFailed = failed.at(-1);
    if (lastFailed) return lastFailed;
    if (events.some((event) => event.type === "turn.completed")) return null;
    const errors = events
      .filter((event) => event.type === "error")
      .map((event) => messageOf(event))
      .filter((text) => text && !NOISE.some((prefix) => text.startsWith(prefix)));
    return errors.at(-1) ?? null;
  }

  quota(events: readonly Event[], now: number) {
    return quotaFromText(this.errorText(events), now);
  }
}
