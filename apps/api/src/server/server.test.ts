import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig } from "@omnipatrol/config";
import { bankId, newCard, Store, workflowsView } from "@omnipatrol/host";
import { testDatabase } from "../../../../contract/database/testing.ts";
import { Db } from "../../../../packages/host/src/store/db.ts";
import { serve } from "./server.ts";

const database = await testDatabase();
const url = database.url;
const writer = new Store(new Db(url));
await writer.migrate();
await writer.upsertCard(
  newCard({
    card_id: "P-1",
    repo: "test/repo",
    issue_number: 1,
    workflow: "fast",
    title: "Example",
    cursor: { stage: "spec", attempt: 1 },
  }),
);
await writer.q.run(
  `INSERT INTO executions(id,card_id,generation,stage,attempt,slot,infra_retry,dispatch_key,state,harness,model,profile_hash,config_hash,inputs,deadline_at,created_at)
   VALUES('run-1','P-1',1,'spec',1,'A',0,'key-1','accepted','claude','m','p','c','[]'::jsonb,now(),now())`,
);
const artifactRow = (id: string, executionId: string | null, kind: string, sha: string, data: string) =>
  writer.q.run(
    "INSERT INTO artifacts(id,card_id,execution_id,artifact_kind,sha256,data,size) VALUES(?,?,?,?,?,?,?)",
    id,
    "P-1",
    executionId,
    kind,
    sha,
    new TextEncoder().encode(data),
    data.length,
  );
