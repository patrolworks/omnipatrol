import { expect, test } from "bun:test";
import type { Cursor, InputRef, Phase } from "@omnipatrol/kernel";
import { PHASES } from "@omnipatrol/kernel";
import { testDatabase } from "../../../../contract/database/testing.ts";
import { Db } from "./db.ts";
import {
  AlreadyActive,
  AtCapacity,
  DuplicateDispatch,
  IllegalTransition,
  KeyError,
  LockHeld,
  newArtifact,
  type Receipt,
  type Score,
  type SelectionRow,
  StaleGeneration,
} from "./rows.ts";
import { migrateStore, newCard, openStore, Store } from "./store.ts";

function must<T>(value: T | null): T {
  if (value == null) throw new Error("missing row");
  return value;
}

const W = "o/r#1";
const C1: Cursor = { stage: "spec", attempt: 1 };
const INPUT: InputRef = { kind: "issue", id: "a", sha256: "a".repeat(64) };
const ALL = ["creating", "provisioning", "running", "collecting"] as const;

type Ctx = { store: Store; url: string; clock: { t: number } };

/** One disposable database per test, with the same three cards. */
async function withStore(use: (ctx: Ctx) => Promise<void>, instance = "test"): Promise<void> {
  const database = await testDatabase();
  const clock = { t: 1000 };
  const store = new Store(new Db(database.url), () => clock.t);
  try {
    await store.migrate(instance);
    for (const n of [1, 2, 3]) {
      await store.upsertCard(
        newCard({ card_id: `o/r#${n}`, repo: "o/r", issue_number: n, mirror_item_id: `i${n}`, cursor: C1 }),
      );
    }
    await use({ store, url: database.url, clock });
  } finally {
    await store.close();
    await database.drop();
  }
}

function reserve(store: Store, cardId = W, maxActive = 9, slot = "A", infra = 0, cursor = C1) {
  return store.reserve(cardId, cursor, slot, infra, {
    harness: "claude",
    model: "m",
    effort: null,
    profileHash: "p",
    profile: "agents/analyst",
    configHash: "c",
    inputs: [INPUT],
    timeoutS: 60,
    maxActive,
  });
}

async function walk(
  store: Store,
  id: string,
  states: readonly ("creating" | "provisioning" | "running" | "collecting")[],
): Promise<void> {
  for (const state of states) await store.advance(id, state);
}

function receipt(
  executionId: string,
  cardId: string,
  generation: number,
  stage: Receipt["stage"] = "spec",
  rid = "r-1",
): Receipt {
  return {
    receipt_id: rid,
    execution_id: executionId,
    card_id: cardId,
    stage,
    generation,
    status: "succeeded",
    inputs: [],
    artifact_refs: [],
    head_sha: "b".repeat(40),
    result_json: "{}",
    created_at: 0,
    invalidated_at: null,
  };
}

test("dispatch key and intent", async () => {
  await withStore(async ({ store }) => {
    const execution = await reserve(store);
    expect(execution.dispatch_key).toBe("o/r#1:1:spec:1:A:0");
    expect(execution.state).toBe("intent");
    expect(execution.deadline).toBe(1060);
    expect(execution.inputs[0]?.id).toBe("a");
  });
});

test("one active per slot", async () => {
  await withStore(async ({ store }) => {
    await reserve(store);
    await reserve(store, W, 9, "B");
    await expect(reserve(store, W, 9, "A", 1)).rejects.toThrow(AlreadyActive);
    expect((await store.activeFor(W)).map((row) => row.slot)).toEqual(["A", "B"]);
  });
});

test("uncertain blocks reserve", async () => {
  await withStore(async ({ store }) => {
    const execution = await reserve(store);
    await walk(store, execution.execution_id, ["creating"]);
    await store.finish(execution.execution_id, "uncertain", "?");
    await expect(reserve(store, W, 9, "A", 1)).rejects.toThrow(AlreadyActive);
    await store.finish(execution.execution_id, "cancelled", "confirmed");
    await reserve(store, W, 9, "A", 1);
  });
});

