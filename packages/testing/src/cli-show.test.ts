/** `patrol show`: a read-only rendering of one card, with no migration, lock or integration. */

import { expect, test } from "bun:test";
import { join } from "node:path";
import { cardView, hooks, io, main, newCard, Store } from "@omnipatrol/host";
import type { Phase, Stage } from "@omnipatrol/kernel";
import { date } from "../../host/src/store/db.ts";
import { openStoreAt } from "./db.ts";
import { removeWorld, tempWorld, type World } from "./world.ts";

const realAssemble = hooks.assemble;

async function seed(world: World, fill: (store: Store) => Promise<void>): Promise<void> {
  const store = openStoreAt(world.url);
  try {
    await store.migrate();
    await fill(store);
  } finally {
    await store.close();
  }
}

async function addCard(store: Store, fields: Partial<Parameters<typeof newCard>[0]> = {}): Promise<void> {
  await store.upsertCard(
    newCard({
      card_id: "P-1",
      repo: "o/r",
      issue_number: 1,
      cursor: { stage: "spec", attempt: 1 },
      ...fields,
    }),
  );
}

let seq = 0;

async function execution(
  store: Store,
  init: {
    card?: string;
    generation?: number;
    stage: Stage;
    attempt?: number;
    slot?: string;
    state?: string;
    harness?: string;
    model?: string;
  } = { stage: "spec" },
): Promise<string> {
  seq += 1;
  const id = `e-${seq}`;
  await store.q.run(
    `INSERT INTO executions(id,card_id,generation,stage,attempt,slot,infra_retry,dispatch_key,state,harness,
     model,profile_hash,config_hash,inputs,deadline_at,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?::text::jsonb,?,?)`,
    id,
    init.card ?? "P-1",
    init.generation ?? 1,
    init.stage,
    init.attempt ?? 1,
    init.slot ?? "A",
    0,
    `k-${seq}`,
    init.state ?? "accepted",
    init.harness ?? "claude",
    init.model ?? "model",
    "p",
    "c",
    "[]",
    date(0),
    date(seq),
  );
  return id;
}

async function selection(
  store: Store,
  init: {
    card?: string;
    generation?: number;
    phase: Phase;
    attempt?: number;
    winner?: string | null;
    totals?: Record<string, number>;
    eligible?: Record<string, boolean>;
    reasons?: Record<string, string>;
    invalidatedReason?: string | null;
  },
): Promise<void> {
  seq += 1;
  await store.q.run(
    `INSERT INTO selections(id,card_id,generation,phase,attempt,winner_slot,winner_execution,
     rubric_sha256,totals,eligible,reasons,tiebreak,feedback,created_at,invalidated_at,invalidated_reason)
     VALUES(?,?,?,?,?,?,?,?,?::text::jsonb,?::text::jsonb,?::text::jsonb,?,?::text::jsonb,?,?,?)`,
    `s-${seq}`,
    init.card ?? "P-1",
    init.generation ?? 1,
    init.phase,
    init.attempt ?? 1,
    init.winner ?? null,
    null,
    "0".repeat(64),
    JSON.stringify(init.totals ?? {}),
    JSON.stringify(init.eligible ?? {}),
    JSON.stringify(init.reasons ?? {}),
    null,
    "{}",
    date(0),
    init.invalidatedReason == null ? null : date(0),
    init.invalidatedReason ?? null,
  );
}

function capture(): { out: () => string; err: () => string; restore: () => void } {
  let out = "";
  let err = "";
  const prevOut = io.out;
  const prevErr = io.err;
  io.out = (text) => {
    out += `${text}\n`;
  };
  io.err = (text) => {
    err += `${text}\n`;
  };
  return {
    out: () => out,
    err: () => err,
    restore: () => {
      io.out = prevOut;
      io.err = prevErr;
    },
  };
}

async function run(world: World, ...args: string[]): Promise<number> {
  const prev = process.env.PATROL_OMNIPATROL_DATABASE_URL;
  process.env.PATROL_OMNIPATROL_DATABASE_URL = world.url;
  try {
    return await main([...args, "--config", join(world.tmp, "omnipatrol.yaml")]);
  } finally {
    if (prev === undefined) delete process.env.PATROL_OMNIPATROL_DATABASE_URL;
    else process.env.PATROL_OMNIPATROL_DATABASE_URL = prev;
  }
}

async function dbSnapshot(world: World): Promise<string> {
  const store = await Store.openReadonly(world.url);
  try {
    return JSON.stringify([await store.cards(), await store.executions(), await store.selections()]);
  } finally {
    await store.close();
  }
}

async function readView(world: World, card: string) {
  const store = await Store.openReadonly(world.url);
  try {
    return await cardView(store, card);
  } finally {
    await store.close();
  }
}

function begin(world: World): { cap: ReturnType<typeof capture>; done: () => Promise<void> } {
  hooks.assemble = () => {
    throw new Error("hooks.assemble must not run for show");
  };
  const cap = capture();
  return {
    cap,
    done: async () => {
      cap.restore();
      hooks.assemble = realAssemble;
      await removeWorld(world);
    },
  };
}

