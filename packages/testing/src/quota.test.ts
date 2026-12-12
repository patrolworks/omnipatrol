import { describe, expect, test } from "bun:test";
import { step } from "./fakes/runtime.ts";
import { C, removeWorld, stages, tempWorld } from "./world.ts";

const QUOTA = "You\u2019ve hit your usage limit. Upgrade to Pro or try again at Nov 27th, 2026 5:01 AM.";

describe("quota", () => {
  test("a reviewer out of quota hands over to the fallback in the same round", async () => {
    const failed: unknown[] = [];
    const record = (event: string, fields?: unknown) => {
      if (event === "execution.failed") failed.push(fields);
    };
    const world = await tempWorld({
      log: { info: record, warn: record, error: record },
      script: { "spec-review": [step({ exit_code: 1, error: QUOTA })] },
      stages: withFallback(),
    });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      const reviews = await world.store.round(C, 1, "spec-review", 1);
      expect(reviews.map((execution) => [execution.harness, execution.state])).toEqual([
        ["codex", "failed"],
        ["pi", "accepted"],
      ]);
      expect(reviews[0]?.reason.startsWith("quota: You\u2019ve hit your usage limit")).toBe(true);
      expect((await world.store.winner(C, "Spec"))?.attempt).toBe(1);
      expect(failed).toMatchObject([{ card_id: C, stage: "spec-review", harness: "codex" }]);
      expect((await world.store.activeQuotas()).codex).toBeTruthy();
      expect((await world.store.problems()).map((problem) => problem.kind)).toEqual(["quota"]);
    } finally {
      await removeWorld(world);
    }
  });

  test("the primary reviewer returns when its quota expires", async () => {
    const config = withFallback();
    config.Plan.reviewer_fallback = {
      agent: "patrol-workflow:architecture-reviewer",
      harness: "pi",
      model: "model-pi",
    };
    const world = await tempWorld({ stages: config });
    try {
      await world.store.setQuota("codex", world.clock.t + 10_000, "usage limit");
      await world.start();
      await world.until(async () => (await world.store.winner(C, "Spec")) != null);
      expect((await world.store.round(C, 1, "spec-review", 1)).map((execution) => execution.harness)).toEqual(["pi"]);
      await world.store.setQuota("codex", world.clock.t, "cleared");
      await world.until(() => world.rt.stages().includes("build"));
      expect((await world.store.round(C, 1, "plan-review", 1)).map((execution) => execution.harness)).toEqual([
        "codex",
      ]);
    } finally {
      await removeWorld(world);
    }
  });

  test("without a fallback the slot waits and spends no retry", async () => {
    const world = await tempWorld({
      script: { "spec-review": [step({ exit_code: 1, error: "429 Too Many Requests" })] },
      max_infra_retries: 0,
    });
    try {
      await world.start();
      await world.until(async () => Object.keys(await world.store.activeQuotas()).length > 0);
      await world.ticks(5);
      expect(await world.store.round(C, 1, "spec-review", 1)).toHaveLength(1);
      expect((await world.item())?.state).toBe("running");
      world.clock.t += 3601;
      await world.until(() => world.rt.stages().includes("plan"));
      expect((await world.store.round(C, 1, "spec-review", 1)).map((execution) => execution.infra_retry)).toEqual([
        0, 1,
      ]);
    } finally {
      await removeWorld(world);
    }
  });

  test("the failure reason is the harness error", async () => {
    const world = await tempWorld({
      script: { spec: [step({ exit_code: 1, error: "model refused: context too long" })] },
    });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      const first = (await world.store.round(C, 1, "spec", 1))[0];
      expect(first?.reason).toBe("model refused: context too long");
      expect((await world.store.problems()).map((problem) => [problem.kind, problem.signature])).toEqual([
        ["infra", "model refused: context too long"],
      ]);
    } finally {
      await removeWorld(world);
    }
  });

  test("preparation runs in parallel", async () => {
    const world = await tempWorld({ candidates: 2 });
    const originalCreate = world.rt.create.bind(world.rt);
    const release = Promise.withResolvers<void>();
    const bothStarted = Promise.withResolvers<void>();
    const slots: string[] = [];
    world.rt.create = async (spec) => {
      slots.push(spec.labels?.["patrol.slot"] ?? "missing");
      if (slots.length === 2) bothStarted.resolve();
      await release.promise;
      return originalCreate(spec);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ticking: Promise<unknown> | undefined;
    try {
      await world.start();
      ticking = world.ticks();
      // A watchdog only prevents a broken sequential implementation from hanging the suite.
      await Promise.race([
        bothStarted.promise,
        ticking.then(() => {
          throw new Error("tick completed before both preparations started");
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("preparations did not overlap")), 20_000);
        }),
      ]);
      expect(slots.sort()).toEqual(["A", "B"]);
      expect(world.rt.turnsOf("spec")).toHaveLength(0);
      release.resolve();
      await ticking;
      expect(world.rt.turnsOf("spec")).toHaveLength(2);
    } finally {
      if (timer) clearTimeout(timer);
      release.resolve();
      if (ticking) await ticking.catch(() => {});
      await removeWorld(world);
    }
  }, 30_000);

  test("the task uses the agent the execution was reserved with", async () => {
    const config = stages(1) as StageMap;
    config.Spec.reviewer_fallback = { agent: "patrol-workflow:code-reviewer", harness: "pi", model: "model-pi" };
    const world = await tempWorld({ script: { "spec-review": [step({ provisioning: 3 })] }, stages: config });
    try {
      await world.store.setQuota("codex", world.clock.t + 10_000, "usage limit");
      await world.start();
      await world.until(async () =>
        (await world.store.executions(C)).some((execution) => execution.stage === "spec-review"),
      );
      await world.store.setQuota("codex", world.clock.t, "cleared");
      await world.until(() => world.rt.turnsOf("spec-review").length > 0);
      expect(text(world.rt.given("spec-review")["task.md"])).toContain("You review code changes");
    } finally {
      await removeWorld(world);
    }
  });

  test("one failing candidate waits for its sibling", async () => {
    const world = await tempWorld({
      candidates: 2,
      script: {
        "spec:A": [step({ provisioning: 1, checkout_down: true })],
        "spec:B": [step({ provisioning: 1, checkout_delay: 0.1 })],
      },
    });
    try {
      await world.start();
      await world.ticks(2);
      expect(world.rt.turnsOf("spec").map(([, env]) => env.candidate)).toEqual(["B"]);
    } finally {
      await removeWorld(world);
    }
  });

  test("candidate pushes of one repo are serialized", async () => {
    const world = await tempWorld({ candidates: 2 });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("build-review"));
      expect(world.pub.pushes).toHaveLength(2);
      expect(world.pub.max_active).toBe(1);
    } finally {
      await removeWorld(world);
    }
  });

  test("a review round keeps one reviewer", async () => {
    const config = stages(2) as StageMap;
    config.Spec.reviewer_fallback = { agent: "patrol-workflow:spec-reviewer", harness: "pi", model: "model-pi" };
    const world = await tempWorld({ candidates: 2, script: { "spec-review:A": [step()] }, stages: config });
    try {
      await world.start();
      await world.until(async () =>
        (await world.store.executions(C)).some(
          (execution) => execution.stage === "spec-review" && execution.slot === "A" && execution.state === "accepted",
        ),
      );
      await world.store.setQuota("codex", world.clock.t + 10_000, "usage limit");
      await world.ticks(3);
      expect(new Set((await world.store.round(C, 1, "spec-review", 1)).map((execution) => execution.harness))).toEqual(
        new Set(["codex"]),
      );
      await world.store.setQuota("codex", world.clock.t, "cleared");
      await world.until(() => world.rt.stages().includes("plan"));
      expect(new Set((await world.store.round(C, 1, "spec-review", 1)).map((execution) => execution.harness))).toEqual(
        new Set(["codex"]),
      );
    } finally {
      await removeWorld(world);
    }
  });
});

type Stage = {
  candidates: { agent: string; harness: string | undefined; model: string }[];
  reviewer: { agent: string; harness: string; model: string; effort: string };
  reviewer_fallback?: { agent: string; harness: string; model: string } | null;
  rubric: string;
};
type StageMap = Record<"Spec" | "Plan" | "Build", Stage>;

function withFallback(): StageMap {
  const config = stages(1) as StageMap;
  config.Spec.reviewer_fallback = { agent: "patrol-workflow:spec-reviewer", harness: "pi", model: "model-pi" };
  return config;
}

function text(data: Uint8Array | undefined): string {
  return new TextDecoder().decode(data ?? new Uint8Array());
}
