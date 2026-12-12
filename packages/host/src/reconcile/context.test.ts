import { expect, test } from "bun:test";
import type { LogFields } from "../log.ts";
import { type Bridge, logExecution } from "./context.ts";

test("a transition says who ran, on what, and what failed", async () => {
  const seen: LogFields[] = [];
  const keep = (_: string, fields: LogFields = {}) => void seen.push(fields);
  const bridge = {
    log: { info: keep, warn: keep, error: keep },
    store: { getCard: async () => ({ card_id: "P-1", repo: "o/r", issue_number: 1 }) },
  } as unknown as Bridge;
  const execution = {
    card_id: "P-1",
    generation: 1,
    execution_id: "e-1",
    harness: "claude",
    model: "claude-opus-5-5",
    profile: "agents/developer",
    result_status: null,
  } as unknown as Parameters<typeof logExecution>[3];

  await logExecution(bridge, "info", "execution.dispatched", execution);
  await logExecution(bridge, "warn", "execution.failed", execution, { reason: "no sandbox" });
  await logExecution(bridge, "info", "execution.accepted", execution, { result_status: "blocked" });

  expect(seen[0]).toMatchObject({
    card_id: "P-1",
    repo: "o/r",
    issue: "o/r#1",
    agent: "developer",
    provider: "anthropic",
    model: "claude-opus-5-5",
  });
  expect(seen.map((fields) => fields.error_type ?? null)).toEqual([null, "failed", "blocked"]);
});
