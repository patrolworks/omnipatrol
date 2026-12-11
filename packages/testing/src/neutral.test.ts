import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const WORDS = ["bun", "typescript", "biome", "zod", "omnipatrol", "tracepatrol", "contextpatrol", "kernel"];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

test("default rubrics and agent prompts name no stack and no Patrol module", () => {
  const found = [
    ...readdirSync(join(ROOT, "rubrics")).map((name) => join(ROOT, "rubrics", name)),
    ...files(join(ROOT, "plugins")),
  ]
    .filter((path) => path.endsWith(".yaml") || path.endsWith(".md"))
    .flatMap((path) => {
      const text = readFileSync(path, "utf8").toLowerCase();
      return WORDS.filter((word) => text.includes(word)).map((word) => `${path}: ${word}`);
    });
  expect(found).toEqual([]);
});

test("the scout persona and its two skills are inside the neutral scan", () => {
  const scanned = files(join(ROOT, "plugins")).map((path) => path.replace(ROOT, ""));
  for (const path of [
    "/plugins/patrol-workflow/agents/scout/AGENTS.md",
    "/plugins/patrol-workflow/skills/improvement-triage/SKILL.md",
    "/plugins/patrol-workflow/skills/evidence/SKILL.md",
  ])
    expect(scanned).toContain(path);
});
