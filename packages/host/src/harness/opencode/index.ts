import { messageOf, quotaFromText } from "../quota.ts";
import { ToolCalls, toolType } from "../tools.ts";
import {
  asRecord,
  type Event,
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

const KINDS: Record<string, Kind> = { text: "message", tool_use: "tool", step_finish: "usage", error: "error" };
const CONFIG = {
  $schema: "https://opencode.ai/config.json",
  autoupdate: false,
  share: "disabled",
  permission: {
    edit: "allow",
    bash: "allow",
    webfetch: "deny",
    // The task, its inputs and the report live in /sandbox/patrol, outside the work tree. Last match wins.
    external_directory: { "*": "deny", "/sandbox/patrol/*": "allow" },
    doom_loop: "deny",
  },
};

export class OpenCode implements Harness {
  readonly name = "opencode";
  /** `opencode run --help` has no switch for project instructions or skills. */
  readonly isolation: Isolation = { projectInstructions: "possible", projectSkills: "possible" };
  readonly providers = ["patrol-opencode-go"];

  argv(model: string, effort: string | null): string[] {
    return ["opencode", "run", "--format", "json", "-m", effort ? `${model}#${effort}` : model, PROMPT];
  }

  files(_model: string): Record<string, Uint8Array> {
    return { "/sandbox/.config/opencode/opencode.json": new TextEncoder().encode(JSON.stringify(CONFIG)) };
  }

  kind(event: Event): Kind {
    return KINDS[String(event.type)] ?? "other";
  }

  finalText(events: readonly Event[]): string | null {
    const texts = events
      .filter((event) => event.type === "text")
      .map((event) => String(asRecord(event.part).text ?? ""));
    return texts.length > 0 ? (texts.at(-1) ?? null) : null;
  }

  usage(events: readonly Event[], requested: string): Usage {
    const steps = events.filter((event) => event.type === "step_finish").map((event) => asRecord(event.part));
    const tokens = steps.map((step) => asRecord(step.tokens));
    // OpenCode reports the uncached input, the visible output, and cache and reasoning apart.
    const total = (pick: (token: Record<string, unknown>) => unknown) =>
      tokens.reduce((sum, token) => sum + integer(pick(token)), 0);
    const read = total((token) => asRecord(token.cache).read);
    const write = total((token) => asRecord(token.cache).write);
    const reasoning = total((token) => token.reasoning);
    const cost = steps.reduce((sum, step) => sum + Number(step.cost || 0), 0);
    return {
      model: steps.length > 0 ? requested : null,
      input_tokens: total((token) => token.input) + read + write,
      output_tokens: total((token) => token.output) + reasoning,
      cache_read_input_tokens: read,
      cache_write_input_tokens: write,
      reasoning_output_tokens: reasoning,
      cache_write_1h_input_tokens: 0,
      finish_reasons: finishReasons(steps.map((step) => step.reason)),
      cost_usd: steps.length > 0 ? cost : null,
    };
  }

  toolCalls(events: readonly TimedEvent[]): ToolCall[] {
    // One `tool_use` event per call, once it is over, with its own start and end in milliseconds.
    const calls = new ToolCalls();
    events.forEach((event, index) => {
      const payload = asRecord(event.payload);
      if (payload.type !== "tool_use") return;
      const part = asRecord(payload.part);
      const state = asRecord(part.state);
      const time = asRecord(state.time);
      const at = (value: unknown) => (typeof value === "number" ? value / 1000 : event.received_at);
      const id = part.callID ?? part.id;
      calls.start(index, part.tool, id, toolType(part.tool), at(time.start));
      calls.end(id, state.status === "error", at(time.end));
    });
    return calls.finish(events, (event) => event.received_at);
  }

  errorText(events: readonly Event[]): string | null {
    const errors = events
      .filter((event) => event.type === "error")
      .map((event) => messageOf(event.error) || messageOf(event));
    if (errors.length === 0) return null;
    return errors.at(-1) || "error";
  }

  quota(events: readonly Event[], now: number) {
    return quotaFromText(this.errorText(events), now);
  }
}
