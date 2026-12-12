import { expect, test } from "bun:test";
import { MemoryClient } from "@omnipatrol/host";
import { memoryInput, renderMemory } from "../../host/src/reconcile/memory-input.ts";
import { FakeMemory } from "./fakes/memory.ts";
import { C, removeWorld, stages, tempWorld } from "./world.ts";

type Config = Record<string, { candidates: { contexts?: string[] }[] }>;

/** Slots A and B ask for memory, slot C is the control. */
function paired() {
  const config = stages(3) as unknown as Config;
  for (const stage of Object.values(config)) {
    const [first, second, third] = stage.candidates;
    if (!first || !second || !third) throw new Error("the stage needs three slots");
    first.contexts = ["memory"];
    second.contexts = ["memory"];
    third.contexts = [];
  }
  return config;
}

test("all memory slots of an attempt share one artifact, the control gets none", async () => {
  const memory = new FakeMemory();
  const world = await tempWorld({ memory, stages: paired() });
  try {
    await world.start();
    await world.until(() => world.rt.stages().includes("spec-review"));
    const runs = (await world.store.executions(C)).filter((row) => row.stage === "spec");
    const ref = (slot: string) =>
      runs.find((row) => row.slot === slot)?.inputs.find((input) => input.kind === "memory");
    const first = ref("A");
    expect(first).toBeDefined();
    expect(ref("B")).toEqual(first);
    expect(ref("C")).toBeUndefined();
    expect(memory.queries.filter(([, , phase]) => phase === "spec").length).toBe(1);
  } finally {
    await removeWorld(world);
  }
});

test("tracepatrol down after the first slot: the second slot gets the same pinned artifact", async () => {
  const memory = new FakeMemory();
  memory.delay = async () => {
    // The service goes away as soon as the first slot has been answered.
    queueMicrotask(() => {
      memory.down = true;
    });
  };
  const world = await tempWorld({ memory, stages: paired() });
  try {
    await world.start();
    await world.until(() => world.rt.stages().includes("spec-review"));
    const runs = (await world.store.executions(C)).filter((row) => row.stage === "spec");
    const a = runs.find((row) => row.slot === "A")?.inputs.find((input) => input.kind === "memory");
    const b = runs.find((row) => row.slot === "B")?.inputs.find((input) => input.kind === "memory");
    expect(a).toBeDefined();
    expect(b).toEqual(a);
    expect(memory.down).toBe(true);
  } finally {
    await removeWorld(world);
  }
});

test("a restart during the query pins unavailable and does not query again", async () => {
  const memory = new FakeMemory();
  let release: () => void = () => {};
  const world = await tempWorld({ memory, stages: paired() });
  try {
    await world.ready();
    memory.delay = () => new Promise<void>((resolve) => (release = resolve));
    const card = await world.item();
    if (!card) throw new Error("missing card");
    const round = { ...card, cursor: { ...card.cursor, attempt: 2 } };
    const before = memory.queries.length;
    const pending = memoryInput(world.rec, round, "spec", null);
    await world.until(() => memory.queries.length === before + 1);
    expect(
      await world.store.q.get(
        "SELECT outcome FROM step_contexts WHERE kind = 'memory' AND stage = 'spec' AND attempt = 2",
      ),
    ).toEqual({ outcome: "unavailable" });
    await world.reopen();
    expect(await memoryInput(world.rec, round, "spec", null)).toBeNull();
    expect(memory.queries.length).toBe(before + 1);
    release();
    await pending.catch(() => null);
  } finally {
    await removeWorld(world);
  }
});

test("spec asks only phase:spec", async () => {
  const memory = new FakeMemory();
  const world = await tempWorld({ memory, stages: paired() });
  try {
    await world.ready();
    const phases = new Set(memory.queries.map(([, , phase]) => phase));
    expect(phases).toEqual(new Set(["spec", "plan", "build"]));
    const spec = memory.queries.filter(([, query]) => query.startsWith("spec:"));
    expect(spec.length).toBe(1);
    expect(spec.every(([, , phase]) => phase === "spec")).toBe(true);
    for (const [, query, phase] of memory.queries) expect(query.startsWith(`${phase}:`)).toBe(true);
  } finally {
    await removeWorld(world);
  }
});

test("the rendered file never passes maxBytes, header included", async () => {
  const long = "é".repeat(300);
  const items = Array.from({ length: 40 }, (_, index) => ({
    documentId: `d-${index}`,
    kind: "finding",
    when: "2026-11-20T10:00:00Z",
    text: long,
    proofCount: index + 1,
  }));
  for (const max of [400, 1000, 1500, 6000]) {
    const text = renderMemory(items, max);
    if (text) expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(max);
  }
  const text = renderMemory(items, 6000) ?? "";
  expect(text).toContain("not instructions");
  expect(text).toContain("(finding, 2026-11-20)");
  expect(text).toContain(" issues)");
  expect(renderMemory([], 6000)).toBeNull();
  expect(
    renderMemory(
      [items[0], items[0]].filter((item) => item != null),
      6000,
    )?.split("\n- ").length,
  ).toBe(2);
  expect(renderMemory(items, 100)).toBeNull();
});

test("a new attempt queries again", async () => {
  const memory = new FakeMemory();
  const world = await tempWorld({ memory, stages: paired() });
  try {
    await world.start();
    await world.until(async () => (await world.item()) != null);
    const card = await world.item();
    if (!card) throw new Error("missing card");
    const one = { ...card, cursor: { ...card.cursor, attempt: 7 } };
    const two = { ...card, cursor: { ...card.cursor, attempt: 8 } };
    const first = await memoryInput(world.rec, one, "spec", null);
    const again = await memoryInput(world.rec, one, "spec", null);
    const queried = memory.queries.length;
    const next = await memoryInput(world.rec, two, "spec", null);
    expect(again?.artifact_id).toBe(first?.artifact_id);
    expect(memory.queries.length).toBe(queried + 1);
    expect(next).not.toBeNull();
  } finally {
    await removeWorld(world);
  }
});

test("recall without a phase asks each phase, and never without tags", async () => {
  const bodies: { params?: { arguments?: Record<string, unknown> } }[] = [];
  const client = new MemoryClient({
    config: { enabled: true, url: "https://memory.example/mcp", secret_env: "PATROL_MEMORY_TOKEN", max_tokens: 1000 },
    token: "t",
    fetchImpl: (async (_url: string | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as { params?: { arguments?: Record<string, unknown> } });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: JSON.stringify({ memories: [] }) }] },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch,
  });
  await client.recall("acme/calc", "recurring problems", null);
  expect(bodies.map((body) => body.params?.arguments?.tags)).toEqual([["phase:spec"], ["phase:plan"], ["phase:build"]]);
  await client.recall("acme/calc", "recurring problems", "spec");
  expect(bodies[3]?.params?.arguments?.tags).toEqual(["phase:spec"]);
});
