/** The card view, projected from a disposable database filled with invented rows. */

import { afterEach, expect, test } from "bun:test";
import type { Phase, Stage } from "@omnipatrol/kernel";
import { testDatabase } from "../../../../contract/database/testing.ts";
import { type CardSummary, type CardView, cardSummaries, cardView, newCard, Store, verdictOf } from "../index.ts";
import { Db } from "../store/db.ts";
import type { SelectionRow } from "../store/rows.ts";

const at = (seconds: number | null): Date | null => (seconds == null ? null : new Date(seconds * 1000));
let seq = 0;
const databases: { store: Store; drop(): Promise<void> }[] = [];

afterEach(async () => {
  for (const { store, drop } of databases.splice(0)) {
    await store.close();
    await drop();
  }
});

async function open(): Promise<{ store: Store; url: string }> {
  const database = await testDatabase();
  const store = new Store(new Db(database.url));
  databases.push({ store, drop: database.drop });
  await store.migrate();
  return { store, url: database.url };
}

async function addCard(store: Store, id: string, fields: Partial<Parameters<typeof newCard>[0]> = {}): Promise<void> {
  await store.upsertCard(
    newCard({
      card_id: id,
      repo: "o/r",
      issue_number: Number(id.slice(2)) || 1,
      cursor: { stage: "spec", attempt: 1 },
      ...fields,
    }),
  );
}

async function setUpdated(store: Store, id: string, updatedAt: number): Promise<void> {
  await store.q.run("UPDATE cards SET updated_at = ? WHERE id = ?", at(updatedAt), id);
}

type ExecutionInit = {
  card: string;
  generation?: number;
  stage: Stage;
  attempt?: number;
  slot?: string;
  infraRetry?: number;
  state?: string;
  harness?: string;
  model?: string;
  createdAt?: number;
  startedAt?: number | null;
  seconds?: number | null;
  costUsd?: number | null;
  inputTokens?: number;
  outputTokens?: number;
  reason?: string;
  id?: string;
};

async function execution(store: Store, init: ExecutionInit): Promise<string> {
  seq += 1;
  const id = init.id ?? `e-${seq}`;
  await store.q.run(
    `INSERT INTO executions(id,card_id,generation,stage,attempt,slot,infra_retry,dispatch_key,state,harness,
     model,profile_hash,config_hash,inputs,deadline_at,created_at,started_at,run_seconds,cost_usd,input_tokens,
     output_tokens,reason)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?::text::jsonb,?,?,?,?,?,?,?,?)`,
    id,
    init.card,
    init.generation ?? 1,
    init.stage,
    init.attempt ?? 1,
    init.slot ?? "A",
    init.infraRetry ?? 0,
    `k-${seq}`,
    init.state ?? "accepted",
    init.harness ?? "claude",
    init.model ?? "m",
    "p",
    "c",
    "[]",
    at(0),
    at(init.createdAt ?? seq),
    at(init.startedAt ?? null),
    init.seconds ?? null,
    init.costUsd ?? null,
    init.inputTokens ?? 0,
    init.outputTokens ?? 0,
    init.reason ?? "",
  );
  return id;
}

async function receipt(
  store: Store,
  executionId: string,
  card: string,
  resultJson: string,
  stage: Stage = "spec",
): Promise<void> {
  seq += 1;
  await store.q.run(
    `INSERT INTO receipts(id,execution_id,card_id,stage,generation,receipt_status,inputs,artifact_refs,head_sha,
     result_json,created_at) VALUES(?,?,?,?,?,?,?::text::jsonb,?::text::jsonb,?,?,?)`,
    `r-${seq}`,
    executionId,
    card,
    stage,
    1,
    "succeeded",
    "[]",
    "[]",
    null,
    resultJson,
    at(0),
  );
}

async function score(store: Store, executionId: string, category: string, value: number, evidence = ""): Promise<void> {
  await store.q.run(
    "INSERT INTO scores(execution_id, category, score, evidence) VALUES(?,?,?,?)",
    executionId,
    category,
    value,
    evidence,
  );
}