await artifactRow("a1", "run-1", "spec", "hash", "test specification");
await artifactRow("a-mem", null, "memory", "hash2", "recalled notes");
await artifactRow("a-trace", "run-1", "trace", "hash3", "raw trace");
await artifactRow("a-context", null, "context", "hash4", "code context");
const exampleConfig = loadConfig(join(import.meta.dir, "../../../../omnipatrol.example.yaml"));
const app = serve({
  port: 0,
  token: "test-token",
  workflows: workflowsView(exampleConfig),
  openStore: () => Store.openReadonly(url),
});
/** Every row of every table but the request log, in a stable order: what a read must not change. */
async function dumpDatabase(): Promise<string> {
  const tables = await writer.q.all<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'board_requests' ORDER BY table_name",
  );
  const out: unknown[] = [];
  for (const { table_name } of tables) {
    out.push([table_name, await writer.q.all(`SELECT * FROM "${table_name}" ORDER BY 1`)]);
  }
  return JSON.stringify(out);
}
const base = `http://127.0.0.1:${app.port}`;
const headers = { authorization: "Bearer test-token" };
test("improve returns proposal bodies and an empty list when there are none", async () => {
  expect(await (await fetch(`${base}/api/v1/improve`, { headers })).json()).toMatchObject({ proposals: [] });
  const store = new Store(new Db(url));
  try {
    await store.q.run("UPDATE cards SET origin = 'proposal', body = ? WHERE id = 'P-1'", "## Problem\nPlain text");
    expect(await (await fetch(`${base}/api/v1/improve`, { headers })).json()).toMatchObject({
      proposals: [{ card: "P-1", body: "## Problem\nPlain text", decision: "pending" }],
    });
  } finally {
    await store.q.run("UPDATE cards SET origin = 'issue', body = '' WHERE id = 'P-1'");
    await store.close();
  }
});
test("serves authenticated readonly cards and workflows", async () => {
  const list = await fetch(`${base}/api/v1/cards`, { headers });
  expect(list.status).toBe(200);
  expect(await list.json()).toMatchObject({ cards: [{ card: "P-1", workflow: "fast" }] });
  const card = await fetch(`${base}/api/v1/cards/P-1`, { headers });
  expect(card.status).toBe(200);
  expect(await card.json()).toMatchObject({ workflow: "fast", summary: { card: "P-1", workflow: "fast" } });
  expect((await fetch(`${base}/api/v1/workflows`)).status).toBe(401);
  const workflowsRes = await fetch(`${base}/api/v1/workflows`, { headers });
  expect(workflowsRes.status).toBe(200);
  const body = (await workflowsRes.json()) as { default: string; workflows: { name: string }[] };
  expect(body.default).toBe("default");
  expect(body.workflows.map((w) => w.name)).toEqual(["default", "fast"]);
  expect(JSON.stringify(body)).not.toContain("test-token");
  expect(JSON.stringify(body)).not.toContain(exampleConfig.root);
  const artifact = await fetch(`${base}/api/v1/executions/run-1/artifacts/spec`, { headers });
  expect(artifact.status).toBe(200);
  expect(await artifact.text()).toBe("test specification");
  expect((await fetch(`${base}/api/v1/cards`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  expect((await fetch(`${base}/api/v1/cards`)).status).toBe(401);
  expect((await fetch(`${base}/api/v1/cards`, { method: "POST", headers })).status).toBe(403);
  expect((await fetch(`${base}/api/v1/cards`, { headers: { ...headers, host: "attacker.example" } })).status).toBe(421);
  expect((await fetch(`${base}/api/v1/executions/x/artifacts/trace`, { headers })).status).toBe(404);
  const mem = await fetch(`${base}/api/v1/cards/P-1/inputs/a-mem`, { headers });
  expect(mem.status).toBe(200);
  expect(await mem.text()).toBe("recalled notes");
  const context = await fetch(`${base}/api/v1/cards/P-1/inputs/a-context`, { headers });
  expect(context.status).toBe(200);
  expect(await context.text()).toBe("code context");
  expect((await fetch(`${base}/api/v1/cards/P-2/inputs/a-context`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/api/v1/cards/P-1/inputs/a-context`)).status).toBe(401);
  expect((await fetch(`${base}/api/v1/cards/P-1/inputs/a-trace`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/api/v1/cards/P-2/inputs/a-mem`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/..%2f..%2fetc/passwd`)).status).toBe(404);
});
test("serves health and API routes without static files and without modifying the database", async () => {
  const before = await dumpDatabase();
  expect(database.url).toBeString();
  expect((await fetch(base)).status).toBe(404);
  expect((await fetch(`${base}/cards/P-1`)).status).toBe(404);
  expect(await (await fetch(`${base}/health/live`)).json()).toEqual({ status: "live" });
  expect(await (await fetch(`${base}/health`)).json()).toEqual({ status: "ok" });
  expect((await fetch(`${base}/api/v1/cards/P-999`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/api/v1/live`, { headers })).status).toBe(200);
  expect(await dumpDatabase()).toBe(before);
});

test("accepts requests addressed to a configured custom bind host", async () => {
  const custom = serve({
    host: "localhost",
    port: 0,
    token: "x",
    openStore: () => Store.openReadonly(url),
  });
  try {
    const res = await fetch(`http://localhost:${custom.port}/health/live`, {
      headers: { host: `localhost:${custom.port}` },
    });
    expect(res.status).toBe(200);
  } finally {
    custom.stop();
  }
});
test("returns 503 for an unavailable database", async () => {
  const unavailable = serve({
    port: 0,
    token: "x",
    openStore: async () => {
      throw new Error("missing");
    },
  });
  try {
    expect(
      (await fetch(`http://127.0.0.1:${unavailable.port}/api/v1/cards`, { headers: { authorization: "Bearer x" } }))
        .status,
    ).toBe(503);
  } finally {
    unavailable.stop();
  }
});

const writing = serve({
  port: 0,
  token: "test-token",
  operatorToken: "op-token",
  repositories: ["test/repo"],
  openStore: () => Store.openReadonly(url),
  openRequests: () => Store.openRequests(url),
  bridgeMode: () => "full",
});
const wbase = `http://127.0.0.1:${writing.port}`;
const operator = { authorization: "Bearer op-token", "x-patrol-request": "1", "content-type": "application/json" };
const send = (path: string, body: unknown, h: Record<string, string> = operator) =>
  fetch(`${wbase}${path}`, { method: "POST", headers: h, body: JSON.stringify(body) });

test("read token cannot post a command (403)", async () => {
  const res = await send(
    "/api/v1/cards/P-1/commands",
    { kind: "stop" },
    { ...operator, authorization: "Bearer test-token" },
  );
  expect(res.status).toBe(403);
});

test("writes are refused in read mode and without a proven bridge (409), before anything is recorded", async () => {
  for (const bridgeMode of [() => "read" as const, undefined]) {
    const readOnly = serve({
      port: 0,
      token: "test-token",
      operatorToken: "op-token",
      repositories: ["test/repo"],
      openStore: () => Store.openReadonly(url),
      openRequests: () => Store.openRequests(url),
      ...(bridgeMode ? { bridgeMode } : {}),
    });
    try {
      const rbase = `http://127.0.0.1:${readOnly.port}`;
      for (const [path, body] of [
        ["/api/v1/improve", { repo: "test/repo" }],
        ["/api/v1/cards", { repo: "test/repo", title: "t", body: "b" }],
        ["/api/v1/cards/P-1/commands", { kind: "start" }],
      ] as const) {
        const res = await fetch(`${rbase}${path}`, {
          method: "POST",
          headers: operator,
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(409);
      }
    } finally {
      readOnly.stop();
    }
  }
});

test("operator token posts a start command with an optional workflow (202) and rejects whitespace", async () => {
  const ok = await send("/api/v1/cards/P-1/commands", { kind: "start", arg: "fast" });
  expect(ok.status).toBe(202);
  const { requestId } = (await ok.json()) as { requestId: number };
  const readonly = await Store.openReadonly(url);
  try {
    expect((await readonly.recentRequests(5)).find((r) => r.id === requestId)?.argument).toBe("fast");
  } finally {
    await readonly.close();
  }

  const bad = await send("/api/v1/cards/P-1/commands", { kind: "start", arg: "two words" });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toEqual({ error: "start takes at most one workflow name" });
});

test("operator token posts a revise and gets a request id (202)", async () => {
  const res = await send("/api/v1/cards/P-1/commands", { kind: "revise", arg: "tighten" });
  expect(res.status).toBe(202);
  const { requestId } = (await res.json()) as { requestId: number };
  const status = await fetch(`${wbase}/api/v1/requests/${requestId}`, { headers });
  expect(await status.json()).toEqual({ handledAt: null, outcome: null });
});

test("operator can request discard with a reason", async () => {
  const res = await send("/api/v1/cards/P-1/commands", { kind: "discard", arg: "already covered" });
  expect(res.status).toBe(202);
  expect(((await res.json()) as { requestId: number }).requestId).toBeGreaterThan(0);
});

test("a post without X-Patrol-Request is refused (400)", async () => {
  const { "x-patrol-request": _, ...without } = operator;
  expect((await send("/api/v1/cards/P-1/commands", { kind: "stop" }, without)).status).toBe(400);
});

test("an invalid command is refused with validate's message (400)", async () => {
  const res = await send("/api/v1/cards/P-1/commands", { kind: "restart", arg: "deploy" });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "restart needs spec, plan or build" });
  expect((await send("/api/v1/cards/P-1/commands", { kind: "nope" })).status).toBe(400);
  expect((await send("/api/v1/cards/P-9/commands", { kind: "stop" })).status).toBe(404);
});

test("a revise above 16 KiB from the console is refused with the comment's message", async () => {
  const res = await send("/api/v1/cards/P-1/commands", { kind: "revise", arg: "x".repeat(20_000) });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "revise feedback is over 16 KiB" });
});

test("a new card has a bounded title and body, and a huge request is refused", async () => {
  const title = await send("/api/v1/cards", { repo: "test/repo", title: "t".repeat(201), body: "b" });
  expect(title.status).toBe(400);
  expect(await title.json()).toEqual({ error: "title is over 200 characters" });
  const body = await send("/api/v1/cards", { repo: "test/repo", title: "t", body: "b".repeat(70_000) });
  expect(body.status).toBe(400);
  expect(await body.json()).toEqual({ error: "body is over 64 KiB" });
  const huge = await send("/api/v1/cards", { repo: "test/repo", title: "t", body: "b".repeat(1024 * 1024) });
  expect(huge.status).toBe(413);
});

test("a new card is requested as add with title and body", async () => {
  expect((await send("/api/v1/cards", { repo: "other/x", title: "t", body: "b" })).status).toBe(400);
  const res = await send("/api/v1/cards", { repo: "test/repo", title: " New ", body: "text" });
  expect(res.status).toBe(202);
});

test("the console never writes outside board_requests", async () => {
  const before = await dumpDatabase();
  await send("/api/v1/cards/P-1/commands", { kind: "stop" });
  await send("/api/v1/cards/P-1/commands", { kind: "review" });
  await send("/api/v1/cards", { repo: "test/repo", title: "x", body: "y" });
  expect(await dumpDatabase()).toBe(before);
});

afterAll(async () => {
  writing.stop();
  app.stop();
  await writer.close();
  await database.drop();
});

test("card view includes the internal tracepatrol session path", async () => {
  const view = (await (await fetch(`${base}/api/v1/cards/P-1`, { headers })).json()) as { traceUrl: string | null };
  const reader = await Store.openReadonly(url);
  const meta = await reader.meta();
  await reader.close();
  expect(view.traceUrl).toBe(
    `/trace/sessions/${encodeURIComponent(bankId("test/repo") ?? "")}/${encodeURIComponent(`${meta.instance}-${meta.epoch}/P-1`)}`,
  );
  const reviews = await fetch(`${base}/api/v1/cards/P-1/pull-reviews`, { headers });
  expect(reviews.status).toBe(200);
  expect(await reviews.json()).toEqual([]);
  expect((await fetch(`${base}/api/v1/cards/P-9/pull-reviews`, { headers })).status).toBe(404);
});

test("the improve list names the repositories that have /improve on, even with no run yet", async () => {
  const withImprove = serve({
    port: 0,
    token: "test-token",
    openStore: () => Store.openReadonly(url),
    improveRepositories: ["a/one", "b/two"],
  });
  try {
    const answer = await fetch(`http://127.0.0.1:${withImprove.port}/api/v1/improve`, { headers });
    expect(await answer.json()).toEqual({ runs: [], repositories: ["a/one", "b/two"], proposals: [] });
    expect(await (await fetch(`${base}/api/v1/improve`, { headers })).json()).toEqual({
      runs: [],
      repositories: [],
      proposals: [],
    });
  } finally {
    withImprove.stop();
  }
});
