import { quotaFromText } from "../quota.ts";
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

/** Publish and network commands stay denied. The VM already has no open egress for a shell. */
const DENY = [
  "command(git push)",
  "command(git remote)",
  "command(gh)",
  "command(curl)",
  "command(wget)",
  "command(ssh)",
  "command(scp)",
  "command(nc)",
  "read_url(*)",
  "execute_url(*)",
  "mcp(*)",
];

const SETTINGS = "/sandbox/.gemini/antigravity-cli/settings.json";

export class Agy implements Harness {
  readonly name = "agy";
  /** `--disable-slash-commands` turns off skill expansion; `agy --help` has no switch for project instructions. */
  readonly isolation: Isolation = { projectInstructions: "possible", projectSkills: "off" };
  readonly providers = ["patrol-agy"];

  argv(model: string, effort: string | null): string[] {
    // The prompt is the next argument of `-p`. Later flags stay after it.
    const out = [
      "agy",
      "-p",
      PROMPT,
      "--output-format",
      "stream-json",
      "--model",
      model,
      "--mode",
      "accept-edits",
      "--add-dir",
      "/sandbox/patrol",
      "--disable-slash-commands",
    ];
    if (effort) out.push("--effort", effort);
    return out;
  }

  files(_model: string): Record<string, Uint8Array> {
    // Headless has no prompt. always-proceed runs tools unless a deny rule matches.
    // accept-edits covers workspace writes. This is not --dangerously-skip-permissions.
    const settings = {
      agentMode: "accept-edits",
      allowNonWorkspaceAccess: true,
      toolPermission: "always-proceed",
      disableSlashCommands: true,
      permissions: { deny: DENY },
    };
    return { [SETTINGS]: new TextEncoder().encode(JSON.stringify(settings)) };
  }

  kind(event: Event): Kind {
    if (event.event === "result") return asRecord(event.result).status === "SUCCESS" ? "final" : "error";
    if (event.event !== "step_update") return "other";
    const step = asRecord(event.step_update);
    if (step.step_type === "tool" || asRecord(step.tool_info).name != null || step.tool_name != null) return "tool";
    if (step.state === "ACTIVE" && typeof step.text_delta === "string") return "delta";
    if (step.step_type === "agent_response") return "message";
    return "other";
  }

  finalText(events: readonly Event[]): string | null {
    const last = this.result(events);
    if (last?.status !== "SUCCESS") return null;
    const text = String(last?.response ?? "");
    return text.trim() ? text : null;
  }

  usage(events: readonly Event[], requested: string): Usage {
    const last = this.result(events);
    if (!last) return emptyUsage();
    const usage = asRecord(last.usage);
    // input_tokens already includes cache_read_tokens. output_tokens already includes thinking_tokens.
    return {
      model: this.model(events) ?? requested,
      input_tokens: integer(usage.input_tokens),
      output_tokens: integer(usage.output_tokens),
      cache_read_input_tokens: integer(usage.cache_read_tokens),
      cache_write_input_tokens: 0,
      cache_write_1h_input_tokens: 0,
      reasoning_output_tokens: integer(usage.thinking_tokens),
      finish_reasons: finishReasons([last.finished_reason]),
      cost_usd: null,
    };
  }

  toolCalls(events: readonly TimedEvent[]): ToolCall[] {
    const timeOf = (event: TimedEvent) => event.received_at;
    const calls = new ToolCalls();
    events.forEach((event, index) => {
      const step = asRecord(asRecord(event.payload).step_update);
      if (this.kind(asRecord(event.payload)) !== "tool") return;
      const id = String(step.step_index ?? index);
      const info = asRecord(step.tool_info);
      const name = step.tool_name ?? info.name;
      const failed = info.error != null && info.error !== false;
      const at = timeOf(event);
      if (step.state === "ACTIVE") {
        calls.start(index, name, id, toolType(name), at);
        return;
      }
      if (!calls.has(id)) calls.start(index, name, id, toolType(name), at);
      calls.end(id, failed, at);
    });
    return calls.finish(events, timeOf);
  }

  errorText(events: readonly Event[]): string | null {
    const last = this.result(events);
    if (last == null || last.status === "SUCCESS") return null;
    const error = String(last.error ?? "");
    return error || String(last.status ?? "error");
  }

  quota(events: readonly Event[], now: number) {
    return quotaFromText(this.errorText(events), now);
  }

  private result(events: readonly Event[]): Event | undefined {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event?.event === "result") return asRecord(event.result);
    }
    return undefined;
  }

  private model(events: readonly Event[]): string | null {
    const names = events
      .map((event) => asRecord(event.init).model)
      .filter((name): name is string => typeof name === "string" && name !== "");
    return names.at(-1) ?? null;
  }
}