async function artifact(store: Store, card: string, executionId: string, kind: string): Promise<void> {
  seq += 1;
  await store.q.run(
    "INSERT INTO artifacts(id,card_id,execution_id,artifact_kind,sha256,data,size) VALUES(?,?,?,?,?,?,?)",
    `a-${seq}`,
    card,
    executionId,
    kind,
    "0".repeat(64),
    new Uint8Array([1]),
    1,
  );
}

type SelectionInit = {
  card: string;
  generation?: number;
  phase: Phase;
  attempt?: number;
  winner?: string | null;
  totals?: Record<string, number>;
  eligible?: Record<string, boolean>;
  reasons?: Record<string, string>;
  tiebreak?: string | null;
  invalidatedReason?: string | null;
  createdAt?: number;
};

async function selection(store: Store, init: SelectionInit): Promise<void> {
  seq += 1;
  await store.q.run(
    `INSERT INTO selections(id,card_id,generation,phase,attempt,winner_slot,winner_execution,rubric_sha256,
     totals,eligible,reasons,tiebreak,feedback,created_at,invalidated_at,invalidated_reason)
     VALUES(?,?,?,?,?,?,?,?,?::text::jsonb,?::text::jsonb,?::text::jsonb,?,?::text::jsonb,?,?,?)`,
    `s-${seq}`,
    init.card,
    init.generation ?? 1,
    init.phase,
    init.attempt ?? 1,
    init.winner ?? null,
    null,
    "0".repeat(64),
    JSON.stringify(init.totals ?? {}),
    JSON.stringify(init.eligible ?? {}),
    JSON.stringify(init.reasons ?? {}),
    init.tiebreak ?? null,
    "{}",
    at(init.createdAt ?? 0),
    init.invalidatedReason == null ? null : at(0),
    init.invalidatedReason ?? null,
  );
}

async function prCheck(store: Store, card: string, sha: string, state: string, atSeconds: number): Promise<void> {
  await store.q.run(
    "INSERT INTO pr_checks(card_id, sha, state, happened_at) VALUES(?,?,?,?)",
    card,
    sha,
    state,
    at(atSeconds),
  );
}

async function deploy(
  store: Store,
  card: string,
  row: { sha: string; request: string; state: string; at: number; message?: string },
): Promise<void> {
  await store.q.run(
    `INSERT INTO deploys(card_id, sha, request, state, confirm, requested_by, requested_at, finished_at, message)
     VALUES (?,?,?,?,false,'alice',?,?,?)`,
    card,
    row.sha,
    row.request,
    row.state,
    at(row.at),
    row.state === "requested" ? null : at(row.at),
    row.message ?? null,
  );
}

async function selectionOf(
  store: Store,
  card: string,
  phase: Phase,
  generation = 1,
  attempt = 1,
): Promise<SelectionRow> {
  const row = await store.selection(card, generation, phase, attempt);
  if (!row) throw new Error("missing selection");
  return row;
}

test("the public index exposes cardSummaries and cardView with their contracts", async () => {
  const summaries: (store: Store) => Promise<CardSummary[]> = cardSummaries;
  const view: (store: Store, id: string) => Promise<CardView | null> = cardView;

  expect(typeof summaries).toBe("function");
  expect(typeof view).toBe("function");
});

test("summaries keep every field and are ordered by updatedAt, newest first", async () => {
  const { store } = await open();
  await addCard(store, "P-1", { title: "one", accepted_stage: "Spec", state: "running", reason: "r1" });
  await addCard(store, "P-2", { title: "two", workflow: "fast", accepted_stage: "Plan", state: "done", reason: "r2" });
  await addCard(store, "P-3", { title: "three", accepted_stage: "Build", state: "cancelled", reason: "r3" });
  await setUpdated(store, "P-1", 10);
  await setUpdated(store, "P-2", 30);
  await setUpdated(store, "P-3", 20);

  const summaries = await cardSummaries(store);
  expect(summaries.map((summary) => summary.card)).toEqual(["P-2", "P-3", "P-1"]);
  expect(summaries[0]).toEqual({
    card: "P-2",
    repo: "o/r",
    issue: 2,
    workflow: "fast",
    title: "two",
    stage: "Plan",
    state: "done",
    reason: "r2",
    updatedAt: 30,
  });
  expect(await cardView(store, "P-inexistente")).toBeNull();
  expect((await cardView(store, "P-2"))?.summary.stage).toBe("Plan");
  expect((await cardView(store, "P-2"))?.workflow).toBe("fast");
  expect((await cardView(store, "P-1"))?.workflow).toBe("");
});

