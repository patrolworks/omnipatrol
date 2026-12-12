import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchCommits } from "../../host/src/git/fetch-commits.ts";
import { countLines, gate, openProposals } from "../../host/src/improve/gate.ts";
import { statsInput } from "../../host/src/improve/inputs.ts";
import { publishProposal } from "../../host/src/improve/publish.ts";
import { fingerprint } from "../../host/src/improve/result.ts";
import { enqueueImprove } from "../../host/src/improve/runs.ts";
import { proposalStats } from "../../host/src/stats.ts";
import { date } from "../../host/src/store/db.ts";
import { improveRunOf, setImproveRun } from "../../host/src/store/improve.ts";
import { createNativeIssue, nativeIssue } from "../../host/src/store/native-issues.ts";
import { removeWorld, tempWorld, type World } from "./world.ts";

const SHA = "a".repeat(40);
const encode = (text: string) => new TextEncoder().encode(text);
const IMPROVE = { agent: "patrol-workflow:scout", harness: "claude", model: "m" } as const;

const proposal = (extra: Record<string, unknown> = {}) => ({
  title: "Test the retry path",
  category: "tests",
  target: "src/retry.ts",
  problem: "The retry path has no test.",
  change: "Add one test for the retry path.",
  acceptance: ["The retry path is covered."],
  size: "S",
  risk: "Little.",
  evidence: [{ kind: "file", ref: "src/x.ts:999", note: "shows it" }],
  skills_used: [],
  ...extra,
});

function w(extra: Record<string, unknown> = {}) {
  return tempWorld({ repos: { "o/r": { improve: { ...IMPROVE, ...extra } } } });
}

async function runOf(world: World, ready = true): Promise<NonNullable<Awaited<ReturnType<typeof improveRunOf>>>> {
  if (ready) await world.ready();
  const id = (await enqueueImprove(world.rec, {
    repo: "o/r",
    requestedBy: "alice",
    source: "cli",
    sourceRef: `cli:${Math.random()}`,
    focus: null,
  })) as number;
  await setImproveRun(world.store, id, { base_sha: SHA });
  const run = await improveRunOf(world.store, id);
  if (!run) throw new Error("missing improve run");
  return run;
}

const probe = (exists: (path: string) => boolean, lines: number) => async () => ({ exists, lines: () => lines });
const files = [
  ["memory.md", encode("- d-1: lesson")],
  ["stats.md", encode("- stage.build.failure_rate: 1/2")],
] as [string, Uint8Array][];

test("a line beyond the end of the file is refused with the exact reason", async () => {
  const world = await w();
  try {
    const run = await runOf(world);
    const answer = await gate(
      world.rec,
      run,
      proposal() as never,
      files,
      probe((p) => p === "src/x.ts", 40),
    );
    expect(answer).toEqual({ ok: false, reason: "evidence file src/x.ts:999 does not exist at aaaaaaa" });
  } finally {
    await removeWorld(world);
  }
});

test("without a probe, the evidence is checked in a real checkout of the base commit", async () => {
  const world = await w();
  const source = mkdtempSync(join(tmpdir(), "gate-source-"));
  try {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", source, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
        encoding: "utf8",
      }).trim();
    execFileSync("git", ["init", "-q", "-b", "main", source]);
    writeFileSync(join(source, "AGENTS.md"), "one\ntwo\nthree\n");
    git("add", ".");
    git("commit", "-qm", "base");
    git("config", "uploadpack.allowReachableSHA1InWant", "true");
    const base = git("rev-parse", "HEAD");
    const run = { ...(await runOf(world)), base_sha: base };
    const bridge = {
      ...world.rec,
      code: {
        fetchCommits: (_repo: string, shas: readonly string[], dir: string) =>
          fetchCommits({ url: source, username: "", token: "", shas, dir }),
      },
    } as unknown as typeof world.rec;
    const evidence = (ref: string) => proposal({ evidence: [{ kind: "file", ref, note: "n" }] });
    expect(await gate(bridge, run, evidence("AGENTS.md:3") as never, files as never)).toEqual({ ok: true });
    expect(await gate(bridge, run, evidence("AGENTS.md:4") as never, files as never)).toEqual({
      ok: false,
      reason: `evidence file AGENTS.md:4 does not exist at ${base.slice(0, 7)}`,
    });
    expect((await gate(bridge, run, evidence("nope.md:1") as never, files as never)).ok).toBe(false);
  } finally {
    rmSync(source, { recursive: true, force: true });
    await removeWorld(world);
  }
});

test("a memory id not in memory.md is refused", async () => {
  const world = await w();
  try {
    const run = await runOf(world);
    const answer = await gate(
      world.rec,
      run,
      proposal({ evidence: [{ kind: "memory", ref: "d-9", note: "lesson" }] }) as never,
      files,
      probe(() => true, 40),
    );
    expect(answer).toEqual({ ok: false, reason: "evidence memory d-9 was not in memory.md" });
  } finally {
    await removeWorld(world);
  }
});

