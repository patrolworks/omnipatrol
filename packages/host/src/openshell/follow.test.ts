import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEventsUntilEnd } from "./follow.ts";

test("tail -F reads a growing events.jsonl and stops at turn end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patrol-tail-"));
  const path = join(dir, "events.jsonl");
  writeFileSync(path, `${"xxxx"}\n`);
  const done = readEventsUntilEnd(path, 5, (event) => event.type === "agent_settled");
  await Bun.sleep(200);
  appendFileSync(path, '{"type":"message_update"}\n');
  appendFileSync(path, '{"type":"turn_end","message":{"content":"hi"}}\n');
  appendFileSync(path, '{"type":"agent_settled"}\n');
  appendFileSync(path, '{"type":"after"}\n');
  const events = await done;
  expect(events.map((event) => event.type)).toEqual(["message_update", "turn_end", "agent_settled"]);
}, 8000);
