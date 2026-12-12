/** What the agents are told to run does what the skill says it does. */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SKILL = join(import.meta.dir, "../../../plugins/patrol-workflow/skills/implementation/SKILL.md");

test("the developer's patch carries every new file, whatever its name", () => {
  const script = /```sh\n([\s\S]*?)```/.exec(readFileSync(SKILL, "utf8"))?.[1] ?? "";
  expect(script).toContain("changes.patch.txt");
  const repo = mkdtempSync(join(tmpdir(), "patrol-skill-"));
  const sh = (command: string) =>
    Bun.spawnSync(["sh", "-ec", command], { cwd: repo, env: { PATH: "/usr/bin:/bin", HOME: repo } });
  try {
    sh("git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m base");
    writeFileSync(join(repo, "mtime-test-clock.ts"), "export {};\n");
    expect(sh(script.replaceAll("/sandbox/patrol/out", `${repo}/.git`)).exitCode).toBe(0);
    expect(readFileSync(join(repo, ".git/changes.patch.txt"), "utf8")).toContain("mtime-test-clock.ts");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
