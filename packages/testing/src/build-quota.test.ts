import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { ForgeUnavailable, PatchRejected } from "@omnipatrol/host";
import { step } from "./fakes/runtime.ts";
import { C, removeWorld, tempWorld, type World } from "./world.ts";

const QUOTA = "429 Too Many Requests";
const SHORT_QUOTA = "Usage limit. Try again at Jan 1st, 1970 12:00 AM.";
const INFRA = "Worker exited unexpectedly";

async function build(world: World) {
  return await world.store.round(C, 1, "build", 1);
}

async function reviews(world: World) {
  return await world.store.round(C, 1, "build-review", 1);
}

async function closures(world: World) {
  return await world.store.buildQuotaClosures(C, 1, 1);
}

function comment(world: World) {
  return world.comments().find((body) => body.startsWith("### Build · attempt 1/")) ?? "";
}

function requireValue<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("expected a value");
  return value;
}

test("a committed candidate advances to CI and review while its sibling is out of quota", async () => {
  const world = await tempWorld({ candidates: 2, script: { "build:B": [step({ exit_code: 1, error: QUOTA })] } });
  try {
    world.forge.check = { state: "pending", ids: [], failed: [] };
    await world.start();
    await world.until(async () => (await world.item())?.cursor.stage === "build-review", 30);
    const accepted = requireValue((await build(world)).find((row) => row.slot === "A"));
    const sha = requireValue(accepted.candidate_sha);
    const quota = requireValue((await world.store.activeQuotas()).opencode);
    expect(quota.until).toBeGreaterThan(world.clock.t);
    expect(await closures(world)).toMatchObject([
      {
        slot: "B",
        infra_retry: 1,
        reason: quota.reason,
        until: quota.until,
        delivery_execution_id: accepted.execution_id,
      },
    ]);
    expect(comment(world)).toContain("| B | producer | no delivery due to quota |");
    expect(comment(world)).toContain(quota.reason);
    await world.ticks(3);
    expect((await world.store.getExecution(accepted.execution_id)).checks_state).toBe("pending");
    expect(await reviews(world)).toEqual([]);
    expect(await world.store.selection(C, 1, "Build", 1)).toBeNull();
    expect(new Set(world.forge.checkedShas)).toEqual(new Set([sha]));

    world.forge.check = { state: "success", ids: ["check:1"], failed: [] };
    await world.until(async () => (await world.item())?.state === "ready");
    const producerIds = (await build(world)).map((row) => row.execution_id);
    const reviewIds = (await reviews(world)).map((row) => row.execution_id);
    const selected = requireValue(await world.store.selection(C, 1, "Build", 1));
    expect((await reviews(world)).map((row) => row.slot)).toEqual(["A"]);
    expect(selected.winner_slot).toBe("A");
    expect(Object.keys(selected.eligible)).toEqual(["A"]);
    expect(comment(world)).toContain("| B | producer | no delivery due to quota |");
    expect(comment(world)).toContain("— decided");
    expect(world.clock.t).toBeLessThan(quota.until);

    await world.ticks(3);
    expect((await build(world)).map((row) => row.execution_id)).toEqual(producerIds);
    expect((await reviews(world)).map((row) => row.execution_id)).toEqual(reviewIds);
    expect((await world.store.selection(C, 1, "Build", 1))?.selection_id).toBe(selected.selection_id);
    world.clock.t = quota.until;
    await world.ticks(3);
    expect((await build(world)).map((row) => row.execution_id)).toEqual(producerIds);
    expect((await reviews(world)).map((row) => row.execution_id)).toEqual(reviewIds);
    const valid = (await world.store.phaseSelections(C, 1, "Build")).filter(
      (row) => row.attempt === 1 && row.invalidated_at == null,
    );
    expect(valid.map((row) => row.selection_id)).toEqual([selected.selection_id]);
  } finally {
    await removeWorld(world);
  }
});

test("an accepted result with a rejected patch leaves its sibling waiting for quota", async () => {
  const world = await tempWorld({ candidates: 2, script: { "build:B": [step({ exit_code: 1, error: QUOTA })] } });
  try {
    world.pub.failNext("push", new PatchRejected("patch could not apply"));
    await world.start();
    await world.until(() => comment(world).includes("| B | producer | waiting for quota |"));
    await world.ticks(2);
    expect((await build(world)).find((row) => row.slot === "A")).toMatchObject({
      state: "accepted",
      result_status: "succeeded",
      candidate_sha: null,
    });
    expect(await closures(world)).toEqual([]);
    expect(await world.item()).toMatchObject({ state: "running", cursor: { stage: "build", attempt: 1 } });
    expect(comment(world)).toContain("— waiting for quota");
    expect(world.forge.checkedShas).toEqual([]);
    expect(await reviews(world)).toEqual([]);
  } finally {
    await removeWorld(world);
  }
});

