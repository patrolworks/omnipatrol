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
  textOf,
  type Usage,
} from "../types.ts";

const KINDS: Record<string, Kind> = {
  turn_end: "message",
  tool_execution_start: "tool",
  tool_execution_end: "tool",
  message_update: "delta",
  tool_execution_update: "delta",
  agent_end: "delta",
  message_start: "delta",
  message_end: "delta",
  agent_settled: "final",
};

export class Pi implements Harness {
  readonly name = "pi";
  readonly isolation: Isolation = { projectInstructions: "off", projectSkills: "off" };
  readonly providers = ["patrol-ollama"];

  argv(model: string, effort: string | null): string[] {
    return [
      "pi",
      "-p",
      "--mode",
      "json",
      "--provider",
      "ollama",
      "--model",
      effort ? `${model}:${effort}` : model,
      "--no-session",
      // From `pi --help`: no AGENTS.md or CLAUDE.md, no skills, extensions or prompt templates found in the project.
      "--no-context-files",
      "--no-skills",
      "--no-extensions",
      "--no-prompt-templates",
      PROMPT,
    ];
  }

  files(model: string): Record<string, Uint8Array> {
    const conf = {
      providers: {
        ollama: {
          baseUrl: "https://ollama.com/v1",
          api: "openai-completions",
          apiKey: "$OLLAMA_API_KEY",
          models: [{ id: model }],
        },
      },
    };
    return { "/sandbox/.pi/agent/models.json": new TextEncoder().encode(JSON.stringify(conf)) };
  }

  kind(event: Event): Kind {
    return KINDS[String(event.type)] ?? "other";
  }

  finalText(events: readonly Event[]): string | null {
    const texts = this.turns(events)
      .map((turn) => textOf(turn.content))
      .filter((text) => text !== "");
    return texts.at(-1) ?? null;
  }

  usage(events: readonly Event[], _requested: string): Usage {
    const turns = this.turns(events);
    const models = turns.map((turn) => turn.model).filter((model): model is string => typeof model === "string");
    const usage = turns.map((turn) => asRecord(turn.usage));
    // Pi's `input` excludes the cache; its `output` already includes the reasoning.
    const total = (field: string) => usage.reduce((sum, row) => sum + integer(row[field]), 0);
    const read = total("cacheRead");
    const write = total("cacheWrite");
    return {
      model: models.at(-1) ?? null,
      input_tokens: total("input") + read + write,
      output_tokens: total("output"),
      cache_read_input_tokens: read,
      cache_write_input_tokens: write,
      reasoning_output_tokens: total("reasoning"),
      cache_write_1h_input_tokens: 0,
      finish_reasons: finishReasons(turns.map((turn) => turn.stopReason)),
      cost_usd: null,
    };
  }

  toolCalls(events: readonly TimedEvent[]): ToolCall[] {
    const calls = new ToolCalls();
    events.forEach((event, index) => {
      const payload = asRecord(event.payload);
      const id = payload.toolCallId;
      if (payload.type === "tool_execution_start") {
        calls.start(index, payload.toolName, id, toolType(payload.toolName), event.received_at);
      }
      if (payload.type !== "tool_execution_end") return;
      const call = calls.end(id, payload.isError === true, event.received_at);
      // Pi says how long the tool ran: more precise than the two receipt seconds.
      if (call && typeof payload.durationMs === "number") call.start = call.end - payload.durationMs / 1000;
    });
    return calls.finish(events, (event) => event.received_at);
  }

  errorText(events: readonly Event[]): string | null {
    const failed = this.turns(events).filter((turn) => turn.stopReason === "error" || turn.stopReason === "aborted");
    const last = failed.at(-1);
    if (!last) return null;
    return messageOf(last) || String(last.stopReason);
  }

  quota(events: readonly Event[], now: number) {
    return quotaFromText(this.errorText(events), now);
  }

  private turns(events: readonly Event[]): Record<string, unknown>[] {
    return events.filter((event) => event.type === "turn_end").map((event) => asRecord(event.message));
  }
}
