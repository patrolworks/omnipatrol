import { expect, test } from "bun:test";
import { gate, openProposals } from "../../host/src/improve/gate.ts";
import { fingerprint } from "../../host/src/improve/result.ts";
import { enqueueImprove } from "../../host/src/improve/runs.ts";
import { runCommand } from "../../host/src/reconcile/operator.ts";
import { flush } from "../../host/src/reconcile/outbox.ts";
import { applyRequests } from "../../host/src/reconcile/requests.ts";
import { improveRunOf, setImproveRun } from "../../host/src/store/improve.ts";
import { createNativeIssue, nativeIssue } from "../../host/src/store/native-issues.ts";
import { removeWorld, tempWorld } from "./world.ts";

test("discard closes the remote issue with a comment, using its remote number", async () => {
  const world = await tempWorld();
  try {
    const card = await createNativeIssue(world.store, "o/r", "Proposal", "body", "https://github.com/o/r");
    await world.store.q.run("UPDATE cards SET origin = 'proposal' WHERE id = ?", card.card_id);
    await world.store.q.run(
      "UPDATE native_issues SET remote_number = 123, remote_url = ? WHERE card_id = ?",
      "https://github.com/o/r/issues/123",
      card.card_id,
    );
    await world.store.q.run(
      "UPDATE outboxes SET state = 'done' WHERE card_id = ? AND type = 'create_issue'",
      card.card_id,
    );
    const issue = world.forge.add(123);
    const proposal = await world.store.getCard(card.card_id);
    if (!proposal) throw new Error("missing card");
    expect(
      await runCommand(
        world.rec,
        proposal,
        { kind: "discard", arg: "already covered" },
        { source: "console", ref: "r1" },
      ),
    ).toBe("discarded");
    await flush(world.rec, []);
    expect(issue.state).toBe("CLOSED");
    expect(issue.closeReason).toBe("not_planned");
    expect(issue.comments.some((comment) => comment.body.includes("already covered"))).toBe(true);
    await world.ticks();
    expect((await world.store.getCard(card.card_id))?.state).toBe("discarded");
  } finally {
    await removeWorld(world);
  }
});

test("discard refuses non-proposals and proposals already in Spec", async () => {
  const world = await tempWorld();
  try {
    const card = await createNativeIssue(world.store, "o/r", "Card", "body", null);
    const discard = async () => {
      const current = await world.store.getCard(card.card_id);
      if (!current) throw new Error("missing card");
      return runCommand(world.rec, current, { kind: "discard", arg: null }, { source: "console", ref: "r1" });
    };
    expect(await discard()).toBe("ignored");
    await world.store.q.run("UPDATE cards SET origin = 'proposal', accepted_stage = 'Spec' WHERE id = ?", card.card_id);
    expect(await discard()).toBe("ignored");
  } finally {
    await removeWorld(world);
  }
});

test("discard remembers the reason and fingerprint and frees the proposal slot", async () => {
  const world = await tempWorld({
    repos: { "o/r": { improve: { agent: "patrol-workflow:scout", harness: "claude", model: "m" } } },
  });
  try {
    const card = await createNativeIssue(world.store, "o/r", "Proposal", "body", null);
    const fp = fingerprint("tests", "src/retry.ts");
    await world.store.q.run(
      "UPDATE cards SET origin = 'proposal', proposal_fingerprint = ? WHERE id = ?",
      fp,
      card.card_id,
    );
    const proposal = await world.store.getCard(card.card_id);
    if (!proposal) throw new Error("missing card");
    expect(
      await runCommand(
        world.rec,
        proposal,
        { kind: "discard", arg: "already covered" },
        { source: "console", ref: "r1" },
      ),
    ).toBe("discarded");
    expect(await world.store.getCard(card.card_id)).toMatchObject({ state: "discarded", reason: "already covered" });
    expect(await world.store.q.get("SELECT proposal_fingerprint FROM cards WHERE id = ?", card.card_id)).toEqual({
      proposal_fingerprint: fp,
    });
    expect(await openProposals(world.rec, "o/r")).toBe(0);
    const runId = await enqueueImprove(world.rec, {
      repo: "o/r",
      requestedBy: "alice",
      source: "cli",
      sourceRef: "test",
      focus: null,
    });
    expect(runId).not.toBeNull();
    await setImproveRun(world.store, runId as number, { base_sha: "a".repeat(40) });
    const run = await improveRunOf(world.store, runId as number);
    if (!run) throw new Error("missing improve run");
    const duplicate = { category: "tests", target: "src/retry.ts", evidence: [] };
    expect(await gate(world.rec, run, duplicate as never, [])).toEqual({
      ok: false,
      reason: `duplicate of ${card.card_id} (discarded)`,
    });
    const different = { category: "tests", target: "src/other.ts", evidence: [] };
    expect(await gate(world.rec, run, different as never, [])).toEqual({ ok: true });
    const latest = await world.store.getCard(card.card_id);
    if (!latest) throw new Error("missing card");
    expect(await runCommand(world.rec, latest, { kind: "start", arg: null }, { source: "console", ref: "r2" })).toBe(
      "ignored",
    );
  } finally {
    await removeWorld(world);
  }
});