test("an expired quota leaves its slot closed while another candidate is still running", async () => {
  const world = await tempWorld({
    candidates: 3,
    script: { "build:B": [step({ exit_code: 1, error: SHORT_QUOTA })], "build:C": [step({ polls: 5 })] },
  });
  try {
    await world.start();
    await world.until(async () => (await closures(world)).length > 0);
    const closure = requireValue((await closures(world))[0]);
    expect(closure.slot).toBe("B");
    expect((await build(world)).find((row) => row.slot === "C")?.state).toBe("running");
    const before = (await build(world)).map((row) => row.execution_id);
    world.clock.t = closure.until;
    await world.ticks();
    expect((await build(world)).find((row) => row.slot === "C")?.state).toBe("running");
    expect((await build(world)).map((row) => row.execution_id)).toEqual(before);
    expect(await closures(world)).toEqual([closure]);
    expect(world.forge.checkedShas).toEqual([]);
    expect(await reviews(world)).toEqual([]);
    expect(await world.store.selection(C, 1, "Build", 1)).toBeNull();

    await world.until(async () => (await world.item())?.state === "ready");
    expect((await reviews(world)).map((row) => row.slot).sort()).toEqual(["A", "C"]);
    expect(new Set(world.forge.checkedShas)).toEqual(
      new Set((await build(world)).flatMap((row) => row.candidate_sha ?? [])),
    );
    expect((await build(world)).map((row) => row.execution_id)).toEqual(before);
  } finally {
    await removeWorld(world);
  }
});

test("a sibling with an ordinary failure outside quota still dispatches its infrastructure retry", async () => {
  const world = await tempWorld({
    candidates: 3,
    max_infra_retries: 1,
    script: {
      "build:B": [step({ exit_code: 1, error: QUOTA })],
      "build:C": [step({ exit_code: 1, error: INFRA }), step()],
    },
  });
  try {
    await world.start();
    await world.until(async () => (await world.item())?.state === "ready");
    expect((await closures(world)).map((row) => row.slot)).toEqual(["B"]);
    expect((await build(world)).filter((row) => row.slot === "C")).toMatchObject([
      { infra_retry: 0, state: "failed", reason: INFRA },
      { infra_retry: 1, state: "accepted", result_status: "succeeded" },
    ]);
    expect((await reviews(world)).map((row) => row.slot).sort()).toEqual(["A", "C"]);
  } finally {
    await removeWorld(world);
  }
});

test("a quota on the harness closes a pending infrastructure retry without changing its failure", async () => {
  const world = await tempWorld({
    candidates: 2,
    max_infra_retries: 1,
    script: { "build:B": [step({ exit_code: 1, error: INFRA })] },
  });
  try {
    await world.start();
    await world.until(() => world.rt.turnsOf("build").length === 2);
    world.rec.draining = true;
    await world.until(async () => (await build(world)).some((row) => row.slot === "B" && row.state === "failed"));
    await world.store.setQuota("opencode", world.clock.t + 3600, QUOTA);
    world.rec.draining = false;
    await world.until(async () => (await world.item())?.state === "ready");
    expect(await closures(world)).toMatchObject([{ slot: "B", infra_retry: 1, reason: QUOTA }]);
    expect((await build(world)).filter((row) => row.slot === "B")).toMatchObject([
      { infra_retry: 0, state: "failed", reason: INFRA },
    ]);
    expect((await reviews(world)).map((row) => row.slot)).toEqual(["A"]);
  } finally {
    await removeWorld(world);
  }
});

test("a profile change blocks the Build before it can close a quota-held sibling", async () => {
  const world = await tempWorld({
    candidates: 2,
    script: { "build:B": [step({ polls: 1, exit_code: 1, error: QUOTA })] },
  });
  try {
    await world.start();
    await world.until(async () => (await build(world)).some((row) => row.slot === "A" && row.state === "accepted"));
    expect((await build(world)).find((row) => row.slot === "B")?.state).toBe("running");
    appendFileSync(join(world.tmp, "plugins/patrol-workflow/skills/implementation/SKILL.md"), "\nProfile changed.\n");
    await world.until(async () => (await world.item())?.state === "blocked");
    expect((await world.item())?.reason).toContain("the profile for build candidate A changed");
    expect((await world.store.activeQuotas()).opencode?.reason).toBe(QUOTA);
    expect(await closures(world)).toEqual([]);
    expect(await reviews(world)).toEqual([]);
  } finally {
    await removeWorld(world);
  }
});