test("capacity enforced", async () => {
  await withStore(async ({ store }) => {
    await reserve(store, W, 2);
    await reserve(store, "o/r#2", 2);
    await expect(reserve(store, "o/r#3", 2)).rejects.toThrow(AtCapacity);
  });
});

test("duplicate dispatch key", async () => {
  await withStore(async ({ store }) => {
    const execution = await reserve(store);
    await store.finish(execution.execution_id, "failed", "x");
    await expect(reserve(store)).rejects.toThrow(DuplicateDispatch);
  });
});

test("accept persists everything", async () => {
  await withStore(async ({ store }) => {
    const execution = await reserve(store);
    await walk(store, execution.execution_id, ALL);
    const artifact = newArtifact(W, execution.execution_id, "spec", new TextEncoder().encode("hi"));
    await store.accept(
      execution.execution_id,
      receipt(execution.execution_id, execution.card_id, execution.generation),
      [artifact],
      [{ category: "x", score: 3, evidence: "ev" }],
      [{ operation_key: "k1", card_id: W, type: "comment", payload: { body: "x" } }],
      { ...must(await store.getCard(W)), cursor: { stage: "spec-review", attempt: 1 } },
      { model_effective: "m2", input_tokens: 5 },
    );
    expect(new TextDecoder().decode((await store.getArtifact(artifact.artifact_id)).data)).toBe("hi");
    expect((await store.receiptOf(execution.execution_id))?.receipt_id).toBe("r-1");
    expect(await store.scores(execution.execution_id)).toEqual([
      { category: "x", score: 3, evidence: "ev" } satisfies Score,
    ]);
    const done = await store.getExecution(execution.execution_id);
    expect(done.result_status).toBe("succeeded");
    expect(done.model_effective).toBe("m2");
    expect(done.input_tokens).toBe(5);
    expect((await store.dueOutbox())[0]?.operation_key).toBe("k1");
    expect((await store.getCard(W))?.cursor.stage).toBe("spec-review");
    expect(await store.active()).toEqual([]);
  });
});

test("accept is atomic", async () => {
  await withStore(async ({ store }) => {
    const execution = await reserve(store);
    await walk(store, execution.execution_id, ALL);
    const artifact = newArtifact(W, execution.execution_id, "spec", new TextEncoder().encode("hi"));
    await expect(
      store.accept(
        execution.execution_id,
        receipt(execution.execution_id, execution.card_id, execution.generation),
        [artifact],
        [
          { category: "x", score: 1, evidence: "e" },
          { category: "x", score: 2, evidence: "e" },
        ],
        [],
        null,
      ),
    ).rejects.toThrow();
    expect(await store.receiptOf(execution.execution_id)).toBeNull();
    expect(await store.dueOutbox()).toEqual([]);
    expect((await store.activeFor(W))[0]?.state).toBe("collecting");
    await expect(store.getArtifact(artifact.artifact_id)).rejects.toThrow(KeyError);
  });
});

test("accept stale generation", async () => {
  await withStore(async ({ store }) => {
    const execution = await reserve(store);
    await walk(store, execution.execution_id, ALL);
    await store.newGeneration(W, C1, "Spec", "stop");
    await expect(
      store.accept(
        execution.execution_id,
        receipt(execution.execution_id, execution.card_id, execution.generation),
        [],
        [],
        [],
        null,
      ),
    ).rejects.toThrow(StaleGeneration);
  });
});

test("artifacts are immutable", async () => {
  await withStore(async ({ store }) => {
    const artifact = newArtifact(W, null, "issue", new TextEncoder().encode("x"));
    await store.saveArtifact(artifact);
    await store.saveArtifact(artifact);
    await expect(
      store.q.run("UPDATE artifacts SET data = ? WHERE id = ?", new Uint8Array([0]), artifact.artifact_id),
    ).rejects.toThrow(/immutable/);
    await expect(store.q.run("DELETE FROM artifacts")).rejects.toThrow(/immutable/);
  });
});

