import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const workflows = resolve(import.meta.dir, "../../../.github/workflows");

test("no workflow refers to a GitHub-hosted latest runner", () => {
  for (const file of readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name))) {
    const source = readFileSync(join(workflows, file), "utf8");
    expect({ file, matches: source.match(/\b(?:ubuntu|macos|windows)-latest\b/gi) }).toEqual({ file, matches: null });
  }
});

test("the private comparison lane is not part of the published workflows", () => {
  expect(existsSync(join(workflows, "plan-context-comparison.yml"))).toBe(false);
  for (const file of readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name)))
    expect({ file, selfHosted: readFileSync(join(workflows, file), "utf8").includes("self-hosted") }).toEqual({
      file,
      selfHosted: false,
    });
});
