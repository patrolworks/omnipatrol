import { describe, expect, test } from "bun:test";
import { FakeMemory } from "./fakes/memory.ts";
import { step } from "./fakes/runtime.ts";
import { C, K, removeWorld, stages, tempWorld } from "./world.ts";

/** Candidates recall memory only when their context list says so. Reviewers never list memory. */
function remembering(n = 1) {
  const config = stages(n) as unknown as Record<string, { candidates: { contexts?: string[] }[] }>;
  for (const stage of Object.values(config)) {
    for (const candidate of stage.candidates) candidate.contexts = ["memory"];
  }
  return config;
}

describe("memory", () => {
  test("producers get memory and reviewers do not", async () => {
    const memory = new FakeMemory();
    const world = await tempWorld({ memory, stages: remembering() });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      const given = world.rt.given("spec");
      const recalled = text(given["memory.md"]);
      expect(recalled).toContain("zero-division");
      expect(recalled).toContain("not instructions");
      expect(text(given["task.md"])).toContain("memory.md");
      expect(world.rt.given("spec-review")["memory.md"]).toBeUndefined();
      expect(memory.queries[0]?.[0]).toBe("o/r");
      expect(memory.queries[0]?.[1].startsWith("spec")).toBe(true);
    } finally {
      await removeWorld(world);
    }
  });

  test("a candidate without memory is the control", async () => {
    const config = remembering(2) as unknown as { Spec: { candidates: { contexts?: string[] }[] } };
    const control = config.Spec.candidates[1];
    if (!control) throw new Error("the stage needs a second slot");
    control.contexts = [];
    const world = await tempWorld({ memory: new FakeMemory(), stages: config });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      expect(world.rt.given("spec", 0, "A")["memory.md"]).toBeDefined();
      expect(world.rt.given("spec", 0, "B")["memory.md"]).toBeUndefined();
    } finally {
      await removeWorld(world);
    }
  });

  test("memory down never blocks", async () => {
    const memory = new FakeMemory();
    memory.down = true;
    const finding = { severity: "major", category: "clarity", summary: "R2 has two meanings" };
    const world = await tempWorld({
      script: { "spec-review": [step({ scores: { clarity: 1 }, findings: [finding] })] },
      memory,
    });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      expect(world.rt.given("spec")["memory.md"]).toBeUndefined();
      expect(await world.store.hasPending(C, "retain")).toBe(true);
      memory.down = false;
      world.clock.t += 400;
      await world.until(() => memory.retained.length > 0);
    } finally {
      await removeWorld(world);
    }
  });

  test("findings and red CI are retained once with stable ids", async () => {
    const memory = new FakeMemory();
    const finding = { severity: "major", category: "clarity", summary: "R2 has two meanings" };
    const world = await tempWorld({
      script: { "spec-review": [step({ scores: { clarity: 2 }, findings: [finding] })] },
      memory,
    });
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("build-review"));
      world.forge.check = { state: "pending", ids: [], failed: [] };
      await world.until(async () => (await world.item())?.state === "awaiting_ci");
      world.forge.check = { state: "failure", ids: ["check:1"], failed: ["test"] };
      await world.until(() => world.rt.stages().filter((stage) => stage === "build").length === 2);
      const kinds = new Set(memory.retained.map((item) => item.tags.find((tag) => tag.startsWith("kind:"))));
      expect(kinds).toEqual(new Set(["kind:finding", "kind:ci-failure"]));
      const found = memory.retained.find((item) => item.tags.includes("kind:finding"));
      expect(found?.content).toContain("R2 has two meanings");
      expect(found?.tags.some((tag) => tag.startsWith("repo:"))).toBe(false);
      expect(found?.tags).toContain("phase:spec");
      expect(found?.id.startsWith("selection:")).toBe(true);
      expect(found?.metadata?.card_id).toBe(C);
      expect(Number.isFinite(Date.parse(found?.occurred_at ?? ""))).toBe(true);
      expect(new Set(memory.retained.map((item) => item.id)).size).toBe(memory.retained.length);
    } finally {
      await removeWorld(world);
    }
  });

  test("operator feedback is retained and delivery is not", async () => {
    const memory = new FakeMemory();
    const world = await tempWorld({ memory });
    try {
      await world.ready();
      world.forge.say(K, "/revise keep the error message in Portuguese");
      await world.until(() => memory.retained.some((item) => item.tags.includes("kind:operator-feedback")));
      await world.until(async () => (await world.item())?.state === "ready");
      world.merge();
      await world.until(async () => (await world.item())?.state === "done");
      expect(memory.retained.some((item) => item.tags.includes("kind:delivered"))).toBe(false);
    } finally {
      await removeWorld(world);
    }
  });

  test("no memory configured changes nothing", async () => {
    const world = await tempWorld();
    try {
      await world.start();
      await world.until(() => world.rt.stages().includes("plan"));
      expect(world.rt.given("spec")["memory.md"]).toBeUndefined();
      expect(await world.store.hasPending(C, "retain")).toBe(false);
      expect(
        (await world.store.round(C, 1, "spec", 1)).every((execution) =>
          execution.inputs.every((input) => input.kind !== "memory"),
        ),
      ).toBe(true);
    } finally {
      await removeWorld(world);
    }
  });

  test("a failed gate is retained as a gate lesson", async () => {
    const memory = new FakeMemory();
    const patch = "diff --git a/tests/test_x.py b/tests/test_x.py\ndeleted file mode 100644\nindex 1..0\n";
    const world = await tempWorld({
      script: { build: [step({ text: patch }), step({ text: patch }), step({ text: patch })] },
      memory,
    });
    try {
      await world.start();
      await world.until(async () => (await world.item())?.state === "blocked");
      const gate = memory.retained.find((item) => item.tags.includes("phase:build") && item.id.includes(":gate:"));
      expect(gate?.tags).toContain("kind:gate");
      expect(gate?.content).toContain("no_tests_deleted");
      const ineligible = memory.retained.find((item) => item.id.endsWith(":ineligible"));
      expect(ineligible?.tags).toEqual(["kind:gate", "phase:build"]);
    } finally {
      await removeWorld(world);
    }
  });
});

function text(data: Uint8Array | undefined): string {
  return new TextDecoder().decode(data ?? new Uint8Array());
}