test("show prints each stage, the last round and the recorded verdict", async () => {
  const world = await tempWorld();
  const { cap, done } = begin(world);
  try {
    await seed(world, async (store) => {
      await addCard(store, { accepted_stage: "Spec", state: "running", title: "a title" });
      await execution(store, { stage: "spec", slot: "A" });
      await execution(store, { stage: "spec", slot: "B" });
      await selection(store, {
        phase: "Spec",
        winner: "A",
        totals: { A: 95 },
        eligible: { A: true, B: false },
        reasons: { B: "blocking finding" },
      });
    });
    const before = await dbSnapshot(world);
    expect(await run(world, "show", "P-1")).toBe(0);
    const out = cap.out();
    expect(out).toContain("Plan: no executions");
    expect(out).toContain("Build: no executions");
    const lines = out.split("\n");
    const lineA = lines.find((line) => line.trimStart().startsWith("A  "));
    const lineB = lines.find((line) => line.trimStart().startsWith("B  "));
    expect(lineA).toContain("95");
    expect(lineA).toContain("✓");
    expect(lineB).toContain("-");
    expect(lineB).not.toContain("✓");
    expect(out).toContain("A was the only eligible candidate.");
    expect(await dbSnapshot(world)).toBe(before);
  } finally {
    await done();
  }
});

test("show neutralizes control characters in persisted text", async () => {
  const world = await tempWorld();
  const { cap, done } = begin(world);
  try {
    await seed(world, async (store) => {
      await addCard(store, { title: "safe\rtitle\twith\u001b[2J controls" });
      await execution(store, { stage: "spec", slot: "A" });
      await execution(store, { stage: "spec", slot: "B" });
      await selection(store, {
        phase: "Spec",
        winner: "A",
        totals: { A: 95 },
        eligible: { A: true, B: false },
        reasons: { B: "reviewer said\rOVERWRITE\u001b" },
        invalidatedReason: "reason\rwith\nnewlines",
      });
    });
    expect(await run(world, "show", "P-1")).toBe(0);
    const out = cap.out();
    expect(out).not.toContain("\r");
    expect(out).not.toContain("\t");
    expect(out).not.toContain("\u001b");
    const undisplayed = [...out].filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      const c0 = code < 0x20 && code !== 0x0a;
      return c0 || (code >= 0x7f && code <= 0x9f);
    });
    expect(undisplayed).toEqual([]);
    expect(out).toContain("safe title with [2J controls");
    expect(out).toContain("reviewer said OVERWRITE");
    expect(out).toContain("(decision voided: reason with newlines)");
  } finally {
    await done();
  }
});

test("show hides earlier rounds and shows only the latest one", async () => {
  const world = await tempWorld();
  const { cap, done } = begin(world);
  try {
    await seed(world, async (store) => {
      await addCard(store);
      await execution(store, { stage: "spec", attempt: 1, slot: "A", harness: "old-harness" });
      await execution(store, { stage: "spec", attempt: 2, slot: "B", harness: "new-harness" });
    });
    expect(await run(world, "show", "P-1")).toBe(0);
    expect(cap.out()).toContain("new-harness");
    expect(cap.out()).not.toContain("old-harness");
  } finally {
    await done();
  }
});

test("show keeps an invalidated decision's verdict and names the reason", async () => {
  const world = await tempWorld();
  const { cap, done } = begin(world);
  try {
    await seed(world, async (store) => {
      await addCard(store);
      await execution(store, { stage: "spec", slot: "A" });
      await selection(store, {
        phase: "Spec",
        winner: "A",
        totals: { A: 100 },
        eligible: { A: true },
        invalidatedReason: "motivo inventado",
      });
    });
    expect(await run(world, "show", "P-1")).toBe(0);
    expect(cap.out()).toContain("A was the only eligible candidate.");
    expect(cap.out()).toContain("(decision voided: motivo inventado)");
  } finally {
    await done();
  }
});

test("show --json prints the same CardView the projection returns", async () => {
  const world = await tempWorld();
  const { cap, done } = begin(world);
  try {
    await seed(world, async (store) => {
      await addCard(store, { accepted_stage: "Spec", state: "running" });
      await execution(store, { stage: "spec", slot: "A" });
      await selection(store, {
        phase: "Spec",
        winner: "A",
        totals: { A: 88 },
        eligible: { A: true },
      });
    });
    const expected = await readView(world, "P-1");
    const before = await dbSnapshot(world);
    expect(await run(world, "show", "P-1", "--json")).toBe(0);
    expect(JSON.parse(cap.out())).toEqual(expected);
    expect(cap.err()).toBe("");
    expect(await dbSnapshot(world)).toBe(before);
  } finally {
    await done();
  }
});

test("show fails with an error and a non-zero code for a missing card", async () => {
  const world = await tempWorld();
  const { cap, done } = begin(world);
  try {
    await seed(world, async (store) => addCard(store));
    expect(await run(world, "show", "P-99")).not.toBe(0);
    expect(cap.err()).not.toBe("");
    expect(cap.out()).toBe("");
  } finally {
    await done();
  }
});

test("show without an argument is a usage error", async () => {
  const world = await tempWorld();
  const { cap, done } = begin(world);
  try {
    expect(await run(world, "show")).toBe(2);
    expect(cap.out()).toBe("");
    expect(cap.err()).toContain("usage");
  } finally {
    await done();
  }
});
