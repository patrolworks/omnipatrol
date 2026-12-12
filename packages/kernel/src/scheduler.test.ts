import { expect, test } from "bun:test";
import { type Pending, planDispatch } from "./scheduler.ts";

function pending(work: string, slot: string, harness: string, reviewer = false, order = 1): Pending {
  return { card_id: work, order, reviewer, slot, harness };
}

test("a harness out of quota is skipped", async () => {
  const chosen = planDispatch(
    [pending("w", "A", "codex"), pending("w", "B", "pi")],
    {},
    { codex: 1, pi: 1 },
    4,
    0,
    new Set(["codex"]),
  );
  expect(chosen.map((item) => item.slot)).toEqual(["B"]);
});

test("without a quota block both start", async () => {
  const chosen = planDispatch([pending("w", "A", "codex"), pending("w", "B", "pi")], {}, { codex: 1, pi: 1 }, 4, 0);
  expect(chosen.map((item) => item.slot)).toEqual(["A", "B"]);
});