test("discard handles duplicate requests and blocks start through applyRequests", async () => {
  const world = await tempWorld();
  try {
    const card = await createNativeIssue(world.store, "o/r", "Proposal", "body", null);
    await world.store.q.run("UPDATE cards SET origin = 'proposal' WHERE id = ?", card.card_id);
    const first = await world.store.addRequest(
      { kind: "discard", repo: card.repo, issue_number: card.issue_number, source: "console" },
      "not needed",
    );
    await applyRequests(world.rec, [], new Set());
    const second = await world.store.addRequest(
      { kind: "discard", repo: card.repo, issue_number: card.issue_number, source: "console" },
      "not needed",
    );
    const startReq = await world.store.addRequest(
      { kind: "start", repo: card.repo, issue_number: card.issue_number, source: "console" },
      null,
    );
    await applyRequests(world.rec, [], new Set());
    const row = async (id: number) =>
      (await world.store.q.get("SELECT outcome FROM board_requests WHERE id = ?", id)) as { outcome: string };
    expect((await row(first)).outcome).toBe("discarded");
    expect((await row(second)).outcome).toBe("ignored: duplicate");
    expect((await row(startReq)).outcome).toStartWith("nothing to start:");
  } finally {
    await removeWorld(world);
  }
});

test("discard recovers and closes an attempted native create_issue instead of stranding the remote issue", async () => {
  const world = await tempWorld();
  try {
    const card = await createNativeIssue(world.store, "o/r", "Proposal", "body", "https://github.com/o/r");
    await world.store.q.run("UPDATE cards SET origin = 'proposal' WHERE id = ?", card.card_id);
    const issue = world.forge.add(77, { status: null });
    Object.assign(world.forge, {
      ensureIssue: async () => ({ number: 77, url: "https://github.com/o/r/issues/77" }),
    });
    // Simulate a previous attempt that failed after ensureIssue created #77 remotely before bindIssue persisted.
    await world.store.outboxFailed(`create-issue:${card.card_id}`, "502", world.store.now() - 1);
    const current = await world.store.getCard(card.card_id);
    if (!current) throw new Error("missing card");
    expect(
      await runCommand(world.rec, current, { kind: "discard", arg: "orphan check" }, { source: "console", ref: "r1" }),
    ).toBe("discarded");
    await flush(world.rec, []);
    await flush(world.rec, []);
    expect((await nativeIssue(world.store, card.card_id))?.remote_number).toBe(77);
    expect(issue.state).toBe("CLOSED");
    expect(issue.closeReason).toBe("not_planned");
    expect(issue.comments.some((comment) => comment.body.includes("orphan check"))).toBe(true);
    expect(world.forge.status_log).toEqual([]);
  } finally {
    await removeWorld(world);
  }
});

test("discard does not create an issue after the pending proposal is discarded", async () => {
  const world = await tempWorld();
  try {
    const card = await createNativeIssue(world.store, "o/r", "Proposal", "body", "https://github.com/o/r");
    await world.store.q.run("UPDATE cards SET origin = 'proposal' WHERE id = ?", card.card_id);
    const current = await world.store.getCard(card.card_id);
    if (!current) throw new Error("missing card");
    expect(await runCommand(world.rec, current, { kind: "discard", arg: null }, { source: "console", ref: "r1" })).toBe(
      "discarded",
    );
    await flush(world.rec, []);
    expect(world.forge.issues.size).toBe(0);
  } finally {
    await removeWorld(world);
  }
});