test("a lone Build candidate waits through quota and dispatches the same retry at expiry", async () => {
  const world = await tempWorld({
    max_infra_retries: 0,
    script: { build: [step({ exit_code: 1, error: QUOTA }), step()] },
  });
  try {
    await world.start();
    await world.until(() => comment(world).includes("| A | producer | waiting for quota |"));
    const first = requireValue((await build(world))[0]);
    const quota = requireValue((await world.store.activeQuotas()).claude);
    await world.ticks(4);
    expect((await build(world)).map((row) => row.execution_id)).toEqual([first.execution_id]);
    expect(await world.item()).toMatchObject({
      generation: 1,
      state: "running",
      cursor: { stage: "build", attempt: 1 },
    });
    expect(comment(world)).toContain("— waiting for quota");
    expect(comment(world)).toContain(quota.reason);
    const shown = requireValue(comment(world).match(/Until (\S+) ·/)?.[1]);
    expect(Date.parse(shown) / 1000).toBe(quota.until);
    expect(await closures(world)).toEqual([]);

    world.clock.t = quota.until - 30;
    await world.ticks();
    expect(world.clock.t).toBe(quota.until);
    expect(await build(world)).toMatchObject([{ state: "failed", infra_retry: 0 }, { infra_retry: 1 }]);
    await world.until(async () => (await world.item())?.state === "ready");
    expect((await build(world))[1]).toMatchObject({ state: "accepted", result_status: "succeeded" });
    expect((await reviews(world)).map((row) => row.slot)).toEqual(["A"]);
  } finally {
    await removeWorld(world);
  }
});

test("a failed wait comment is superseded when an ordinary retry becomes dispatchable again", async () => {
  const world = await tempWorld({
    candidates: 2,
    max_infra_retries: 1,
    script: { "build:A": [step({ status: "blocked" })], "build:B": [step({ exit_code: 1, error: INFRA }), step()] },
  });
  try {
    await world.start();
    await world.until(() => world.rt.turnsOf("build").length === 2);
    world.rec.draining = true;
    const b = async () => (await build(world)).filter((row) => row.slot === "B");
    await world.until(
      async () =>
        (await b())[0]?.state === "failed" && (await build(world)).some((row) => row.result_status === "blocked"),
    );
    const before = comment(world);
    expect(before).toContain(INFRA);
    const until = world.clock.t + 300;
    const secret = `sk-${"synthetic".repeat(3)}`;
    await world.store.setQuota(
      "opencode",
      until,
      `opencode model-opencode ${secret} needs capacity ${"<!--".repeat(80)}`,
    );
    world.forge.failNext("upsert_comment", new ForgeUnavailable("acknowledgement lost", until + 120), true);
    await world.ticks();
    const waiting = comment(world);
    expect(waiting).toContain("— waiting for quota");
    expect(waiting).toContain("| B | producer | waiting for quota |");
    expect(waiting).toContain("[omitted] [omitted] [redacted] needs capacity");
    expect(waiting).not.toContain(secret);
    expect(waiting).not.toContain("opencode");
    expect(waiting).toContain(new Date(until * 1000).toISOString().replace(".000Z", "+00:00"));
    const pending = await buildCommentOps(world);
    expect(pending).toHaveLength(1);
    await world.ticks();
    expect(await buildCommentOps(world)).toEqual(pending);
    expect(await b()).toMatchObject([{ state: "failed", infra_retry: 0, reason: INFRA }]);
    expect(await closures(world)).toEqual([]);

    world.clock.t = until - 30;
    await world.ticks();
    expect(await b()).toHaveLength(1);
    expect(comment(world)).toBe(before);
    expect(await buildCommentOps(world)).toEqual([]);
    await world.ticks(5);
    expect(comment(world)).toBe(before);
    world.rec.draining = false;
    await world.until(async () => (await world.item())?.state === "ready");
    expect(await b()).toHaveLength(2);
  } finally {
    await removeWorld(world);
  }
});

async function buildCommentOps(world: World) {
  return await world.store.q.all(
    `SELECT operation_key FROM outboxes WHERE state = 'pending' AND type = 'comment'
     AND payload->>'marker' LIKE '%:Build:a1"%'`,
  );
}
