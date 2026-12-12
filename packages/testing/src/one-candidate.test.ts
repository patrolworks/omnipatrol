import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { step } from "./fakes/runtime.ts";
import { C, removeWorld, tempWorld } from "./world.ts";

describe("one-candidate stages", () => {
  test("dispatches only slot A, selects a single winner, and reaches Done across Spec, Plan, and Build", async () => {
    const world = await tempWorld({ candidates: 1 });
    try {
      await world.start();
      await world.until(async () => (await world.item())?.state === "ready");
      const executions = await world.store.executions(C);
      expect(executions.map((row) => row.stage)).toEqual([
        "spec",
        "spec-review",
        "plan",
        "plan-review",
        "build",
        "build-review",
      ]);
      expect(executions.every((row) => row.slot === "A")).toBe(true);

      for (const phase of ["Spec", "Plan", "Build"] as const) {
        const selection = await world.store.selection(C, 1, phase, 1);
        expect(selection).not.toBeNull();
        expect(selection?.winner_slot).toBe("A");
        expect(Object.keys(selection?.eligible ?? {})).toEqual(["A"]);
      }

      world.merge();
      await world.until(async () => (await world.item())?.state === "done");
      expect((await world.item())?.accepted_stage).toBe("Done");
    } finally {
      await removeWorld(world);
    }
  });

  test("review rework and review limit apply cleanly with a single candidate", async () => {
    const finding = { severity: "major", category: "fidelity", summary: "Missing requirement detail" };
    const rework = await tempWorld({
      candidates: 1,
      max_review_attempts: 2,
      script: { "spec-review": [step({ scores: { fidelity: 1 }, findings: [finding] })] },
    });
    try {
      await rework.start();
      await rework.until(() => rework.rt.stages().includes("plan"));
      expect((await rework.store.round(C, 1, "spec", 2)).map((row) => row.slot)).toEqual(["A"]);
      expect((await rework.store.selection(C, 1, "Spec", 1))?.winner_slot).toBeNull();
      expect((await rework.store.selection(C, 1, "Spec", 2))?.winner_slot).toBe("A");
    } finally {
      await removeWorld(rework);
    }

    const blocked = await tempWorld({
      candidates: 1,
      max_review_attempts: 2,
      script: {
        "spec-review": [step({ scores: { fidelity: 0 } }), step({ scores: { fidelity: 0 } })],
      },
    });
    try {
      await blocked.start();
      await blocked.until(async () => (await blocked.item())?.state === "blocked");
      expect(blocked.rt.stages()).toEqual(["spec", "spec-review", "spec", "spec-review"]);
      expect((await blocked.item())?.reason).toContain("review limit reached (2)");
    } finally {
      await removeWorld(blocked);
    }
  });

  test("build quota holds slot A without closing it and resumes once the quota expires", async () => {
    const world = await tempWorld({
      candidates: 1,
      max_infra_retries: 2,
      script: { build: [step({ exit_code: 1, error: "429 Too Many Requests" })] },
    });
    try {
      await world.start();
      await world.until(async () => Object.keys(await world.store.activeQuotas()).length > 0);
      await world.ticks(4);
      expect(await world.store.buildQuotaClosures(C, 1, 1)).toEqual([]);
      expect(await world.store.round(C, 1, "build", 1)).toHaveLength(1);
      expect((await world.item())?.state).toBe("running");

      world.clock.t += 3601;
      await world.until(async () => (await world.item())?.state === "ready");
      expect((await world.store.round(C, 1, "build", 1)).map((row) => row.infra_retry)).toEqual([0, 1]);
      expect((await world.store.winner(C, "Build"))?.winner_slot).toBe("A");
    } finally {
      await removeWorld(world);
    }
  });

  test("changedMidCycle blocks a one-candidate stage when its profile changes", async () => {
    const world = await tempWorld({ candidates: 1, script: { plan: [step({ polls: 5 })] } });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      const agentFile = `${world.tmp}/plugins/patrol-workflow/agents/architect/AGENTS.md`;
      writeFileSync(agentFile, readFileSync(agentFile, "utf8").replace("You are the architect", "You carefully plan"));
      await world.until(async () => (await world.item())?.state === "blocked");
      expect((await world.item())?.reason).toContain(
        "profile for plan candidate A changed during this cycle; use /retry",
      );
    } finally {
      await removeWorld(world);
    }
  });

  test("exhausting failures on the single candidate gives up cleanly and blocks the card", async () => {
    const world = await tempWorld({
      candidates: 1,
      max_infra_retries: 1,
      script: { build: [step({ exit_code: 2 }), step({ exit_code: 2 })] },
    });
    try {
      await world.start();
      await world.until(async () => (await world.item())?.state === "blocked");
      expect(await world.store.round(C, 1, "build", 1)).toHaveLength(2);
      expect((await world.item())?.reason).toContain("all candidates failed");
    } finally {
      await removeWorld(world);
    }
  });
});
