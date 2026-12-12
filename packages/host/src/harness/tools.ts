/** Pairs the start and end of each tool call. Names, ids, times and outcome only: never arguments or output. */

import type { TimedEvent, ToolCall } from "./types.ts";

type Open = { call: ToolCall; index: number };

export class ToolCalls {
  private readonly calls: ToolCall[] = [];
  private readonly open = new Map<string, Open>();

  /** `index` is the position of the event that started the call. */
  start(index: number, name: unknown, id: unknown, type: ToolCall["type"], at: number): void {
    const call: ToolCall = {
      name: typeof name === "string" && name ? name : "unknown",
      call_id: typeof id === "string" && id ? id : null,
      type,
      start: at,
      end: at,
      error: "unfinished",
    };
    this.calls.push(call);
    this.open.set(call.call_id ?? `@${index}`, { call, index });
  }

  has(id: unknown): boolean {
    return typeof id === "string" && this.open.has(id);
  }

  end(id: unknown, failed: boolean, at: number): ToolCall | null {
    const found = typeof id === "string" ? this.open.get(id) : undefined;
    if (!found) return null;
    this.open.delete(id as string);
    found.call.end = Math.max(at, found.call.start);
    found.call.error = failed ? "tool_error" : null;
    return found.call;
  }

  /** A call that never ended lasts until the next event. */
  finish(events: readonly TimedEvent[], timeOf: (event: TimedEvent) => number): ToolCall[] {
    for (const { call, index } of this.open.values()) {
      const next = events[index + 1];
      call.end = next ? Math.max(timeOf(next), call.start) : call.start;
    }
    return this.calls;
  }
}

/** MCP tools run outside the agent's process; everything else is a function the harness runs. */
export function toolType(name: unknown): ToolCall["type"] {
  return String(name).startsWith("mcp__") ? "extension" : "function";
}
