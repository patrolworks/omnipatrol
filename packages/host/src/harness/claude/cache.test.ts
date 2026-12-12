import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HARNESSES } from "../index.ts";

test("claude says how much of the cache write was kept for an hour", async () => {
  const events = readFileSync(join(import.meta.dir, "../fixtures/claude.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const usage = HARNESSES.claude?.usage(events, "claude-opus-5-5");
  expect(usage?.cache_write_input_tokens).toBe(6029);
  expect(usage?.cache_write_1h_input_tokens).toBe(6029);
});
