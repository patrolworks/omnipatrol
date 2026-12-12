import { expect, test } from "bun:test";
import { checkPersonas, type Store } from "@omnipatrol/host";
import { enqueueImprove, improveTick, weeklyImprove } from "../../host/src/improve/runs.ts";
import { improveRunOf, improveRunsOf, setImproveRun } from "../../host/src/store/improve.ts";
import { K, removeWorld, tempWorld } from "./world.ts";

const IMPROVE = { agent: "patrol-workflow:developer", harness: "claude", model: "m" } as const;

function world(extra: Record<string, unknown> = {}) {
  return tempWorld({ repos: { "o/r": { improve: { ...IMPROVE, ...extra } } } });
}

async function outcomes(store: Store): Promise<unknown[]> {
  return await store.q.all("SELECT outcome FROM events WHERE event_type = 'improve' ORDER BY id");
}

test("a /improve comment by a writer queues one run and answers in place", async () => {
  const w = await world();
  try {
    await w.ready();
    const done: number[] = [];
    w.rec.improveRunner = async (_bridge, run) => {
      done.push(run.id);
      await setImproveRun(w.store, run.id, { state: "done", outcome: "proposal" });
    };
    w.forge.say(K, "/improve flaky test");
    await w.ticks();
    await w.until(() => done.length === 1);
    const runs = await improveRunsOf(w.store, "o/r");
    expect(runs.map((run) => run.state)).toEqual(["done"]);
    expect(runs[0]?.focus).toBe("flaky test");
    expect(w.comments().join("\n")).toContain("Improve queued.");
  } finally {
    await removeWorld(w);
  }
});

test("a /improve by someone without write permission is unauthorized and never runs", async () => {
  const w = await world();
  try {
    await w.ready();
    w.forge.say(K, "/improve", "mallory");
    await w.ticks();
    expect(await improveRunsOf(w.store, "o/r")).toEqual([]);
    expect(await outcomes(w.store)).toEqual([{ outcome: "unauthorized" }]);
  } finally {
    await removeWorld(w);
  }
});

test("the same comment seen twice queues once", async () => {
  const w = await world();
  try {
    await w.ready();
    w.rec.improveRunner = async () => {};
    w.forge.say(K, "/improve");
    await w.ticks(2);
    expect(await improveRunsOf(w.store, "o/r")).toHaveLength(1);
  } finally {
    await removeWorld(w);
  }
});

test("two requests on one repository run one after the other", async () => {
  const w = await world();
  try {
    await w.ready();
    const started: number[] = [];
    let finish: (() => void) | null = null;
    w.rec.improveRunner = async (_bridge, run) => {
      started.push(run.id);
      await new Promise<void>((resolve) => {
        finish = () => {
          void setImproveRun(w.store, run.id, { state: "done" }).then(() => resolve());
        };
      });
    };
    w.forge.say(K, "/improve one");
    await w.ticks(2);
    expect(started).toEqual([1]);
    w.forge.say(K, "/improve two");
    await w.ticks(2);
    expect(started).toEqual([1]);
    expect((await improveRunsOf(w.store, "o/r")).map((run) => run.state)).toEqual(["running", "queued"]);
    (finish as (() => void) | null)?.();
    await Bun.sleep(10);
    await w.ticks();
    expect(started).toEqual([1, 2]);
  } finally {
    await removeWorld(w);
  }
});

test("a restart puts a running request back once, then fails it", async () => {
  const w = await world();
  try {
    await w.ready();
    w.rec.improveRunner = async () => {};
    const id = (await enqueueImprove(w.rec, {
      repo: "o/r",
      requestedBy: "alice",
      source: "cli",
      sourceRef: "cli:1",
      focus: null,
    })) as number;
    await setImproveRun(w.store, id, { state: "running" });
    w.clock.t += 400;
    await improveTick(w.rec);
    expect((await improveRunOf(w.store, id))?.restarts).toBe(1);
    expect((await improveRunOf(w.store, id))?.state).toBe("running");
    await setImproveRun(w.store, id, { state: "running", execution_id: null });
    w.clock.t += 400;
    await improveTick(w.rec);
    expect((await improveRunOf(w.store, id))?.state).toBe("failed");
    expect((await improveRunOf(w.store, id))?.reason).toBe("interrupted twice");
  } finally {
    await removeWorld(w);
  }
});

test("a repository without improve answers disabled", async () => {
  const w = await tempWorld();
  try {
    await w.ready();
    w.forge.say(K, "/improve");
    await w.ticks();
    expect(w.comments().join("\n")).toContain("Improve is not configured for this repository.");
    expect(await improveRunsOf(w.store, "o/r")).toEqual([]);
    expect(await outcomes(w.store)).toEqual([{ outcome: "disabled" }]);
  } finally {
    await removeWorld(w);
  }
});

test("weekly schedules only when the last request is older than 7 days", async () => {
  const w = await world({ schedule: "weekly" });
  try {
    await w.ready();
    // The ticks of `ready` already asked this week; a second look in the same week asks nothing.
    expect(await improveRunsOf(w.store, "o/r")).toHaveLength(1);
    expect(await weeklyImprove(w.rec)).toHaveLength(0);
    expect(await weeklyImprove(w.rec)).toHaveLength(0);
    w.clock.t += 8 * 86_400;
    expect(await weeklyImprove(w.rec)).toHaveLength(1);
    expect((await improveRunsOf(w.store, "o/r")).map((run) => run.source)).toEqual(["schedule", "schedule"]);
  } finally {
    await removeWorld(w);
  }
});

test("max_open outside 1..5 is refused", async () => {
  for (const value of [0, 6]) {
    await expect(world({ max_open: value })).rejects.toThrow(/max_open/);
  }
});

test("improve.agent must resolve to a persona", async () => {
  const w = await world({ agent: "patrol-workflow:nobody" });
  try {
    expect(() => checkPersonas(w.config)).toThrow(/unknown agent/);
  } finally {
    await removeWorld(w);
  }
});