test("a metric id not in stats.md is refused", async () => {
  const world = await w();
  try {
    const run = await runOf(world);
    const answer = await gate(
      world.rec,
      run,
      proposal({ evidence: [{ kind: "metric", ref: "stage.plan.failure_rate", note: "x" }] }) as never,
      files,
      probe(() => true, 40),
    );
    expect(answer).toEqual({ ok: false, reason: "evidence metric stage.plan.failure_rate was not in stats.md" });
  } finally {
    await removeWorld(world);
  }
});

test("a fingerprint equal to a cancelled proposal is refused as duplicate", async () => {
  const world = await w();
  try {
    const run = await runOf(world);
    const card = await createNativeIssue(world.store, "o/r", "Old", "old", null);
    await world.store.q.run(
      "UPDATE cards SET origin = 'proposal', proposal_fingerprint = ?, state = 'cancelled' WHERE id = ?",
      fingerprint("tests", "src/retry.ts"),
      card.card_id,
    );
    const answer = await gate(
      world.rec,
      run,
      proposal({ evidence: [{ kind: "memory", ref: "d-1", note: "x" }] }) as never,
      files,
      probe(() => true, 40),
    );
    expect(answer).toEqual({ ok: false, reason: `duplicate of ${card.card_id} (cancelled)` });
  } finally {
    await removeWorld(world);
  }
});

test("fingerprints differing only in case or ./ are the same", async () => {
  const world = await w();
  try {
    const run = await runOf(world);
    const card = await createNativeIssue(world.store, "o/r", "Old", "old", null);
    await world.store.q.run(
      "UPDATE cards SET origin = 'proposal', proposal_fingerprint = ? WHERE id = ?",
      fingerprint("tests", "src/retry.ts"),
      card.card_id,
    );
    const answer = await gate(
      world.rec,
      run,
      proposal({ target: "./Src/Retry.ts", evidence: [{ kind: "memory", ref: "d-1", note: "x" }] }) as never,
      files,
      probe(() => true, 40),
    );
    expect(answer).toEqual({ ok: false, reason: `duplicate of ${card.card_id} (idle)` });
  } finally {
    await removeWorld(world);
  }
});

test("max_open counts proposals not done or cancelled", async () => {
  const world = await w({ max_open: 1 });
  try {
    const run = await runOf(world);
    for (const state of ["idle", "done", "cancelled"])
      await createNativeIssue(world.store, "o/r", `Card ${state}`, "body", null);
    const cards = (await world.store.q.all("SELECT id AS card_id FROM cards ORDER BY id")) as { card_id: string }[];
    await world.store.q.run(
      "UPDATE cards SET origin = 'proposal', proposal_fingerprint = ? WHERE id = ?",
      fingerprint("docs", "readme"),
      cards[0]?.card_id,
    );
    await world.store.q.run("UPDATE cards SET origin = 'proposal', state = 'done' WHERE id = ?", cards[1]?.card_id);
    await world.store.q.run(
      "UPDATE cards SET origin = 'proposal', state = 'cancelled' WHERE id = ?",
      cards[2]?.card_id,
    );
    expect(await openProposals(world.rec, "o/r")).toBe(1);
    const answer = await gate(
      world.rec,
      run,
      proposal({ evidence: [{ kind: "memory", ref: "d-1", note: "x" }] }) as never,
      files,
      probe(() => true, 40),
    );
    expect(answer).toEqual({ ok: false, reason: "1 proposals already open (max_open 1)" });
  } finally {
    await removeWorld(world);
  }
});

test("an accepted proposal becomes a Backlog card with origin proposal and the label", async () => {
  const world = await w();
  try {
    const run = await runOf(world);
    const cardId = await publishProposal(world.rec, run, proposal() as never);
    const row = (await world.store.q.get(
      "SELECT origin, proposal_fingerprint, accepted_stage, body FROM cards WHERE id = ?",
      cardId,
    )) as { origin: string; proposal_fingerprint: string; accepted_stage: string; body: string };
    expect(row.origin).toBe("proposal");
    expect(row.proposal_fingerprint).toBe(fingerprint("tests", "src/retry.ts"));
    expect(row.accepted_stage).toBe("Backlog");
    expect(row.body).toContain("## Evidence");
    world.rec.improveRunner = async () => {};
    const ensured: [string, string, string, string][] = [];
    Object.assign(world.forge, {
      ensureIssue: async (repo: string, title: string, body: string, marker: string) => {
        ensured.push([repo, title, body, marker]);
        const number = world.forge.issues.size + 100;
        world.forge.issues.set(`${repo}#${number}`, {
          number,
          repo,
          title,
          body,
          state: "OPEN",
          labels: [],
          comments: [],
          updated_at: new Date().toISOString(),
        } as never);
        return { number, url: `https://github.com/${repo}/issues/${number}` };
      },
    });
    await world.ticks(2);
    const number = (await nativeIssue(world.store, cardId))?.remote_number;
    expect(number).toBeTruthy();
    expect(world.forge.addedLabels).toContainEqual(["o/r", number as number, "patrol:proposal"]);
  } finally {
    await removeWorld(world);
  }
});

