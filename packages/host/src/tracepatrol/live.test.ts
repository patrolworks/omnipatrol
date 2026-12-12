/** Live probe. Runs only with PATROL_TRACEPATROL_LIVE=1 and PATROL_TRACEPATROL_TOKEN. Never prints the token. */

import { expect, test } from "bun:test";
import { single } from "./destinations.ts";
import { Exporter } from "./exporter.ts";
import { MemoryClient } from "./mcp.ts";
import type { ExecutionView, SelectionView, TelemetrySource } from "./types.ts";

const token = process.env.PATROL_TRACEPATROL_TOKEN ?? "";
const live = process.env.PATROL_TRACEPATROL_LIVE === "1" && token.length > 0;
const endpoint = process.env.PATROL_TRACEPATROL_URL ?? "http://127.0.0.1:4318";
const mcpUrl = process.env.PATROL_TRACEPATROL_MCP ?? "http://127.0.0.1:3202/mcp";

test.skipIf(!live)(
  "tracepatrol accepts a span and an evaluation, and a retained memory record comes back on recall",
  async () => {
    const cardId = `patrol-live/otel#${crypto.randomUUID().slice(0, 8)}`;
    const execution: ExecutionView = {
      execution_id: `e-${crypto.randomUUID().slice(0, 8)}`,
      card_id: cardId,
      repo: "patrol-live/otel",
      issue_number: 1,
      generation: 1,
      stage: "spec",
      attempt: 1,
      slot: "A",
      infra_retry: 0,
      state: "accepted",
      harness: "pi",
      model: "kimi",
      model_effective: "kimi",
      effort: null,
      profile_hash: "p".repeat(64),
      config_hash: "c",
      inputs: [{ kind: "issue", id: "a", sha256: "a".repeat(64) }],
      created_at: 1_000,
      started_at: 1_000,
      finished_at: 1_002,
      result_status: "succeeded",
      input_tokens: 3,
      output_tokens: 1,
      cost_usd: 0.001,
    };
    const selection: SelectionView = {
      selection_id: "s-live",
      card_id: cardId,
      repo: "patrol-live/otel",
      issue_number: 1,
      generation: 1,
      phase: "Spec",
      attempt: 1,
      winner_slot: "A",
      winner_execution_id: execution.execution_id,
      rubric_sha256: "r".repeat(64),
      totals: { A: 100 },
      eligible: { A: true },
      reasons: { A: "" },
      tiebreak: null,
      feedback: {},
      created_at: 1_003,
    };
    const source = new LiveSource([execution], [selection]);
    const exporter = new Exporter({ destinations: single(endpoint, token) });
    expect(await exporter.check()).toBeNull();
    const sent = await exporter.flush(source);
    expect(sent).toBeGreaterThan(0);
    expect(source.traces).toBe(1);

    const memory = new MemoryClient({
      config: {
        enabled: true,
        url: mcpUrl,
        secret_env: "PATROL_TRACEPATROL_TOKEN",
        max_tokens: 1500,
      },
      token,
      telemetryEndpoint: endpoint,
    });
    expect(await memory.check()).toBeNull();
    const repo = cardId.split("#")[0] ?? "";
    const phrase = `ZeroDivisionProbe${execution.execution_id.replace(/[^a-z0-9]/gi, "")}`;
    await memory.retain(repo, [
      {
        id: `live:${execution.execution_id}`,
        content: `Live probe ${phrase}: a reviewer asked for a test around divide by zero.`,
        context: "patrol probe",
        occurred_at: new Date().toISOString(),
        tags: ["kind:probe", "phase:build"],
        metadata: { card_id: cardId },
      },
    ]);
    // Recall is eventual: the gateway hands the record to the memory backend through its outbox.
    let found = false;
    for (let attempt = 0; attempt < 36 && !found; attempt += 1) {
      await Bun.sleep(5_000);
      const recalled = await memory.recall(repo, `${phrase} divide by zero test`, "build");
      found = recalled.some((item) => item.text.includes("divide by zero") || item.text.includes(phrase));
    }
    expect(found).toBe(true);
  },
  240_000,
);

class LiveSource implements TelemetrySource {
  traces = 0;
  private exported = false;
  private scored = false;
  private measured = false;
  constructor(
    private readonly executions: ExecutionView[],
    private readonly selections: SelectionView[],
  ) {}
  async meta() {
    return { instance: "test", epoch: "e" };
  }
  async unexportedExecutions(): Promise<ExecutionView[]> {
    return this.exported ? [] : this.executions;
  }
  async unexportedSelections(): Promise<SelectionView[]> {
    return this.exported ? [] : this.selections;
  }
  async unscoredSelections(): Promise<SelectionView[]> {
    return this.exported && !this.scored ? this.selections : [];
  }
  async turnEvents(): Promise<[]> {
    return [];
  }
  async scores(): Promise<[]> {
    return [];
  }
  async round(): Promise<ExecutionView[]> {
    return this.executions;
  }
  async phaseExecutions(): Promise<ExecutionView[]> {
    return this.executions;
  }
  async phaseSelections(): Promise<SelectionView[]> {
    return this.selections;
  }
  async unmeasuredExecutions(): Promise<ExecutionView[]> {
    return this.measured ? [] : this.executions;
  }
  async unmeasuredSelections(): Promise<SelectionView[]> {
    return this.measured ? [] : this.selections;
  }
  async markMetricsExported(): Promise<void> {
    this.measured = true;
  }
  async markExported(): Promise<void> {
    this.exported = true;
    this.traces += 1;
  }
  async markScoresExported(): Promise<void> {
    this.scored = true;
  }
}