function sel(phase: Phase, attempt = 1, generation = 1): SelectionRow {
  return {
    selection_id: `s-${phase}-${attempt}-${generation}`,
    card_id: W,
    generation,
    phase,
    attempt,
    winner_slot: "A",
    winner_execution_id: "e-x",
    rubric_sha256: "r".repeat(64),
    totals: { A: 90 },
    eligible: { A: true },
    reasons: { A: "" },
    tiebreak: null,
    feedback: {},
    created_at: 0,
    invalidated_at: null,
    exported_at: null,
    scores_exported_at: null,
  };
}

test("selections roundtrip and invalidation", async () => {
  await withStore(async ({ store }) => {
    for (const phase of PHASES) await store.recordSelection(sel(phase), [], must(await store.getCard(W)));
    expect((await store.winner(W, "Plan"))?.winner_slot).toBe("A");
    expect((await store.selection(W, 1, "Build", 1))?.totals).toEqual({ A: 90 });
    expect(await store.newGeneration(W, { stage: "plan", attempt: 1 }, "Plan", "restart")).toBe(2);
    expect(await store.winner(W, "Spec")).not.toBeNull();
    expect(await store.winner(W, "Plan")).toBeNull();
    expect(await store.winner(W, "Build")).toBeNull();
    await expect(store.recordSelection(sel("Plan", 2, 1), [], must(await store.getCard(W)))).rejects.toThrow(
      StaleGeneration,
    );
  });
});

test("a phase lists the executions and selections of every attempt", async () => {
  await withStore(async ({ store }) => {
    const execution = await reserve(store);
    for (const phase of PHASES) await store.recordSelection(sel(phase), [], must(await store.getCard(W)));
    expect((await store.phaseExecutions(W, 1, "Spec")).map((row) => row.execution_id)).toEqual([
      execution.execution_id,
    ]);
    expect(await store.phaseExecutions(W, 1, "Plan")).toEqual([]);
    expect((await store.phaseSelections(W, 1, "Spec")).map((row) => row.selection_id)).toEqual(["s-Spec-1-1"]);
    expect(await store.phaseSelections(W, 2, "Spec")).toEqual([]);
  });
});

test("a reservation keeps the configured profile", async () => {
  await withStore(async ({ store }) => {
    expect((await reserve(store)).profile).toBe("agents/analyst");
  });
});

test("usage detail is kept with the execution", async () => {
  await withStore(async ({ store }) => {
    const execution = await reserve(store);
    expect([execution.cache_read_input_tokens, execution.finish_reasons]).toEqual([0, []]);
    await store.annotate(execution.execution_id, {
      cache_read_input_tokens: 7,
      cache_write_input_tokens: 2,
      reasoning_output_tokens: 3,
      finish_reasons: JSON.stringify(["stop"]),
    });
    const row = await store.getExecution(execution.execution_id);
    expect([row.cache_read_input_tokens, row.cache_write_input_tokens, row.reasoning_output_tokens]).toEqual([7, 2, 3]);
    expect(row.finish_reasons).toEqual(["stop"]);
  });
});

test("metrics have their own export mark, and a resend clears it", async () => {
  await withStore(async ({ store }) => {
    const execution = await reserve(store);
    await store.finish(execution.execution_id, "failed", "x");
    await store.markExported([execution.execution_id], []);
    expect((await store.unmeasuredExecutions()).map((row) => row.execution_id)).toEqual([execution.execution_id]);
    await store.markMetricsExported([execution.execution_id], []);
    expect(await store.unmeasuredExecutions()).toEqual([]);
    await store.resetExport(W);
    expect(await store.unmeasuredExecutions()).toHaveLength(1);

    await store.recordSelection(sel("Spec"), [], must(await store.getCard(W)));
    expect((await store.unmeasuredSelections()).map((row) => row.selection_id)).toEqual(["s-Spec-1-1"]);
    await store.markMetricsExported([], ["s-Spec-1-1"]);
    expect(await store.unmeasuredSelections()).toEqual([]);
    await store.resetExport(W);
    expect(await store.unmeasuredSelections()).toHaveLength(1);
  });
});

