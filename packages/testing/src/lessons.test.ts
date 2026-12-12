import { expect, test } from "bun:test";
import { reconcileCiMemory } from "../../host/src/reconcile/ci-memory.ts";
import { FakeMemory } from "./fakes/memory.ts";
import { step } from "./fakes/runtime.ts";
import { C, removeWorld, tempWorld, type World } from "./world.ts";

const SHA = "a".repeat(40);
const failed = { state: "failure" as const, failed: ["test"], ids: [] };

function finding(summary: string, location: string | undefined = "spec.md:4") {
  return step({
    scores: { completeness: 2 },
    findings: [{ severity: "major", category: "completeness", ...(location ? { location } : {}), summary }],
  });
}

/** The CI memory events of a card in the order they were queued. */
async function ciEvents(world: World) {
  const rows = (await world.store.q.all(
    "SELECT payload FROM outboxes WHERE operation_key LIKE 'retain:ci-event:%' ORDER BY id",
  )) as { payload: unknown }[];
  return rows.map(({ payload }) => {
    const parsed = (typeof payload === "string" ? JSON.parse(payload) : payload) as {
      items: { id: string; tags: string[]; metadata: Record<string, unknown> }[];
    };
    return parsed.items[0] as { id: string; tags: string[]; metadata: Record<string, unknown> };
  });
}

test("one memory record per serious finding, with location and issue", async () => {
  const memory = new FakeMemory();
  const world = await tempWorld({ memory, script: { "spec-review": [finding("Preserve the acceptance criterion")] } });
  try {
    await world.ready();
    await world.until(() => memory.retained.some((item) => item.tags.includes("kind:finding")));
    const records = memory.retained.filter((item) => item.tags.includes("kind:finding"));
    expect(records.length).toBe(1);
    const [record] = records;
    expect(record?.id).toMatch(/^selection:[^:]+:[A-Z]:finding:0$/);
    expect(record?.tags).toEqual(["kind:finding", "phase:spec"]);
    expect(record?.content).toBe("completeness at spec.md:4: Preserve the acceptance criterion");
    expect(record?.metadata).toMatchObject({
      issue: String((await world.item())?.issue_number),
      category: "completeness",
      location: "spec.md:4",
      summary: "Preserve the acceptance criterion",
    });
    expect(record?.metadata?.selection_id).toBeDefined();
    expect(record?.metadata?.execution_id).toBeDefined();
  } finally {
    await removeWorld(world);
  }
});

test("a clean eligible candidate writes nothing", async () => {
  const memory = new FakeMemory();
  const world = await tempWorld({ memory });
  try {
    await world.ready();
    expect(await world.store.hasPending(C, "retain")).toBe(false);
    expect(memory.retained.filter((item) => item.id.startsWith("selection:"))).toEqual([]);
  } finally {
    await removeWorld(world);
  }
});

test("CI failure then success on the same sha writes failure seq 1 and resolved seq 2", async () => {
  const world = await tempWorld({ memory: new FakeMemory() });
  try {
    await world.start();
    await world.until(async () => (await world.item()) != null);
    const card = await world.item();
    if (!card) throw new Error("missing card");
    await reconcileCiMemory(world.rec, card, SHA, failed);
    await reconcileCiMemory(world.rec, card, SHA, failed);
    await reconcileCiMemory(world.rec, card, SHA, {
      state: "success",
      failed: [],
      ids: [],
      states: { test: "success" },
    });
    const events = await ciEvents(world);
    expect(events.map((event) => event.id.split(":").at(-1))).toEqual(["1", "2"]);
    expect(events.map((event) => event.tags[0])).toEqual(["kind:ci-failure", "kind:ci-resolved"]);
    expect(events[0]?.tags).toContain("phase:build");
    expect(events[1]?.tags).not.toContain("phase:build");
    expect(events[0]?.metadata).toMatchObject({
      check: "test",
      sha: SHA,
      ci_sequence: 1,
      issue: String(card.issue_number),
    });
  } finally {
    await removeWorld(world);
  }
});

test("a new head supersedes the open failure", async () => {
  const world = await tempWorld({ memory: new FakeMemory() });
  try {
    await world.start();
    await world.until(async () => (await world.item()) != null);
    const card = await world.item();
    if (!card) throw new Error("missing card");
    await reconcileCiMemory(world.rec, card, SHA, failed);
    await reconcileCiMemory(world.rec, card, "b".repeat(40));
    await reconcileCiMemory(world.rec, card, "b".repeat(40));
    expect((await ciEvents(world)).map((event) => event.tags[0])).toEqual(["kind:ci-failure", "kind:ci-superseded"]);
  } finally {
    await removeWorld(world);
  }
});

test("nothing is written as delivered", async () => {
  const memory = new FakeMemory();
  const world = await tempWorld({ memory });
  try {
    await world.ready();
    world.merge();
    await world.until(async () => (await world.item())?.state === "done");
    await world.until(async () => !(await world.store.hasPending(C, "retain")));
    expect(
      memory.retained.some((item) => item.tags.includes("kind:delivered") || item.id.startsWith("delivered:")),
    ).toBe(false);
  } finally {
    await removeWorld(world);
  }
});

test("finding text has no harness, model or provider name", async () => {
  const memory = new FakeMemory();
  const leak = finding("claude and model-opencode via Anthropic missed this requirement", "spec.md:3");
  const world = await tempWorld({ memory, script: { "spec-review": [leak] } });
  try {
    await world.ready();
    await world.until(() => memory.retained.some((item) => item.tags.includes("kind:finding")));
    const record = memory.retained.find((item) => item.tags.includes("kind:finding"));
    expect(record?.content).toContain("[omitted]");
    expect(JSON.stringify(record)).not.toMatch(/claude|opencode|anthropic/i);
  } finally {
    await removeWorld(world);
  }
});
