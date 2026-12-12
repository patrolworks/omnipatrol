import { expect, test } from "bun:test";
import { handoffArtifact, handoffInput } from "../../host/src/reconcile/handoff.ts";
import { FakeMemory } from "./fakes/memory.ts";
import { step } from "./fakes/runtime.ts";
import { C, removeWorld, stages, tempWorld } from "./world.ts";

const text = (data: Uint8Array) => new TextDecoder().decode(data);

/** A score of 4 allows no finding in its category, so the anchored one sits in a category scored 3. */
function findings(location: string, summary: string, severity: "blocking" | "major" | "minor" = "major") {
  const category = location.startsWith("plan") ? "coverage" : "completeness";
  return step({ scores: { [category]: 3 }, findings: [{ severity, category, location, summary }] });
}

/** A world whose Spec reviewer anchors one finding and whose memory outbox cannot flush. */
function world(script: Record<string, ReturnType<typeof step>[]> = {}, slots = 2) {
  const memory = new FakeMemory();
  memory.down = true;
  return tempWorld({
    memory,
    stages: stages(slots),
    script: {
      "spec-review": Array.from({ length: slots }, () => findings("spec.md:4", "Preserve the acceptance criterion")),
      "plan-review": Array.from({ length: slots }, () => findings("plan.md:2", "Verify the planned behavior")),
      ...script,
    },
  });
}

test("plan sees the spec winner's anchored findings with the outbox stopped", async () => {
  const w = await world();
  try {
    await w.ready();
    const runs = (await w.store.executions(C)).filter((row) => row.stage === "plan");
    expect(runs.length).toBe(2);
    expect(await w.store.hasPending(C, "retain")).toBe(true);
    const given = text(w.rt.given("plan")["handoff.md"] ?? new Uint8Array());
    expect(given).toContain("# Feedback on the approved Spec");
    expect(given).toContain("spec.md:4 — Preserve the acceptance criterion");
    expect(text(w.rt.given("plan")["task.md"] ?? new Uint8Array())).toContain("handoff.md");
  } finally {
    await removeWorld(w);
  }
});

test("build sees the plan winner's anchored findings", async () => {
  const w = await world();
  try {
    await w.ready();
    const given = text(w.rt.given("build")["handoff.md"] ?? new Uint8Array());
    expect(given).toContain("# Feedback on the approved Plan");
    expect(given).toContain("plan.md:2 — Verify the planned behavior");
    expect(given).not.toContain("Preserve the acceptance criterion");
  } finally {
    await removeWorld(w);
  }
});

test("every plan slot gets the same handoff sha256, also after a restart", async () => {
  const w = await world();
  try {
    await w.ready();
    const refs = (await w.store.executions(C))
      .filter((row) => row.stage === "plan")
      .map((row) => row.inputs.find((ref) => ref.kind === "handoff"));
    const first = refs[0];
    if (!first) throw new Error("missing handoff");
    expect(refs).toEqual([first, first]);
    const item = await w.item();
    const spec = (await w.store.winner(C, "Spec"))?.winner_execution_id;
    const approved = spec ? (await w.store.artifactsOf(spec)).find(({ kind }) => kind === "spec") : undefined;
    if (!item || !approved) throw new Error("missing approved Spec");
    await w.reopen();
    const again = await handoffInput(w.rec, { ...item, cursor: { stage: "plan", attempt: 1 } }, "plan", approved);
    expect(again?.sha256).toBe(first.sha256);
    expect(
      await w.store.q.get("SELECT COUNT(*)::int AS n FROM step_contexts WHERE kind = 'handoff' AND stage = 'plan'"),
    ).toEqual({ n: 1 });
  } finally {
    await removeWorld(w);
  }
});

test("an invalidated selection hands nothing off", async () => {
  const w = await world();
  try {
    await w.ready();
    const item = await w.item();
    const spec = (await w.store.winner(C, "Spec"))?.winner_execution_id;
    const approved = spec ? (await w.store.artifactsOf(spec)).find(({ kind }) => kind === "spec") : undefined;
    if (!item || !approved) throw new Error("missing approved Spec");
    await w.store.newGeneration(C, { stage: "spec", attempt: 1 }, "Spec", "Spec invalidated");
    const restarted = await w.item();
    if (!restarted) throw new Error("missing restarted card");
    expect(await handoffArtifact(w.rec, restarted, "plan", approved)).toBeNull();
    expect(await handoffInput(w.rec, restarted, "plan", approved)).toBeNull();
  } finally {
    await removeWorld(w);
  }
});

test("a location outside the approved file is dropped", async () => {
  const w = await world({
    "spec-review": [findings("spec.md:999", "Past the end"), findings("spec.md:999", "Past the end")],
  });
  try {
    await w.ready();
    expect(Object.keys(w.rt.given("plan"))).not.toContain("handoff.md");
    expect(await w.store.q.get("SELECT outcome FROM step_contexts WHERE kind = 'handoff' AND stage = 'plan'")).toEqual({
      outcome: "empty",
    });
  } finally {
    await removeWorld(w);
  }
});

test("harness names in a finding are redacted", async () => {
  const bad = findings("spec.md:3", "Ask claude and model-opencode why the criterion is missing");
  const w = await world({ "spec-review": [bad, bad] });
  try {
    await w.ready();
    const given = text(w.rt.given("plan")["handoff.md"] ?? new Uint8Array());
    expect(given).toContain("[omitted]");
    expect(given).not.toMatch(/claude|opencode/i);
  } finally {
    await removeWorld(w);
  }
});

test("reviewers never receive the handoff", async () => {
  const w = await world();
  try {
    await w.ready();
    const reviews = (await w.store.executions(C)).filter((run) => run.stage.endsWith("-review"));
    expect(reviews.length).toBeGreaterThan(0);
    expect(reviews.every((run) => run.inputs.every((input) => input.kind !== "handoff"))).toBe(true);
  } finally {
    await removeWorld(w);
  }
});
