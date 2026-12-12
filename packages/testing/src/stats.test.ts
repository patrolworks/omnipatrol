import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { issueStats } from "@omnipatrol/host";
import { memoryReport } from "../../host/src/stats-memory.ts";
import { C, removeWorld, tempWorld, type World } from "./world.ts";

describe("stats", () => {
  test("issue stats after a red pull request then merge", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("build-review"));
      world.forge.check = { state: "pending", ids: [], failed: [] };
      await world.until(() => state(world, "awaiting_ci"));
      world.forge.check = { state: "failure", ids: ["check:1"], failed: ["test"] };
      await world.until(() => world.rt.stages().filter((stage) => stage === "build").length === 2);
      world.forge.check = { state: "success", ids: ["check:1"], failed: [] };
      await world.until(() => state(world, "ready"));
      world.merge();
      await world.until(() => state(world, "done"));
      const [row] = await issueStats(world.store);
      expect(row?.card_id).toBe(C);
      expect(row?.state).toBe("done");
      expect(row?.merged).toBe(true);
      expect(row?.attempts).toEqual({ Spec: 1, Plan: 1, Build: 2 });
      expect(row?.no_winner_rounds).toBe(0);
      expect(row?.pr_ci_failures).toBe(1);
      expect(row?.candidate_ci_failures).toBe(0);
      expect(row?.turns).toBe(8);
      expect(row?.failed_turns).toBe(0);
      expect(row?.tokens).toBe(800);
      expect(row?.lead_seconds ?? 0).toBeGreaterThan(0);
      expect(row?.problems).toEqual({ ci: 1 });
    } finally {
      await removeWorld(world);
    }
  });

  test("an open issue has no lead time", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      const [row] = await issueStats(world.store);
      expect(row?.merged).toBe(false);
      expect(row?.lead_seconds).toBeNull();
      expect(row?.attempts.Spec).toBe(1);
    } finally {
      await removeWorld(world);
    }
  });
});

async function state(world: World, name: string): Promise<boolean> {
  return (await world.item())?.state === name;
}

describe("stats --memory", () => {
  /** A finished flow whose Spec attempt 1 is rewritten: slot A had memory, slot B did not. */
  async function paired(change: (world: World) => void | Promise<void> = () => {}) {
    const world = await tempWorld({ candidates: 2 });
    try {
      await world.ready();
      // The same agent in both slots, so that only the memory differs.
      await world.store.q.run(
        "UPDATE executions SET harness = 'claude', model = 'm', effort = NULL WHERE stage IN ('spec', 'plan')",
      );
      await world.store.q.run(
        "UPDATE executions SET inputs = ?::text::jsonb WHERE stage = 'spec' AND slot = 'A'",
        JSON.stringify([{ kind: "memory", id: "mem", sha256: "0" }]),
      );
      await change(world);
      return world;
    } catch (error) {
      await removeWorld(world);
      throw error;
    }
  }

  test("stats --memory pairs only same harness, model and effort on attempt 1", async () => {
    const world = await paired();
    try {
      const rows = (await memoryReport(world.store)).filter((row) => row.phase === "Spec");
      expect(rows.map((row) => [row.repo, row.phase, row.pairs])).toEqual([["o/r", "Spec", 1]]);
      await world.store.q.run("UPDATE executions SET model = 'other' WHERE stage = 'spec' AND slot = 'B'");
      expect((await memoryReport(world.store)).filter((row) => row.phase === "Spec")).toEqual([]);
      await world.store.q.run("UPDATE executions SET model = 'm', effort = 'high' WHERE stage = 'spec' AND slot = 'B'");
      expect((await memoryReport(world.store)).filter((row) => row.phase === "Spec")).toEqual([]);
    } finally {
      await removeWorld(world);
    }
  });

  test("stats --memory never mixes two repositories in one row", async () => {
    const world = await paired(async (w) => {
      await w.store.q.run("UPDATE cards SET repo = 'o/s' WHERE id = ?", C);
    });
    try {
      const rows = (await memoryReport(world.store)).filter((row) => row.phase === "Spec");
      expect(rows.map((row) => row.repo)).toEqual(["o/s"]);
      expect(await memoryReport(world.store, { repo: "o/r" })).toEqual([]);
    } finally {
      await removeWorld(world);
    }
  });

  test("stats --memory excludes unavailable and empty memory from pairs", async () => {
    const world = await paired(async (w) => {
      await w.store.q.run(
        `INSERT INTO step_contexts(card_id, generation, stage, attempt, commit_sha, kind, outcome, artifact_id)
         VALUES (?, 1, 'spec', 1, '', 'memory', 'empty', NULL)
         ON CONFLICT (card_id, generation, stage, attempt, commit_sha, kind)
         DO UPDATE SET outcome = EXCLUDED.outcome, artifact_id = EXCLUDED.artifact_id`,
        C,
      );
    });
    try {
      const rows = await memoryReport(world.store);
      expect(rows.find((row) => row.phase === "Spec")).toBeUndefined();
      expect(rows.find((row) => row.phase === "excluded")).toMatchObject({ repo: "o/r", pairs: 1 });
    } finally {
      await removeWorld(world);
    }
  });
});

test("an agent's contexts are read only through contextsFor in host", async () => {
  const roots = [join(import.meta.dir, "../../host/src")];
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (
        /\.tsx?$/.test(entry.name) &&
        !entry.name.endsWith(".test.ts") &&
        /\.contexts\b/.test(readFileSync(path, "utf8"))
      )
        offenders.push(path);
    }
  };
  for (const root of roots) walk(root);
  expect(offenders).toEqual([]);
});