test("each decided stage keeps its own winner and Build is present but empty", async () => {
  const { store } = await open();
  await addCard(store, "P-1", { accepted_stage: "Plan", state: "running" });
  await execution(store, { card: "P-1", stage: "spec", slot: "A" });
  await execution(store, { card: "P-1", stage: "spec", slot: "B" });
  await execution(store, { card: "P-1", stage: "plan", slot: "A" });
  await execution(store, { card: "P-1", stage: "plan", slot: "B" });
  await selection(store, {
    card: "P-1",
    phase: "Spec",
    winner: "A",
    totals: { A: 100, B: 95 },
    eligible: { A: true, B: true },
  });
  await selection(store, {
    card: "P-1",
    phase: "Plan",
    winner: "B",
    totals: { A: 100, B: 100 },
    eligible: { A: true, B: true },
    tiebreak: "fewer tokens",
  });

  const view = await cardView(store, "P-1");
  if (!view) throw new Error("missing view");
  const spec = view.stages[0];
  const plan = view.stages[1];
  if (!spec || !plan) throw new Error("missing stage");
  expect(spec.rounds).toHaveLength(1);
  expect(spec.rounds[0]?.candidates.map((candidate) => [candidate.slot, candidate.winner])).toEqual([
    ["A", true],
    ["B", false],
  ]);
  expect(spec.rounds[0]?.candidates[0]).toMatchObject({ total: 100, eligible: true, ineligibleReason: "" });
  expect(spec.rounds[0]?.verdict).toEqual(verdictOf(await selectionOf(store, "P-1", "Spec"), ["A", "B"], ""));
  expect(plan.rounds[0]?.candidates.map((candidate) => [candidate.slot, candidate.winner])).toEqual([
    ["A", false],
    ["B", true],
  ]);
  expect(plan.rounds[0]?.verdict).toEqual(verdictOf(await selectionOf(store, "P-1", "Plan"), ["A", "B"], ""));
  expect(view.stages[2]).toEqual({ phase: "Build", rounds: [] });
});

test("a pending last round carries the card reason; earlier pending rounds do not", async () => {
  const { store } = await open();
  await addCard(store, "P-1", { reason: "a build is still running" });
  await execution(store, { card: "P-1", stage: "spec", slot: "A", attempt: 2, createdAt: 5 });
  await execution(store, { card: "P-1", stage: "spec", slot: "A", attempt: 1, createdAt: 1 });
  await execution(store, { card: "P-1", stage: "plan", slot: "A" });
  const review = await execution(store, {
    card: "P-1",
    stage: "spec-review",
    slot: "A",
    attempt: 2,
    state: "accepted",
    harness: "reviewer",
  });
  await receipt(store, review, "P-1", JSON.stringify({ summary: "fine", findings: [] }));
  await score(store, review, "coverage", 90, "tests");

  const view = await cardView(store, "P-1");
  if (!view) throw new Error("missing view");
  const spec = view.stages[0];
  expect(spec?.rounds.map((round) => round.attempt)).toEqual([1, 2]);
  expect(spec?.rounds.map((round) => round.verdict.text)).toEqual(["No decision yet.", "No decision yet."]);
  expect(view.stages[1]?.rounds[0]?.verdict).toEqual({
    kind: "pending",
    winner: null,
    text: "No decision yet. a build is still running",
  });
  const candidate = view.stages[1]?.rounds[0]?.candidates[0];
  expect(candidate?.total).toBeNull();
  expect(candidate?.eligible).toBeNull();
  const reviewed = spec?.rounds[1]?.candidates[0]?.review;
  expect(reviewed?.summary).toBe("fine");
  expect(reviewed?.scores).toEqual([]);
});