test("a harness name in the proposal text is redacted in the issue", async () => {
  const world = await w();
  try {
    const run = await runOf(world);
    const cardId = await publishProposal(
      world.rec,
      run,
      proposal({
        problem: "The claude run shows it.",
        evidence: [{ kind: "memory", ref: "d-1", note: "claude" }],
      }) as never,
    );
    const row = (await world.store.q.get("SELECT body FROM cards WHERE id = ?", cardId)) as { body: string };
    expect(row.body).toContain("[omitted]");
    expect(row.body).not.toContain("claude");
  } finally {
    await removeWorld(world);
  }
});

test("on the local backend the evidence is path:line, not a link", async () => {
  const world = await tempWorld({
    repos: {
      "o/r": {
        backend: { kind: "local", path: "work", branch: "main", checks: {} },
        improve: { ...IMPROVE },
      },
    },
  });
  try {
    const run = await runOf(world, false);
    const cardId = await publishProposal(
      world.rec,
      run,
      proposal({ evidence: [{ kind: "file", ref: "src/x.ts:1", note: "x" }] }) as never,
    );
    const row = (await world.store.q.get("SELECT body FROM cards WHERE id = ?", cardId)) as { body: string };
    expect(row.body).toContain("`src/x.ts:1`");
    expect(row.body).not.toContain("](http");
  } finally {
    await removeWorld(world);
  }
});

test("stats --proposals counts created, refused by reason, accepted, done and cancelled", async () => {
  const world = await w();
  try {
    await world.ready();
    const run = await runOf(world);
    const card = await publishProposal(world.rec, run, proposal() as never);
    await world.store.q.run("UPDATE cards SET state = 'done', accepted_stage = 'Build' WHERE id = ?", card);
    const id = (await enqueueImprove(world.rec, {
      repo: "o/r",
      requestedBy: "alice",
      source: "cli",
      sourceRef: "cli:refused",
      focus: null,
    })) as number;
    await setImproveRun(world.store, id, {
      state: "done",
      reason: "evidence file src/x.ts:9 does not exist at aaaaaaa",
    });
    const rows = await proposalStats(world.store, "o/r");
    expect(rows[0]).toMatchObject({
      requested: 2,
      created: 1,
      accepted: 1,
      done: 1,
      cancelled: 0,
      refused: { evidence: 1 },
    });
  } finally {
    await removeWorld(world);
  }
});

test("an id that is only the start of another id is refused", async () => {
  const world = await w();
  try {
    const run = await runOf(world);
    const longer = [
      ["memory.md", encode("- d-10: lesson")],
      ["stats.md", encode("- stage.build.failure_rate: 1/2")],
    ] as [string, Uint8Array][];
    for (const evidence of [
      { kind: "memory", ref: "d-1", note: "x" },
      { kind: "metric", ref: "stage.build", note: "x" },
    ]) {
      const answer = await gate(
        world.rec,
        run,
        proposal({ evidence: [evidence] }) as never,
        longer,
        probe(() => true, 40),
      );
      expect(answer.ok).toBe(false);
    }
  } finally {
    await removeWorld(world);
  }
});

test("a final newline does not add a line", async () => {
  expect(countLines("a\nb\n")).toBe(2);
  expect(countLines("a\nb")).toBe(2);
  expect(countLines("")).toBe(0);
});

test("the numbers of an improve run are this repository's, from the last 30 days", async () => {
  const world = await tempWorld({ repos: { "o/r": { improve: IMPROVE } } });
  try {
    const mine = await createNativeIssue(world.store, "o/r", "Mine", "x", null);
    const theirs = await createNativeIssue(world.store, "o/s", "Theirs", "x", null);
    const now = world.store.now();
    let n = 0;
    const run = async (card: string, state: string, createdAt: number) => {
      n += 1;
      await world.store.q.run(
        `INSERT INTO executions(id,card_id,generation,stage,attempt,slot,infra_retry,dispatch_key,state,harness,
         model,profile_hash,config_hash,inputs,deadline_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?::text::jsonb,?,?)`,
        `x-${n}`,
        card,
        1,
        "build",
        1,
        "A",
        0,
        `k-${n}`,
        state,
        "h",
        "m",
        "p",
        "c",
        "[]",
        date(now + 60),
        date(createdAt),
      );
    };
    await run(mine.card_id, "failed", now);
    await run(mine.card_id, "accepted", now);
    await run(mine.card_id, "failed", now - 40 * 86_400);
    await run(theirs.card_id, "failed", now);
    const text = new TextDecoder().decode((await statsInput(world.store, "o/r")) as Uint8Array);
    expect(text).toContain("stage.build.failure_rate: 1/2 executions failed");
  } finally {
    await removeWorld(world);
  }
});
