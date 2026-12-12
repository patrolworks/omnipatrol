import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PublishConflict } from "@omnipatrol/host";
import { step } from "./fakes/runtime.ts";
import { C, K, removeWorld, tempWorld, type World } from "./world.ts";

describe("build", () => {
  test("pending checks then green marks ready", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("build-review"));
      world.forge.check = { state: "pending", ids: [], failed: [] };
      await world.until(() => state(world, "awaiting_ci"));
      await world.ticks(2);
      expect((await world.item())?.state).toBe("awaiting_ci");
      expect(world.forge.prs[0]?.draft).toBe(true);
      world.forge.check = { state: "success", ids: ["check:1"], failed: [] };
      await world.until(() => state(world, "ready"));
    } finally {
      await removeWorld(world);
    }
  });

  test("red pull request checks rework from the published candidate", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("build-review"));
      world.forge.check = { state: "pending", ids: [], failed: [] };
      await world.until(() => state(world, "awaiting_ci"));
      world.forge.check = { state: "failure", ids: ["check:1"], failed: ["test"] };
      await world.until(() => count(world, "build") === 2);
      const env = world.rt.turnsOf("build")[1]?.[1];
      expect(env?.attempt).toBe(2);
      expect(lines(env?.feedback)).toContain("Required check failed: test");
      expect(head(env)).toBe((await world.item())?.candidate_sha ?? "");
    } finally {
      await removeWorld(world);
    }
  });

  test("checks pending past the timeout block", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("build-review"));
      world.forge.check = { state: "pending", ids: [], failed: [] };
      await world.until(() => state(world, "awaiting_ci"));
      world.clock.t += world.config.runtime.build_timeout_seconds + 1;
      await world.until(() => state(world, "blocked"));
      expect((await world.item())?.reason).toContain("did not finish in time");
    } finally {
      await removeWorld(world);
    }
  });

  test("a CI infrastructure failure blocks", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("build-review"));
      world.forge.check = { state: "pending", ids: [], failed: [] };
      await world.until(() => state(world, "awaiting_ci"));
      world.forge.check = { state: "infra", ids: [], failed: [] };
      await world.until(() => state(world, "blocked"));
    } finally {
      await removeWorld(world);
    }
  });

  test("a head change after ready returns the pull request to draft", async () => {
    const world = await tempWorld();
    try {
      await world.ready();
      const pr = world.forge.prs[0];
      if (!pr) throw new Error("no pull request");
      world.forge.setPr(pr.number, { head_sha: "e".repeat(40) });
      await world.until(() => state(world, "blocked"));
      await world.ticks();
      expect(world.forge.prs[0]?.draft).toBe(true);
      expect((await world.item())?.reason).toContain("changed outside Patrol");
    } finally {
      await removeWorld(world);
    }
  });

  test("merge finishes, closes, and cleans up", async () => {
    const world = await tempWorld();
    try {
      await world.ready();
      world.merge();
      await world.until(() => state(world, "done"));
      await world.ticks();
      expect(world.issue().status).toBe("Done");
      expect(world.issue().state).toBe("CLOSED");
      expect(world.issue().labels).toEqual([]);
      expect(world.comments().some((comment) => comment.includes("was merged; delivered"))).toBe(true);
    } finally {
      await removeWorld(world);
    }
  });

  test("a merge of another head is a violation", async () => {
    const world = await tempWorld();
    try {
      await world.ready();
      world.merge({ head_sha: "e".repeat(40) });
      await world.until(() => state(world, "blocked"));
      expect((await world.item())?.reason).toContain("merged outside the approved candidate");
    } finally {
      await removeWorld(world);
    }
  });

  test("a closed unmerged pull request blocks and retry builds again", async () => {
    const world = await tempWorld();
    try {
      await world.ready();
      const pr = world.forge.prs[0];
      if (!pr) throw new Error("no pull request");
      world.forge.setPr(pr.number, { state: "closed" });
      await world.until(() => state(world, "blocked"));
      world.forge.say(K, "/retry");
      await world.until(() => count(world, "build") === 2);
    } finally {
      await removeWorld(world);
    }
  });

  test("a publish conflict blocks", async () => {
    const world = await tempWorld();
    try {
      world.pub.failNext("publish", new PublishConflict("patrol/issue-1 moved"));
      await world.start();
      await world.until(() => state(world, "blocked"));
      expect((await world.item())?.reason).toContain("publication conflict: patrol/issue-1 moved");
    } finally {
      await removeWorld(world);
    }
  });

  test("scope from the plan reaches the candidate push", async () => {
    const world = await tempWorld();
    try {
      await world.ready();
      expect(world.pub.pushes[0]?.policy.scope).toEqual(["src/**", "tests/**"]);
    } finally {
      await removeWorld(world);
    }
  });

  test("spec and plan are posted on the issue", async () => {
    const world = await tempWorld();
    try {
      await world.ready();
      expect(world.comments().some((comment) => comment.startsWith("### Spec `a-spec-"))).toBe(true);
      expect(world.comments().some((comment) => comment.startsWith("### Plan `a-plan-"))).toBe(true);
    } finally {
      await removeWorld(world);
    }
  });

  test("/fix on the card issue points to the pull request and does not reopen the build", async () => {
    const world = await tempWorld();
    try {
      await world.ready();
      const before = count(world, "build");
      world.forge.say(K, "/fix");
      await world.until(() => world.comments().some((comment) => comment.includes("Use /fix on the pull request.")));
      expect(count(world, "build")).toBe(before);
      expect((await world.item())?.state).toBe("ready");
    } finally {
      await removeWorld(world);
    }
  });

  test("an unauthorized /fix on the pull request does nothing", async () => {
    const world = await tempWorld();
    try {
      await world.ready();
      const before = count(world, "build");
      const pr = world.forge.prs[0];
      if (!pr) throw new Error("no pull request");
      world.forge.review(pr.repo, pr.number, "<!-- ocr-42-1-0123456789abcdef -->\nNull check.", "src/a.ts", 10);
      world.forge.perms.set("bob", "read");
      world.forge.say(`${pr.repo}#${pr.number}`, "/fix", "bob");
      await world.ticks(3);
      expect(count(world, "build")).toBe(before);
      expect((await world.item())?.state).toBe("ready");
    } finally {
      await removeWorld(world);
    }
  });

  test("revise after ready goes back to build", async () => {
    const world = await tempWorld();
    try {
      await world.ready();
      world.forge.say(K, "/revise\nHandle the empty list too.");
      await world.until(() => count(world, "build") === 2);
      const env = world.rt.turnsOf("build")[1]?.[1];
      expect(lines(env?.feedback)).toContain("Operator feedback: Handle the empty list too.");
      expect(world.forge.prs[0]?.draft).toBe(true);
    } finally {
      await removeWorld(world);
    }
  });

  test("a deleted test file makes the candidate ineligible", async () => {
    const patch = "diff --git a/tests/test_x.py b/tests/test_x.py\ndeleted file mode 100644\nindex 1..0\n";
    const world = await tempWorld({
      script: { build: [step({ text: patch }), step({ text: patch }), step({ text: patch })] },
    });
    try {
      await world.start();
      await world.until(() => state(world, "blocked"));
      const selection = await world.store.selection(C, 1, "Build", 1);
      expect(selection?.reasons.A).toContain("no_tests_deleted");
    } finally {
      await removeWorld(world);
    }
  });

  test("the bridge never merges", async () => {
    const root = join(import.meta.dir, "../../host/src");
    const source = readTree(root);
    expect(source).not.toContain("merge_pull");
    expect(source).not.toContain("/merge");
  });
});

async function state(world: World, name: string): Promise<boolean> {
  return (await world.item())?.state === name;
}

function count(world: World, stage: string): number {
  return world.rt.stages().filter((name) => name === stage).length;
}

function lines(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function head(env: Record<string, unknown> | undefined): string {
  const repo = env?.repository;
  if (repo == null || typeof repo !== "object" || !("expected_head_sha" in repo)) return "";
  return String((repo as { expected_head_sha: unknown }).expected_head_sha);
}

function readTree(dir: string): string {
  const parts: string[] = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, name.name);
    if (name.isDirectory()) parts.push(readTree(path));
    else if (name.name.endsWith(".ts")) parts.push(readFileSync(path, "utf8"));
  }
  return parts.join("");
}