test("earlier infra retries stay in earlier and the newest without acceptance is current", async () => {
  const { store } = await open();
  await addCard(store, "P-1");
  await execution(store, { card: "P-1", stage: "spec", slot: "A", infraRetry: 0, state: "failed" });
  await execution(store, { card: "P-1", stage: "spec", slot: "A", infraRetry: 1, state: "accepted" });
  await execution(store, { card: "P-1", stage: "spec", slot: "B", infraRetry: 0, state: "failed" });
  await execution(store, { card: "P-1", stage: "spec", slot: "B", infraRetry: 1, state: "failed" });
  await execution(store, { card: "P-1", stage: "spec", slot: "B", infraRetry: 2, state: "running" });

  const view = await cardView(store, "P-1");
  if (!view) throw new Error("missing view");
  const candidates = view.stages[0]?.rounds[0]?.candidates ?? [];
  const a = candidates.find((candidate) => candidate.slot === "A");
  const b = candidates.find((candidate) => candidate.slot === "B");
  expect(a?.run.infraRetry).toBe(1);
  expect(a?.earlier.map((run) => run.infraRetry)).toEqual([0]);
  expect(b?.run.infraRetry).toBe(2);
  expect(b?.run.state).toBe("running");
  expect(b?.earlier.map((run) => run.infraRetry)).toEqual([0, 1]);
});

test("the current review follows the same rule and a missing review is null", async () => {
  const { store } = await open();
  await addCard(store, "P-1");
  await execution(store, { card: "P-1", stage: "spec", slot: "A" });
  await execution(store, { card: "P-1", stage: "spec", slot: "B" });
  await execution(store, {
    card: "P-1",
    stage: "spec-review",
    slot: "A",
    infraRetry: 0,
    state: "failed",
    harness: "x",
  });
  await execution(store, {
    card: "P-1",
    stage: "spec-review",
    slot: "A",
    infraRetry: 1,
    state: "accepted",
    harness: "y",
  });

  const view = await cardView(store, "P-1");
  if (!view) throw new Error("missing view");
  const candidates = view.stages[0]?.rounds[0]?.candidates ?? [];
  const a = candidates.find((candidate) => candidate.slot === "A");
  const b = candidates.find((candidate) => candidate.slot === "B");
  expect(a?.review?.harness).toBe("y");
  expect(a?.earlierReviews.map((run) => run.harness)).toEqual(["x"]);
  expect(b?.review).toBeNull();
});

test("a run maps every column and only the kinds of its own artifacts", async () => {
  const { store } = await open();
  await addCard(store, "P-1");
  const a = await execution(store, {
    card: "P-1",
    stage: "spec",
    slot: "A",
    state: "accepted",
    harness: "claude",
    model: "m1",
    inputTokens: 120,
    outputTokens: 30,
    costUsd: null,
    seconds: 42,
    startedAt: null,
    reason: "why",
  });
  const b = await execution(store, { card: "P-1", stage: "spec", slot: "B" });
  await artifact(store, "P-1", a, "plan");
  await artifact(store, "P-1", a, "patch");
  await artifact(store, "P-1", b, "other");

  const view = await cardView(store, "P-1");
  if (!view) throw new Error("missing view");
  const candidate = view.stages[0]?.rounds[0]?.candidates.find((item) => item.slot === "A");
  expect(candidate?.run).toEqual({
    executionId: a,
    harness: "claude",
    model: "m1",
    modelEffective: null,
    effort: null,
    profile: null,
    profileHash: "p",
    configHash: "c",
    inputs: [],
    memoryUsed: false,
    contextUsed: false,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    state: "accepted",
    attempt: 1,
    infraRetry: 0,
    startedAt: null,
    seconds: 42,
    skillsUsed: [],
    tokens: 150,
    costUsd: null,
    reason: "why",
    artifacts: ["plan", "patch"],
  });
});

