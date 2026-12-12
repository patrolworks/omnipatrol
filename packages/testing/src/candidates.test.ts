import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { step } from "./fakes/runtime.ts";
import { C, K, removeWorld, tempWorld, type World } from "./world.ts";

describe("candidates", () => {
  test("the higher score wins", async () => {
    const world = await tempWorld({
      candidates: 2,
      script: { "spec-review:A": [step({ scores: { clarity: 3 } })], "spec:B": [step({ tokens: 900 })] },
    });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      expect(world.rt.stages().slice(0, 2).sort()).toEqual(["spec", "spec"]);
      expect(
        world.rt.started
          .slice(0, 4)
          .map(([, env]) => [env.stage, env.candidate])
          .sort(),
      ).toEqual([
        ["spec", "A"],
        ["spec", "B"],
        ["spec-review", "A"],
        ["spec-review", "B"],
      ]);
      const selection = must(await world.store.winner(C, "Spec"));
      expect(selection.winner_slot).toBe("B");
      expect(selection.totals).toEqual({ A: 97.5, B: 100 });
      expect(selection.tiebreak).toBeNull();
      const spec = (await world.store.artifactsOf(selection.winner_execution_id ?? "")).find(
        (artifact) => artifact.kind === "spec",
      );
      const planA = world.rt.given("plan", 0, "A")["spec.md"];
      const planB = world.rt.given("plan", 0, "B")["spec.md"];
      if (!spec || !planA || !planB) throw new Error("spec missing");
      expect(planA).toEqual(spec.data);
      expect(planB).toEqual(spec.data);
    } finally {
      await removeWorld(world);
    }
  });

  test("identical candidates pick slot A", async () => {
    const world = await tempWorld({ candidates: 2 });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      const selection = must(await world.store.winner(C, "Spec"));
      expect(selection.winner_slot).toBe("A");
      expect(selection.tiebreak).toBe("earlier slot");
    } finally {
      await removeWorld(world);
    }
  });

  test("fewer tokens then latency break ties", async () => {
    const world = await tempWorld({
      candidates: 2,
      script: { "spec:A": [step({ tokens: 500, seconds: 300 })], "spec:B": [step({ tokens: 500, seconds: 90 })] },
    });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      const selection = must(await world.store.winner(C, "Spec"));
      expect(selection.winner_slot).toBe("B");
      expect(selection.tiebreak).toBe("lower latency");
    } finally {
      await removeWorld(world);
    }
  });

  test("a failed candidate does not stop the other", async () => {
    const world = await tempWorld({
      candidates: 2,
      script: { "spec:A": [step({ create: "down" }), step({ create: "down" }), step({ create: "down" })] },
    });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      const selection = must(await world.store.winner(C, "Spec"));
      expect(selection.winner_slot).toBe("B");
      expect(selection.eligible.A).toBeUndefined();
      expect(world.rt.turnsOf("spec-review").map(([, env]) => env.candidate)).toEqual(["B"]);
    } finally {
      await removeWorld(world);
    }
  });

  test("each ineligible candidate is reworked with its own feedback", async () => {
    const findingA = { severity: "major", category: "scope", summary: "A invents a feature" };
    const findingB = {
      severity: "blocking",
      category: "fidelity",
      summary: "B ignores the issue",
      location: "spec.md:2",
    };
    const world = await tempWorld({
      candidates: 2,
      script: {
        "spec-review:A": [step({ scores: { scope: 1 }, findings: [findingA] })],
        "spec-review:B": [step({ scores: { fidelity: 1 }, findings: [findingB] })],
      },
    });
    try {
      await world.start();
      await world.until(() => count(world, "spec") === 4);
      const bySlot = Object.fromEntries(
        world.rt
          .turnsOf("spec")
          .slice(2)
          .map(([, env]) => [String(env.candidate), lines(env.feedback)]),
      );
      expect(bySlot.A?.some((line) => line.includes("A invents"))).toBe(true);
      expect(bySlot.A?.some((line) => line.includes("B ignores"))).toBe(false);
      expect(bySlot.B?.some((line) => line.includes("B ignores"))).toBe(true);
    } finally {
      await removeWorld(world);
    }
  });

  test("reopen mid-round resumes only the running slot", async () => {
    const world = await tempWorld({ candidates: 2, script: { "spec:B": [step({ polls: 6 })] } });
    try {
      await world.start();
      await world.until(async () =>
        (await world.store.executions(C)).some((execution) => execution.slot === "A" && execution.state === "accepted"),
      );
      expect(
        (await world.store.executions(C)).some((execution) => execution.slot === "B" && execution.state === "running"),
      ).toBe(true);
      await world.reopen();
      await world.until(() => world.rt.stages().includes("plan"));
      expect(
        world.rt
          .turnsOf("spec")
          .map(([, env]) => env.candidate)
          .sort(),
      ).toEqual(["A", "B"]);
    } finally {
      await removeWorld(world);
    }
  });

  test("codex reviews never overlap", async () => {
    const world = await tempWorld({
      candidates: 2,
      script: { "spec-review": [step({ polls: 3 }), step({ polls: 3 })] },
    });
    try {
      await world.start();
      let peak = 0;
      for (let i = 0; i < 40; i += 1) {
        await world.ticks();
        peak = Math.max(peak, (await world.store.active()).filter((execution) => execution.harness === "codex").length);
        if (world.rt.stages().includes("plan")) break;
      }
      expect(peak).toBe(1);
    } finally {
      await removeWorld(world);
    }
  });

  test("only the build winner is published", async () => {
    const world = await tempWorld({
      candidates: 2,
      script: { "build-review:A": [step({ scores: { simplicity: 3 } })] },
    });
    try {
      await world.ready();
      expect(world.pub.pushes.map((push) => push.branch).sort()).toEqual([
        "patrol/cand/1-g1-a1-A",
        "patrol/cand/1-g1-a1-B",
      ]);
      const selection = must(await world.store.winner(C, "Build"));
      const win = await world.store.getExecution(selection.winner_execution_id ?? "");
      expect(selection.winner_slot).toBe("B");
      expect(world.pub.publishes[0]?.commit_sha ?? "").toBe(win.candidate_sha ?? "");
      expect(world.pub.publishes[0]?.tree_sha ?? "").toBe(win.tree_hash ?? "");
      expect(world.forge.branches.get("o/r\0patrol/issue-1") ?? "").toBe(win.candidate_sha ?? "");
      expect([...world.pub.deleted].sort()).toEqual(["patrol/cand/1-g1-a1-A", "patrol/cand/1-g1-a1-B"]);
      expect(world.pub.publishes[0]?.body).toContain("candidate B");
    } finally {
      await removeWorld(world);
    }
  });

  test("a patch that does not apply is ineligible", async () => {
    const world = await tempWorld({ candidates: 2, script: { "build:A": [step({ text: " " })] } });
    try {
      await world.ready();
      const selection = must(await world.store.winner(C, "Build"));
      expect(selection.winner_slot).toBe("B");
      expect(selection.reasons.A).toContain("patch_applies");
      expect(world.rt.turnsOf("build-review").map(([, env]) => env.candidate)).toEqual(["B"]);
    } finally {
      await removeWorld(world);
    }
  });

  test("build review waits for candidate CI", async () => {
    const world = await tempWorld({ candidates: 2 });
    try {
      world.forge.check = { state: "pending", ids: [], failed: [] };
      await world.start();
      await world.until(() => world.pub.pushes.length === 2);
      await world.ticks(4);
      expect(world.rt.stages()).not.toContain("build-review");
      world.forge.check = { state: "success", ids: ["check:1"], failed: [] };
      await world.until(async () => (await world.item())?.state === "ready");
    } finally {
      await removeWorld(world);
    }
  });

  test("red candidate CI makes both ineligible and reworks", async () => {
    const world = await tempWorld({ candidates: 2 });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("build"));
      world.forge.check = { state: "failure", ids: ["check:1"], failed: ["test"] };
      await world.until(() => count(world, "build") === 4);
      const selection = await world.store.selection(C, 1, "Build", 1);
      expect(selection?.winner_slot).toBeNull();
      expect(Object.values(selection?.reasons ?? {}).every((reason) => reason.includes("required_checks_pass"))).toBe(
        true,
      );
      const env = world.rt.turnsOf("build")[2]?.[1];
      const first = (await world.store.executions(C)).find(
        (execution) => execution.stage === "build" && execution.slot === env?.candidate && execution.attempt === 1,
      );
      expect(head(env)).toBe(first?.candidate_sha ?? "");
    } finally {
      await removeWorld(world);
    }
  });

  test("the scoreboard shows identities, tokens, and latency", async () => {
    const world = await tempWorld({ candidates: 2, script: { "spec:B": [step({ tokens: 900, seconds: 200 })] } });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      await world.ticks();
      const board = world.comments().find((comment) => comment.includes("scoreboard"));
      expect(board).toContain("claude/model-claude");
      expect(board).toContain("opencode/model-opencode");
      expect(board).toContain("| 900 | 200s |");
      expect(board).toContain("Winner: **A**");
      expect(board).toContain("fewer tokens");
    } finally {
      await removeWorld(world);
    }
  });

  test("retry reopens every slot", async () => {
    const failing = Array.from({ length: 6 }, () => step({ scores: { fidelity: 0 } }));
    const world = await tempWorld({ candidates: 2, script: { "spec-review": failing } });
    try {
      await world.start();
      await world.until(() => blocked(world));
      world.forge.say(K, "/retry");
      await world.until(async () => (await world.item())?.generation === 2 && count(world, "spec") >= 8);
      expect(
        new Set(
          world.rt
            .turnsOf("spec")
            .slice(-2)
            .map(([, env]) => env.candidate),
        ),
      ).toEqual(new Set(["A", "B"]));
    } finally {
      await removeWorld(world);
    }
  });

  test("moving the card to Backlog stops every slot", async () => {
    const world = await tempWorld({ candidates: 2, script: { spec: [step({ polls: 20 }), step({ polls: 20 })] } });
    try {
      const issue = await world.start();
      await world.until(async () => (await world.store.active()).length === 2);
      issue.status = "Backlog";
      await world.ticks(2);
      expect(await world.store.active()).toHaveLength(0);
      expect((await world.item())?.state).toBe("cancelled");
      expect(world.rt.created.every((sandbox) => [...sandbox.turns.values()].every((turn) => turn.stopped))).toBe(true);
    } finally {
      await removeWorld(world);
    }
  });

  test("the tie margin lets the cheaper candidate win", async () => {
    const world = await tempWorld({
      candidates: 2,
      script: {
        "spec-review:A": [step({ scores: { clarity: 3 } })],
        "spec:A": [step({ tokens: 50 })],
        "spec:B": [step({ tokens: 5000 })],
      },
    });
    const rubric = `${world.tmp}/rubrics/spec.yaml`;
    writeFileSync(rubric, readFileSync(rubric, "utf8").replace("tie_margin: 0", "tie_margin: 5"));
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      const selection = must(await world.store.winner(C, "Spec"));
      expect(selection.totals).toEqual({ A: 97.5, B: 100 });
      expect(selection.winner_slot).toBe("A");
      expect(selection.tiebreak).toBe("fewer tokens");
    } finally {
      await removeWorld(world);
    }
  });

  test("one candidate publishes one pull request", async () => {
    const world = await tempWorld({ candidates: 1 });
    try {
      await world.ready();
      expect(count(world, "build")).toBe(1);
      expect(world.forge.prs).toHaveLength(1);
    } finally {
      await removeWorld(world);
    }
  });

  test("three candidates publish one pull request", async () => {
    const world = await tempWorld({ candidates: 3 });
    try {
      await world.ready();
      expect(count(world, "build")).toBe(3);
      expect(world.forge.prs).toHaveLength(1);
    } finally {
      await removeWorld(world);
    }
  });

  test("rework after red pull request checks starts every slot from the published winner", async () => {
    const world = await tempWorld({
      candidates: 2,
      script: { "build-review:A": [step({ scores: { simplicity: 3 } })] },
    });
    try {
      await world.start();
      await world.until(() => world.pub.publishes.length > 0);
      world.forge.check = { state: "failure", ids: ["check:1"], failed: ["test"] };
      await world.until(() => count(world, "build") === 4);
      const heads = Object.fromEntries(
        world.rt
          .turnsOf("build")
          .slice(2)
          .map(([, env]) => [String(env.candidate), head(env)]),
      );
      const published = (await world.item())?.candidate_sha ?? "";
      expect(heads).toEqual({ A: published, B: published });
    } finally {
      await removeWorld(world);
    }
  });
});

function must<T>(value: T | null): T {
  if (value == null) throw new Error("missing");
  return value;
}

function count(world: World, stage: string): number {
  return world.rt.stages().filter((name) => name === stage).length;
}

async function blocked(world: World): Promise<boolean> {
  return (await world.item())?.state === "blocked";
}

function lines(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function head(env: Record<string, unknown> | undefined): string {
  const repo = env?.repository;
  if (repo == null || typeof repo !== "object" || !("expected_head_sha" in repo)) return "";
  return String((repo as { expected_head_sha: unknown }).expected_head_sha);
}
