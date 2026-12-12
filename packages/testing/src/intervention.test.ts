import { describe, expect, test } from "bun:test";
import { NEWBASE } from "./fakes/github.ts";
import { step } from "./fakes/runtime.ts";
import { C, K, removeWorld, tempWorld, type World } from "./world.ts";

describe("intervention", () => {
  test("manual handoff waits for the selection id", async () => {
    const world = await tempWorld({ handoff: "manual" });
    try {
      await world.start();
      await world.until(() => state(world, "awaiting_approval"));
      await world.ticks(2);
      expect(world.rt.stages()).not.toContain("plan");
      world.forge.say(K, "/approve s-wrong");
      await world.ticks(2);
      expect(world.rt.stages()).not.toContain("plan");
      const selection = await world.store.winner(C, "Spec");
      expect(world.comments().some((comment) => comment.includes(`/approve ${selection?.selection_id}`))).toBe(true);
      world.forge.say(K, `/approve ${selection?.selection_id}`);
      await world.until(() => world.rt.stages().includes("plan"));
    } finally {
      await removeWorld(world);
    }
  });

  test("a command from a reader is ignored", async () => {
    const world = await tempWorld({
      script: {
        "spec-review": [
          step({ scores: { fidelity: 0 } }),
          step({ scores: { fidelity: 0 } }),
          step({ scores: { fidelity: 0 } }),
        ],
      },
    });
    try {
      await world.start();
      await world.until(() => state(world, "blocked"));
      world.forge.perms.set("bob", "read");
      world.forge.say(K, "/retry", "bob");
      await world.ticks(3);
      expect((await world.item())?.state).toBe("blocked");
    } finally {
      await removeWorld(world);
    }
  });

  test("retry bumps the generation", async () => {
    const world = await tempWorld({
      script: { spec: [step({ create: "down" }), step({ create: "down" }), step({ create: "down" })] },
    });
    try {
      await world.start();
      await world.until(() => state(world, "blocked"));
      world.forge.say(K, "/retry");
      await world.until(() => world.rt.stages().includes("spec-review"));
      expect((await world.item())?.generation).toBe(2);
    } finally {
      await removeWorld(world);
    }
  });

  test("retry while running is ignored", async () => {
    const world = await tempWorld({ script: { spec: [step({ polls: 10 })] } });
    try {
      await world.start();
      await world.ticks(2);
      world.forge.say(K, "/retry");
      await world.ticks(2);
      expect((await world.item())?.generation).toBe(1);
      expect(world.rt.created).toHaveLength(1);
    } finally {
      await removeWorld(world);
    }
  });

  test("an unconfirmed stop blocks and retry needs a confirmed stop", async () => {
    const world = await tempWorld({ script: { spec: [step({ polls: 30 })] } });
    try {
      const issue = await world.start();
      await world.ticks(2);
      world.rt.stop_ok = false;
      issue.status = "Backlog";
      await world.ticks(2);
      expect((await world.item())?.reason).toContain("could not be confirmed as stopped");
      expect((await world.store.executions(C)).some((execution) => execution.state === "uncertain")).toBe(true);
      world.rt.stop_ok = true;
      issue.status = "Spec";
      await world.until(() => world.rt.stages().includes("spec-review"));
    } finally {
      await removeWorld(world);
    }
  });

  test("revise passes feedback", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      world.forge.say(K, "/revise Keep the CLI flags.");
      await world.until(() => world.rt.stages().filter((stage) => stage === "plan").length === 2);
      const env = world.rt.turnsOf("plan")[1]?.[1];
      expect(lines(env?.feedback)).toContain("Operator feedback: Keep the CLI flags.");
    } finally {
      await removeWorld(world);
    }
  });

  test("restart plan keeps the spec", async () => {
    const world = await tempWorld();
    try {
      await world.ready();
      const spec = await world.store.winner(C, "Spec");
      world.forge.say(K, "/restart plan");
      await world.until(() => world.rt.stages().filter((stage) => stage === "plan").length === 2);
      expect(await world.store.winner(C, "Spec")).toEqual(spec);
      expect(world.issue().status).toBe("Plan");
    } finally {
      await removeWorld(world);
    }
  });

  test("restart forward is ignored", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("spec-review"));
      world.forge.say(K, "/restart build");
      await world.ticks(2);
      expect((await world.item())?.generation).toBe(1);
    } finally {
      await removeWorld(world);
    }
  });

  test("restart spec takes a new snapshot", async () => {
    const world = await tempWorld();
    try {
      const issue = await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      issue.body = "Updated body";
      await world.until(() => state(world, "blocked"));
      world.forge.say(K, "/restart spec");
      await world.until(() => world.rt.stages().filter((stage) => stage === "spec").length === 2);
      expect(text(world.rt.given("spec", 1)["issue.md"])).toContain("Updated body");
    } finally {
      await removeWorld(world);
    }
  });

  test("stop blocks", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.ticks();
      world.forge.say(K, "/stop");
      await world.until(() => state(world, "blocked"));
      expect((await world.item())?.reason).toContain("stopped by operator");
    } finally {
      await removeWorld(world);
    }
  });

  test("a command runs once", async () => {
    const world = await tempWorld({
      script: { spec: [step({ create: "down" }), step({ create: "down" }), step({ create: "down" })] },
    });
    try {
      await world.start();
      await world.until(() => state(world, "blocked"));
      world.forge.say(K, "/retry");
      await world.ticks(6);
      expect((await world.item())?.generation).toBe(2);
    } finally {
      await removeWorld(world);
    }
  });

  test("start equals moving the card", async () => {
    const world = await tempWorld();
    try {
      world.forge.add(1);
      await world.ticks();
      world.forge.say(K, "/start");
      await world.until(() => world.rt.stages().includes("spec"));
    } finally {
      await removeWorld(world);
    }
  });

  test("an edited issue body blocks", async () => {
    const world = await tempWorld();
    try {
      const issue = await world.start();
      await world.until(() => world.rt.stages().includes("spec-review"));
      issue.body = "something else";
      await world.until(() => state(world, "blocked"));
      expect((await world.item())?.reason).toContain("title or body changed");
    } finally {
      await removeWorld(world);
    }
  });

  test("a base advance before build blocks", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan-review"));
      world.forge.defaultBranchSha = NEWBASE;
      await world.until(() => state(world, "blocked"));
      expect((await world.item())?.reason).toContain("default branch advanced");
    } finally {
      await removeWorld(world);
    }
  });

  test("a closed issue stops", async () => {
    const world = await tempWorld({ script: { spec: [step({ polls: 20 })] } });
    try {
      const issue = await world.start();
      await world.ticks(2);
      issue.state = "CLOSED";
      await world.ticks(2);
      expect((await world.item())?.state).toBe("cancelled");
      expect(await world.store.active()).toHaveLength(0);
    } finally {
      await removeWorld(world);
    }
  });

  test("a card removed from the Project goes on and returns at its next column", async () => {
    const world = await tempWorld({ script: { spec: [step({ polls: 20 })] } });
    try {
      const issue = await world.start();
      await world.ticks(2);
      issue.on_board = false;
      await world.ticks(2);
      expect((await world.item())?.state).toBe("running");
      expect(await world.store.active()).toHaveLength(1);
      expect(issue.on_board).toBe(false);
      await world.until(async () => (await world.item())?.accepted_stage === "Plan");
      await world.ticks();
      expect(issue.on_board).toBe(true);
      expect(issue.status).toBe("Plan");
    } finally {
      await removeWorld(world);
    }
  });

  test("back to Spec after Backlog starts again", async () => {
    const world = await tempWorld({ script: { spec: [step({ polls: 20 })] } });
    try {
      const issue = await world.start();
      await world.ticks(2);
      issue.status = "Backlog";
      await world.ticks(2);
      issue.status = "Spec";
      await world.until(() => world.rt.stages().includes("spec-review"));
      expect((await world.item())?.generation ?? 0).toBeGreaterThanOrEqual(2);
    } finally {
      await removeWorld(world);
    }
  });

  test("Done by hand is reverted", async () => {
    const world = await tempWorld();
    try {
      const issue = await world.start();
      await world.ticks();
      issue.status = "Done";
      await world.ticks(2);
      expect(issue.status).toBe("Spec");
    } finally {
      await removeWorld(world);
    }
  });

  test("deadline exceeded is a retried failure", async () => {
    const world = await tempWorld({ script: { spec: [step({ polls: 1000 })] } });
    try {
      await world.start();
      await world.ticks(2);
      world.clock.t += world.config.runtime.standard_timeout_seconds + 1;
      await world.until(async () =>
        (await world.store.executions(C)).some((execution) => execution.reason === "deadline exceeded"),
      );
    } finally {
      await removeWorld(world);
    }
  });

  test("drain holds new dispatches", async () => {
    const world = await tempWorld();
    try {
      world.rec.draining = true;
      await world.start();
      await world.ticks(3);
      expect(world.rt.created).toHaveLength(0);
    } finally {
      await removeWorld(world);
    }
  });

  test("labels follow state", async () => {
    const world = await tempWorld({ script: { "spec-review": [step({ polls: 5 })] } });
    try {
      await world.start();
      await world.ticks();
      expect(world.issue().labels).toEqual(["patrol:running"]);
      await world.until(
        async () => (await world.item())?.cursor.stage === "spec-review" && (await world.item())?.state === "running",
      );
      await world.ticks();
      expect(world.issue().labels).toEqual(["patrol:reviewing"]);
    } finally {
      await removeWorld(world);
    }
  });

  test("a base advance blocks before any build candidate starts", async () => {
    const world = await tempWorld({ candidates: 2 });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan-review"));
      world.forge.defaultBranchSha = NEWBASE;
      await world.until(() => state(world, "blocked"));
      expect((await world.item())?.reason).toContain("default branch advanced");
      expect(world.rt.stages()).not.toContain("build");
    } finally {
      await removeWorld(world);
    }
  });
});

async function state(world: World, name: string): Promise<boolean> {
  return (await world.item())?.state === name;
}

function text(data: Uint8Array | undefined): string {
  return new TextDecoder().decode(data ?? new Uint8Array());
}

function lines(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}
