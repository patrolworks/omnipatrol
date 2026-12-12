/** Harness events: stored in the database, and read from the file when the turn ends. */

import { sha256Hex } from "@omnipatrol/kernel";
import type { Harness } from "../harness/types.ts";
import { type AgentRuntime, RUN_DIR, RuntimeProblem } from "../runtime/types.ts";
import type { Execution } from "../store/rows.ts";
import type { Store } from "../store/store.ts";
import { redactValue } from "../tracepatrol/redact.ts";

const MAX_LINE = 1024 * 1024;
export const MAX_EVENTS_FILE = 64 * 1024 * 1024;

export function eventsPath(turnId: string): string {
  return `${RUN_DIR}/${turnId}/events.jsonl`;
}

export function parseLines(
  data: Uint8Array,
  base: number,
  harness: Harness,
): { rows: [number, string, Record<string, unknown>][]; used: number } {
  const rows: [number, string, Record<string, unknown>][] = [];
  let pos = 0;
  while (true) {
    const nl = data.indexOf(10, pos);
    if (nl < 0) break;
    const line = data.subarray(pos, nl);
    pos = nl + 1;
    if (line.every((byte) => byte === 32 || byte === 9 || byte === 13)) continue;
    let kind: string;
    let payload: Record<string, unknown>;
    if (line.length > MAX_LINE) {
      payload = { patrol_truncated: true, bytes: line.length };
      kind = "other";
    } else {
      try {
        const decoded = JSON.parse(new TextDecoder().decode(line)) as unknown;
        payload =
          decoded != null && typeof decoded === "object" && !Array.isArray(decoded)
            ? (decoded as Record<string, unknown>)
            : { value: decoded };
        kind = harness.kind(payload);
      } catch {
        payload = { raw: new TextDecoder().decode(line.subarray(0, 2000)) };
        kind = "other";
      }
    }
    // Masked as a value, not as a string: a secret is named by its key as often as by its shape, and stringifying the
    // payload threw that away — `{"password":"x"}` was stored whole.
    if (kind !== "delta") payload = redactValue(payload);
    rows.push([base + pos, kind, payload]);
  }
  return { rows, used: pos };
}

export class EventReader {
  private readonly tasks = new Map<string, { stop: boolean }>();

  constructor(
    private readonly store: Store,
    private readonly runtime: AgentRuntime,
    private readonly harnessOf: (name: string) => Harness,
    private readonly live = true,
  ) {}

  follow(execution: Execution): void {
    if (!this.live || !execution.sandbox || !execution.turn_id || this.tasks.has(execution.execution_id)) return;
    const flag = { stop: false };
    this.tasks.set(execution.execution_id, flag);
    void this.run(execution.execution_id, execution.sandbox, execution.turn_id, execution.harness, flag);
  }

  async stop(executionId: string): Promise<void> {
    const flag = this.tasks.get(executionId);
    if (flag) flag.stop = true;
    this.tasks.delete(executionId);
  }

  private async run(
    executionId: string,
    sandbox: string,
    turnId: string,
    harnessName: string,
    flag: { stop: boolean },
  ): Promise<void> {
    const harness = this.harnessOf(harnessName);
    let delay = 1000;
    while (!flag.stop) {
      let offset = (await this.store.getExecution(executionId)).events_offset;
      let buf = new Uint8Array();
      try {
        for await (const chunk of this.runtime.follow(sandbox, eventsPath(turnId), offset)) {
          if (flag.stop) return;
          buf = copyBytes(concat(buf, chunk));
          const parsed = parseLines(buf, offset, harness);
          if (parsed.rows.length > 0) {
            offset = await this.store.appendEvents(executionId, offset, parsed.rows);
            buf = copyBytes(buf.subarray(parsed.used));
          }
          delay = 1000;
        }
      } catch (exc) {
        if (!(exc instanceof RuntimeProblem)) throw exc;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  }

  async close(): Promise<void> {
    this.tasks.clear();
  }

  async finish(execution: Execution): Promise<Record<string, unknown>[]> {
    await this.stop(execution.execution_id);
    if (!execution.sandbox || !execution.turn_id) throw new RuntimeProblem("turn has no sandbox");
    let data = await this.runtime.getFile(execution.sandbox, eventsPath(execution.turn_id), MAX_EVENTS_FILE);
    if (data.length > 0 && data.at(-1) !== 10) {
      const next = new Uint8Array(data.length + 1);
      next.set(data);
      next[data.length] = 10;
      data = next;
    }
    const harness = this.harnessOf(execution.harness);
    const current = (await this.store.getExecution(execution.execution_id)).events_offset;
    if (current <= data.length) {
      const { rows } = parseLines(data.subarray(current), current, harness);
      await this.store.appendEvents(execution.execution_id, current, rows);
    }
    await this.store.annotate(execution.execution_id, { events_sha256: sha256Hex(data) });
    const out: Record<string, unknown>[] = [];
    for (const line of new TextDecoder().decode(data).split("\n")) {
      if (!line) continue;
      try {
        const decoded = JSON.parse(line) as unknown;
        if (decoded != null && typeof decoded === "object" && !Array.isArray(decoded))
          out.push(decoded as Record<string, unknown>);
      } catch {
        // a truncated or non-JSON line is not an event the decision reads
      }
    }
    return out;
  }
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(left.length + right.length);
  out.set(left);
  out.set(right, left.length);
  return out;
}

function copyBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(data.byteLength);
  out.set(data);
  return out;
}