test("exposes recipe metadata, inputs, memory flag, and detailed token counts on runs", async () => {
  const { store } = await open();
  await addCard(store, "P-1");
  const id = await execution(store, { card: "P-1", stage: "spec", slot: "A" });
  await store.q.run(
    `UPDATE executions
     SET effort = ?, profile = ?, model_effective = ?, inputs = ?::text::jsonb,
         cache_read_input_tokens = ?, cache_write_input_tokens = ?, reasoning_output_tokens = ?
     WHERE id = ?`,
    "high",
    "agents/analyst",
    "m-actual",
    JSON.stringify([
      { kind: "issue", id: "a-issue-1", sha256: "h1" },
      { kind: "memory", id: "a-mem-1", sha256: "h2" },
      { kind: "context", id: "a-context-1", sha256: "h3" },
    ]),
    320,
    80,
    45,
    id,
  );

  const view = await cardView(store, "P-1");
  const run = view?.stages[0]?.rounds[0]?.candidates[0]?.run;
  expect(run).toMatchObject({
    effort: "high",
    profile: "agents/analyst",
    modelEffective: "m-actual",
    memoryUsed: true,
    contextUsed: true,
    cacheReadTokens: 320,
    cacheWriteTokens: 80,
    reasoningTokens: 45,
    inputs: [
      { kind: "issue", id: "a-issue-1", sha256: "h1" },
      { kind: "memory", id: "a-mem-1", sha256: "h2" },
      { kind: "context", id: "a-context-1", sha256: "h3" },
    ],
  });
});

test("a review without a usable receipt keeps its run fields and falls back to empty", async () => {
  const { store } = await open();
  await addCard(store, "P-1");
  await addCard(store, "P-2");
  await addCard(store, "P-3");
  for (const card of ["P-1", "P-2", "P-3"]) {
    await execution(store, { card, stage: "spec", slot: "A" });
  }
  const valid = await execution(store, { card: "P-1", stage: "spec-review", slot: "A" });
  await receipt(
    store,
    valid,
    "P-1",
    JSON.stringify({
      summary: "looks good",
      findings: [{ severity: "major", category: "coverage", summary: "missing test", location: "a.ts" }],
    }),
  );
  await score(store, valid, "coverage", 90, "tests");
  await selection(store, { card: "P-1", phase: "Spec", winner: "A", totals: { A: 90 }, eligible: { A: true } });
  const missing = await execution(store, {
    card: "P-2",
    stage: "spec-review",
    slot: "A",
    state: "running",
    harness: "running-harness",
  });
  const broken = await execution(store, {
    card: "P-3",
    stage: "spec-review",
    slot: "A",
    harness: "broken-harness",
  });
  await receipt(store, broken, "P-3", "{not json");

  const one = (await cardView(store, "P-1"))?.stages[0]?.rounds[0]?.candidates[0]?.review;
  expect(one?.summary).toBe("looks good");
  expect(one?.findings).toEqual([
    { severity: "major", category: "coverage", summary: "missing test", location: "a.ts" },
  ]);
  expect(one?.scores).toEqual([{ category: "coverage", score: 90, evidence: "tests" }]);

  for (const [card, executionId, harness] of [
    ["P-2", missing, "running-harness"],
    ["P-3", broken, "broken-harness"],
  ] as const) {
    const review = (await cardView(store, card))?.stages[0]?.rounds[0]?.candidates[0]?.review;
    expect(review?.executionId).toBe(executionId);
    expect(review?.harness).toBe(harness);
    expect(review?.state).toBe(card === "P-2" ? "running" : "accepted");
    expect(review?.summary).toBeNull();
    expect(review?.findings).toEqual([]);
    expect(review?.scores).toEqual([]);
  }
});

test("a candidate without an accepted execution has no totals even inside a decision", async () => {
  const { store } = await open();
  await addCard(store, "P-1");
  await execution(store, { card: "P-1", stage: "spec", slot: "A" });
  await execution(store, { card: "P-1", stage: "spec", slot: "B" });
  await execution(store, { card: "P-1", stage: "spec", slot: "C", state: "failed" });
  await selection(store, {
    card: "P-1",
    phase: "Spec",
    winner: "A",
    totals: { A: 100, B: 60 },
    eligible: { A: true, B: false },
    reasons: { B: "total below 70" },
  });

  const view = await cardView(store, "P-1");
  if (!view) throw new Error("missing view");
  const round = view.stages[0]?.rounds[0];
  const c = round?.candidates.find((candidate) => candidate.slot === "C");
  expect(c).toBeDefined();
  expect(c?.total).toBeNull();
  expect(c?.eligible).toBeNull();
  expect(c?.ineligibleReason).toBe("");
  expect(
    round?.verdict.text.endsWith(" B was eliminated before the comparison (total below 70). C did not deliver."),
  ).toBe(true);
});

