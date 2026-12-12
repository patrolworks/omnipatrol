import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = import.meta.dir;

test("kernel source stays under 600 lines", async () => {
  for (const name of readdirSync(SRC)) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
    const lines = readFileSync(join(SRC, name), "utf8").split("\n");
    const count = lines.at(-1) === "" ? lines.length - 1 : lines.length;
    expect(count, name).toBeLessThanOrEqual(600);
  }
});

test("decision modules do not import io", async () => {
  for (const name of ["workflow.ts", "scoring.ts", "gates.ts", "rounds.ts", "scheduler.ts"]) {
    const src = readFileSync(join(SRC, name), "utf8");
    expect(src, name).not.toMatch(/from ["']node:/);
    expect(src, name).not.toMatch(/from ["']yaml["']/);
    expect(src, name).not.toMatch(/from ["']bun:/);
  }
});
