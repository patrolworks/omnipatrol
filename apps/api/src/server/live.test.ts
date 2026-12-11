import { afterEach, expect, test } from "bun:test";
import { HARNESSES, newCard, Store } from "@omnipatrol/host";
import { testDatabase } from "../../../../contract/database/testing.ts";
import { parseLines } from "../../../../packages/host/src/reconcile/events.ts";
import { Db } from "../../../../packages/host/src/store/db.ts";
import { events, stream } from "./live.ts";

const at = (seconds = 0) => new Date(seconds * 1000);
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
  await store.upsertCard(
    newCard({ card_id: "P-1", repo: "o/r", issue_number: 1, cursor: { stage: "spec", attempt: 1 } }),
  );
  return { store, url: database.url };
}

async function execution(store: Store, id: string, slot: string): Promise<void> {
  await store.q.run(
    `INSERT INTO executions(id,card_id,generation,stage,attempt,slot,infra_retry,dispatch_key,state,harness,model,profile_hash,config_hash,inputs,deadline_at,created_at)
     VALUES(?, 'P-1', 1, 'build', 1, ?, 0, ?, 'running', 'pi', 'test', 'hash', 'hash', '[]'::jsonb, ?, ?)`,
    id,
    slot,
    `key-${id}`,
    at(),
    at(),
  );
}

const delta = (text: string) => JSON.stringify({ assistantMessageEvent: { delta: text } });

test("event history redacts delta content, limits output and honors the cursor", async () => {
  const { store } = await open();
  const insert = (executionId: string, seq: number, kind: string, payload: string) =>
    store.q.run(
      "INSERT INTO turn_events(execution_id, seq, event_offset, received_at, event_kind, payload) VALUES (?, ?, 0, ?, ?, ?::text::jsonb)",
      executionId,
      seq,
      at(),
      kind,
      payload,
    );
  await execution(store, "exec", "A");
  await insert("exec", 1, "delta", delta("sk-abcde"));
  await insert("exec", 2, "delta", delta("fghijklmno"));
  await insert("exec", 3, "message", JSON.stringify("x".repeat(5000)));
  const result = await events(store, "exec", 0, 2);
  expect(result[0]?.payload).toBe("[redacted]");
  expect(result[1]?.payload.length).toBe(4096);
  expect((await events(store, "exec", 1, 1))[0]?.payload).toBe("[redacted]");
  expect((await events(store, "exec", 2, 1)).map((row) => row.seq)).toEqual([3]);
});

test("stream multiplexes agents and respects each cursor", async () => {
  const { store: writer, url } = await open();
  await execution(writer, "run-a", "A");
  await execution(writer, "run-b", "B");
  const event = (executionId: string, seq: number, kind: string, payload: string) =>
    writer.q.run(
      "INSERT INTO turn_events(execution_id,seq,event_offset,received_at,event_kind,payload) VALUES(?,?,0,?,?,?::text::jsonb)",
      executionId,
      seq,
      at(),
      kind,
      payload,
    );
  await event("run-a", 1, "delta", delta("old"));
  await event("run-a", 2, "message", JSON.stringify("boundary"));
  await event("run-a", 3, "delta", delta("new"));
  await event("run-a", 4, "message", JSON.stringify({ type: "message_end" }));
  await event("run-b", 1, "delta", delta("sk-abcde"));
  await event("run-b", 2, "delta", delta("fghijklmno"));
  await event("run-b", 3, "message", JSON.stringify({ type: "message_end" }));
  await event("run-b", 4, "delta", delta("sk-incomplete"));
  expect(await events(writer, "run-b", 3, 10)).toEqual([]);
  const abort = new AbortController();
  try {
    const response = stream(() => Store.openReadonly(url), abort.signal, { "run-a": 2 });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("stream unavailable");
    let content = "";
    while (!content.includes('"payload":"[redacted]"')) {
      const next = await reader.read();
      if (next.done) break;
      content += new TextDecoder().decode(next.value);
    }
    expect(content).toContain('"payload":"new"');
    expect(content).toContain('"payload":"[redacted]"');
    expect(content).not.toContain('"payload":"old"');
    abort.abort();
    await reader.cancel();
  } finally {
    abort.abort();
  }
});

test("a secret named by its key is masked before it reaches the database, the stream and the console", async () => {
  const { store, url } = await open();
  await execution(store, "exec", "A");
  // The two payloads the harness writes: a secret named by its key, which no shape recognizes. Both are fake and built
  // from parts so the repository's own scanner does not match this file.
  const password = ["hunt", "er2"].join("");
  const awsKey = ["AK", "IA", "FAKEFAKEFAKE1234"].join("");
  const written = [
    JSON.stringify({ type: "tool_execution_start", payload: { password } }),
    JSON.stringify({ type: "tool_execution_start", payload: { aws_secret_access_key: awsKey } }),
  ];
  const lines = `${written.join("\n")}\n`;
  // The bridge masks the parsed payload before it inserts it.
  const parsed = parseLines(new TextEncoder().encode(lines), 1, HARNESSES.pi as NonNullable<(typeof HARNESSES)["pi"]>);
  expect(parsed.rows.map(([, kind]) => kind)).toEqual(["tool", "tool"]);
  const insert = (seq: number, payload: unknown) =>
    store.q.run(
      "INSERT INTO turn_events(execution_id, seq, event_offset, received_at, event_kind, payload) VALUES (?, ?, 0, ?, ?, ?::text::jsonb)",
      "exec",
      seq,
      at(),
      "tool",
      JSON.stringify(payload),
    );
  for (const [seq, , payload] of parsed.rows) await insert(seq, payload);

  // The database: what was stored is the mask.
  const stored = JSON.stringify(
    await store.q.all("SELECT payload::text AS payload FROM turn_events WHERE execution_id = 'exec' ORDER BY seq"),
  );
  expect(stored).not.toContain(password);
  expect(stored).not.toContain(awsKey);
  expect(stored).toContain("[redacted]");

  // The console, which reads the events of an execution through the API.
  const read = JSON.stringify(await events(store, "exec", 0, 10));
  expect(read).not.toContain(password);
  expect(read).not.toContain(awsKey);
  expect(read).toContain("[redacted]");

  // The stream, which is the same rows over SSE.
  const abort = new AbortController();
  try {
    const response = stream(() => Store.openReadonly(url), abort.signal, { exec: 0 });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("stream unavailable");
    let content = "";
    for (let spent = 0; spent < 50 && !content.includes("[redacted]"); spent += 1) {
      const next = await reader.read();
      if (next.done) break;
      content += new TextDecoder().decode(next.value);
    }
    expect(content).toContain("[redacted]");
    expect(content).not.toContain(password);
    expect(content).not.toContain(awsKey);
  } finally {
    abort.abort();
  }
});