test("turn events append once and skip deltas", async () => {
  await withStore(async ({ store }) => {
    const execution = await reserve(store);
    const end = await store.appendEvents(execution.execution_id, 0, [
      [10, "message", { a: 1 }],
      [20, "delta", { d: 1 }],
      [30, "final", { t: "x" }],
    ]);
    expect(end).toBe(30);
    expect((await store.turnEvents(execution.execution_id)).map((row) => row.kind)).toEqual(["message", "final"]);
    expect(await store.appendEvents(execution.execution_id, 0, [[10, "message", { a: 1 }]])).toBe(30);
    expect(await store.turnEvents(execution.execution_id)).toHaveLength(2);
    expect(await store.unexportedExecutions()).toEqual([]);
    await store.finish(execution.execution_id, "failed", "x");
    expect((await store.unexportedExecutions()).map((row) => row.execution_id)).toEqual([execution.execution_id]);
    await store.markExported([execution.execution_id], []);
    expect(await store.unexportedExecutions()).toEqual([]);
    expect((await store.getExecution(execution.execution_id)).exported_at).toBe(1000);
  });
});

test("illegal transition", async () => {
  await withStore(async ({ store }) => {
    const execution = await reserve(store);
    await expect(store.advance(execution.execution_id, "collecting")).rejects.toThrow(IllegalTransition);
    await store.finish(execution.execution_id, "failed", "x");
    await expect(store.advance(execution.execution_id, "creating")).rejects.toThrow(IllegalTransition);
  });
});

test("sandbox name is unique", async () => {
  await withStore(async ({ store }) => {
    const a = await reserve(store);
    const b = await reserve(store, "o/r#2");
    await store.advance(a.execution_id, "creating", { sandbox: "s" });
    await expect(store.advance(b.execution_id, "creating", { sandbox: "s" })).rejects.toThrow();
  });
});

test("event once", async () => {
  await withStore(async ({ store }) => {
    expect(await store.markEvent("comment", "9", W, "retry", "ok")).toBe(true);
    expect(await store.markEvent("comment", "9", W, "retry", "ok")).toBe(false);
    expect(await store.seenEvent("comment", "9")).toBe(true);
    expect(await store.seenEvent("comment", "8")).toBe(false);
  });
});

test("outbox operation key is unique and retries", async () => {
  await withStore(async ({ store, clock }) => {
    await store.enqueue([{ operation_key: "k", card_id: W, type: "comment", payload: { b: 1 } }]);
    await store.enqueue([{ operation_key: "k", card_id: W, type: "comment", payload: { b: 2 } }]);
    expect((await store.dueOutbox()).map((op) => op.payload)).toEqual([{ b: 1 }]);
    await store.outboxFailed("k", "boom", clock.t + 10);
    expect(await store.dueOutbox()).toEqual([]);
    clock.t += 11;
    expect((await store.dueOutbox())[0]?.operation_key).toBe("k");
    await store.outboxDone("k", "77");
    expect(await store.dueOutbox()).toEqual([]);
    expect(await store.hasPending(W, "comment")).toBe(false);
  });
});

test("reopen preserves state", async () => {
  await withStore(async ({ store, url, clock }) => {
    const execution = await reserve(store);
    await store.close();
    const again = new Store(new Db(url), () => clock.t);
    await again.migrate();
    expect((await again.activeFor(W))[0]?.execution_id).toBe(execution.execution_id);
    await again.close();
  });
});

test("second process lock is held", async () => {
  await withStore(async ({ store, url, clock }) => {
    const other = new Store(new Db(url), () => clock.t);
    await store.withLock(async () => {
      await expect(other.withLock(async () => undefined)).rejects.toThrow(LockHeld);
    });
    await other.withLock(async () => undefined);
    await other.close();
  });
});

test("a read-only connection refuses writes", async () => {
  await withStore(async ({ url }) => {
    const reader = await Store.openReadonly(url);
    await expect(reader.q.run("INSERT INTO metas(key, value) VALUES ('a', 'b')")).rejects.toThrow(/read-only/);
    const count = await reader.q.get<{ n: number }>("SELECT count(*)::int AS n FROM cards");
    expect(count?.n).toBe(3);
    await reader.close();
  });
}, 30_000);