test("an invalidated generation keeps its winner and verdict while the next one is pending", async () => {
  const { store } = await open();
  await addCard(store, "P-1", { generation: 2 });
  await addCard(store, "P-2", { generation: 2 });
  await execution(store, { card: "P-1", stage: "spec", slot: "A", generation: 1 });
  await selection(store, {
    card: "P-1",
    phase: "Spec",
    winner: "A",
    totals: { A: 100 },
    eligible: { A: true },
    invalidatedReason: "motivo inventado",
  });
  await execution(store, { card: "P-1", stage: "spec", slot: "A", generation: 2, state: "running" });
  await execution(store, { card: "P-2", stage: "spec", slot: "A", generation: 1 });
  await selection(store, {
    card: "P-2",
    phase: "Spec",
    winner: "A",
    totals: { A: 100 },
    eligible: { A: true },
    invalidatedReason: "motivo inventado",
  });

  const view = await cardView(store, "P-1");
  if (!view) throw new Error("missing view");
  const rounds = view.stages[0]?.rounds ?? [];
  expect(rounds.map((round) => [round.generation, round.attempt])).toEqual([
    [1, 1],
    [2, 1],
  ]);
  expect(rounds[0]?.invalidated).toBe("motivo inventado");
  expect(rounds[0]?.candidates[0]?.winner).toBe(true);
  expect(rounds[0]?.candidates[0]?.total).toBe(100);
  expect(rounds[0]?.verdict.kind).not.toBe("pending");
  expect(rounds[1]?.invalidated).toBeNull();
  expect(rounds[1]?.verdict.kind).toBe("pending");

  const oldOnly = await cardView(store, "P-2");
  if (!oldOnly) throw new Error("missing view");
  expect(oldOnly.stages[0]?.rounds).toHaveLength(1);
  expect(oldOnly.stages[0]?.rounds[0]?.candidates[0]?.winner).toBe(true);
  expect(oldOnly.stages[0]?.rounds[0]?.invalidated).toBe("motivo inventado");
});

test("the pull request view follows number, state and the newest check", async () => {
  const { store } = await open();
  await addCard(store, "P-1", { state: "running" });
  await addCard(store, "P-2", { state: "running", pr_number: 7 });
  await addCard(store, "P-3", { state: "done", pr_number: 8 });
  await addCard(store, "P-4", { state: "cancelled", pr_number: 9 });
  await prCheck(store, "P-2", "a".repeat(40), "failure", 100);
  await prCheck(store, "P-2", "b".repeat(40), "success", 200);

  expect((await cardView(store, "P-1"))?.pr).toBeNull();
  expect((await cardView(store, "P-2"))?.pr).toEqual({
    number: 7,
    url: "https://github.com/o/r/pull/7",
    checks: "success",
    status: "open",
  });
  expect((await cardView(store, "P-3"))?.pr).toEqual({
    number: 8,
    url: "https://github.com/o/r/pull/8",
    checks: null,
    status: "merged",
  });
  expect((await cardView(store, "P-4"))?.pr).toEqual({
    number: 9,
    url: "https://github.com/o/r/pull/9",
    checks: null,
    status: "cancelled",
  });
});

test("the deploy of a card is its latest row, and a card with none has none", async () => {
  const { store } = await open();
  await addCard(store, "P-1");
  await addCard(store, "P-2");
  await deploy(store, "P-1", { sha: "a".repeat(40), request: "dep-1", state: "ok", at: 1, message: "first" });
  await deploy(store, "P-1", { sha: "b".repeat(40), request: "dep-2", state: "requested", at: 2 });
  expect((await cardView(store, "P-1"))?.deploy).toEqual({
    status: "requested",
    message: "",
    sha: "b".repeat(40),
    at: 2,
  });
  expect((await cardView(store, "P-2"))?.deploy).toEqual({ status: "none", message: "", sha: null, at: null });
});
