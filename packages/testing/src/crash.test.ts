import { describe, expect, test } from "bun:test";
import { ForgeUnavailable } from "@omnipatrol/host";
import { Crash, step } from "./fakes/runtime.ts";
import { C, removeWorld, tempWorld } from "./world.ts";

describe("crash", () => {
  test.each(["create", "put_file", "start_turn", "delete"])(
    "a crash at %s recovers without duplicates",
    async (point) => {
      const world = await tempWorld();
      try {
        await world.start();
        world.rt.crash_after.add(point);
        await expect(async () => {
          for (let i = 0; i < 20; i += 1) await world.ticks();
        }).toThrow(Crash);
        await world.reopen();
        await world.until(async () => (await world.item())?.state === "ready");
        expect(world.rt.stages()).toEqual(["spec", "spec-review", "plan", "plan-review", "build", "build-review"]);
        expect(world.forge.prs).toHaveLength(1);
      } finally {
        await removeWorld(world);
      }
    },
  );

  test("reopening after a saved quota closure advances the Build even after quota expires", async () => {
    const world = await tempWorld({
      candidates: 2,
      script: { "build:B": [step({ exit_code: 1, error: "429 Too Many Requests" })] },
    });
    try {
      await world.start();
      await world.until(() => world.rt.turnsOf("build").length === 2);
      await world.store.q.run(`
        CREATE OR REPLACE FUNCTION pause_build_review_fn() RETURNS trigger AS $$
        BEGIN
          IF OLD.id = 'P-1' AND OLD.cursor_stage = 'build' AND NEW.cursor_stage = 'build-review' THEN
            RAISE EXCEPTION 'paused before build review';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `);
      await world.store.q.run(`
        CREATE TRIGGER pause_build_review BEFORE UPDATE OF cursor_stage ON cards
        FOR EACH ROW EXECUTE FUNCTION pause_build_review_fn();
      `);
      const report = await world.ticks();
      expect(report.errors.join(" ")).toContain("paused before build review");
      const closures = await world.store.buildQuotaClosures(C, 1, 1);
      expect(closures).toMatchObject([{ slot: "B", infra_retry: 1, reason: "429 Too Many Requests" }]);
      expect((await world.item())?.cursor).toEqual({ stage: "build", attempt: 1 });
      expect(await world.store.round(C, 1, "build-review", 1)).toEqual([]);
      expect(await world.store.selection(C, 1, "Build", 1)).toBeNull();
      const ids = (await world.store.round(C, 1, "build", 1)).map((row) => row.execution_id);
      const until = closures[0]?.until;
      if (until == null) throw new Error("expected quota expiry");

      await world.store.q.run("DROP TRIGGER IF EXISTS pause_build_review ON cards");
      await world.store.q.run("DROP FUNCTION IF EXISTS pause_build_review_fn()");
      await world.reopen();
      world.clock.t = until + 1;
      await world.until(async () => (await world.item())?.state === "ready");
      expect(await world.store.activeQuotas()).toEqual({});
      expect(await world.store.buildQuotaClosures(C, 1, 1)).toEqual(closures);
      expect((await world.store.round(C, 1, "build", 1)).map((row) => row.execution_id)).toEqual(ids);
      expect((await world.store.round(C, 1, "build-review", 1)).map((row) => row.slot)).toEqual(["A"]);
      const valid = (await world.store.phaseSelections(C, 1, "Build")).filter(
        (row) => row.attempt === 1 && row.invalidated_at == null,
      );
      expect(valid.map((row) => row.winner_slot)).toEqual(["A"]);
    } finally {
      await removeWorld(world);
    }
  });

  test("an ambiguous create is adopted", async () => {
    const world = await tempWorld({ script: { spec: [step({ create: "ambiguous" })] } });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("spec-review"));
      expect(world.rt.created.filter((sandbox) => sandbox.labels["patrol.stage"] === "spec")).toHaveLength(1);
    } finally {
      await removeWorld(world);
    }
  });

  test("an outbox outage retries in order", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      world.forge.failNext("upsert_comment", new ForgeUnavailable("down", 0));
      await world.until(async () => (await world.item())?.state === "ready");
      expect(world.forge.calls.filter((call) => call === "upsert_comment").length).toBeGreaterThan(1);
    } finally {
      await removeWorld(world);
    }
  });

  test("an old generation result is ignored", async () => {
    const world = await tempWorld({ script: { spec: [step({ polls: 4 })] } });
    try {
      const issue = await world.start();
      await world.ticks(2);
      issue.body = "changed";
      await world.ticks(2);
      expect((await world.item())?.state).toBe("blocked");
      expect((await world.store.executions(C)).some((execution) => execution.state === "accepted")).toBe(false);
    } finally {
      await removeWorld(world);
    }
  });

  test("release of a sandbox that is already gone still finishes", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.until(async () =>
        (await world.store.executions(C)).some((execution) => execution.state === "accepted"),
      );
      for (const sandbox of world.rt.created) sandbox.deleted = true;
      await world.until(async () => (await world.item())?.state === "ready");
    } finally {
      await removeWorld(world);
    }
  });

  test("reopen mid-turn continues the same turn", async () => {
    const world = await tempWorld({ script: { spec: [step({ polls: 5 })] } });
    try {
      await world.start();
      await world.ticks(2);
      await world.reopen();
      await world.until(() => world.rt.stages().includes("spec-review"));
      expect(world.rt.stages().filter((stage) => stage === "spec")).toHaveLength(1);
    } finally {
      await removeWorld(world);
    }
  });
});