test("card roundtrip", async () => {
  await withStore(async ({ store }) => {
    const current = await store.getCard(W);
    if (!current) throw new Error("missing work");
    expect(current.workflow).toBe("");
    const next = {
      ...current,
      workflow: "fast",
      feedback: ["a", "b"],
      allow_protected: ["x/**"],
      state: "blocked",
      reason: "r",
      scope: ["src/**"],
      candidate_sha: "c".repeat(40),
      pr_number: 7,
    };
    await store.upsertCard(next);
    const got = await store.getCard(W);
    expect({ ...got, updated_at: 0 }).toEqual({ ...next, updated_at: 0 });
    expect(await store.cards()).toHaveLength(3);
  });
});

test("quota is active until it expires", async () => {
  await withStore(async ({ store, clock }) => {
    await store.setQuota("codex", clock.t + 60, "usage limit");
    await store.setQuota("pi", clock.t - 1, "old");
    expect(Object.keys(await store.activeQuotas())).toEqual(["codex"]);
    expect((await store.activeQuotas()).codex?.reason).toBe("usage limit");
    await store.setQuota("codex", clock.t + 120, "again");
    expect((await store.activeQuotas()).codex?.until).toBe(clock.t + 120);
    clock.t += 200;
    expect(await store.activeQuotas()).toEqual({});
  });
});

test("a new database records instance and epoch once", async () => {
  await withStore(async ({ store }) => {
    const recorded = await store.meta();
    expect(recorded.instance).toBe("test");
    expect(recorded.epoch).toMatch(/^[0-9a-z]+$/);
    await store.migrate("test");
    expect(await store.meta()).toEqual(recorded);
  });
});

test("a database of another instance refuses to open", async () => {
  await withStore(async ({ store }) => {
    await expect(store.migrate("beta")).rejects.toThrow("state belongs to instance test, config says beta");
  });
});

test("migrate applies once", async () => {
  await withStore(async ({ store }) => {
    expect(await store.isMigrated()).toBe(true);
    const before = await store.q.get<{ n: number }>("SELECT count(*)::int AS n FROM schema_migrations");
    await store.migrate();
    const after = await store.q.get<{ n: number }>("SELECT count(*)::int AS n FROM schema_migrations");
    expect(after?.n).toBe(before?.n);
  });
});

const bare = (card_id: string, issue_number: number) =>
  newCard({ card_id, repo: "o/r", issue_number, mirror_item_id: null, cursor: C1 });

test("card keys come from the database and never repeat", async () => {
  await withStore(async ({ store }) => {
    const first = await store.newCardId();
    const second = await store.newCardId();
    expect(first).toMatch(/^P-\d+$/);
    expect(Number(second.slice(2))).toBe(Number(first.slice(2)) + 1);
  });
});

test("a card keeps its title and body, with or without an item on the mirror", async () => {
  await withStore(async ({ store }) => {
    await store.upsertCard({ ...bare("P-50", 50), title: "Add negate", body: "## Goal" });
    expect(await store.getCard("P-50")).toMatchObject({ title: "Add negate", body: "## Goal", mirror_item_id: null });
  });
});

test("one card for each issue, found by it", async () => {
  await withStore(async ({ store }) => {
    await store.upsertCard(bare("P-51", 51));
    expect((await store.cardByIssue("o/r", 51))?.card_id).toBe("P-51");
    expect(await store.cardByIssue("o/r", 52)).toBeNull();
    await expect(store.upsertCard(bare("P-52", 51))).rejects.toThrow();
  });
});

test("the bridge opens the state under the instance of its configuration, the one the install stamped", async () => {
  const database = await testDatabase();
  try {
    expect(await migrateStore(database.url, "patrol-mac")).toBeGreaterThan(0);
    const opened = await openStore(database.url, "patrol-mac");
    expect((await opened.meta()).instance).toBe("patrol-mac");
    await opened.close();
    await expect(openStore(database.url, "other")).rejects.toThrow("state belongs to instance patrol-mac");
  } finally {
    await database.drop();
  }
});
