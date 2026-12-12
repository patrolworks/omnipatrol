/** The read-only opening reads beside a writer, refuses writes, and never migrates. */

import { afterEach, expect, test } from "bun:test";
import type { Cursor } from "@omnipatrol/kernel";
import { testDatabase } from "../../../../contract/database/testing.ts";
import { Db } from "./db.ts";
import { redactUrl } from "./readonly.ts";
import { StoreError } from "./rows.ts";
import { newCard, Store } from "./store.ts";

const CURSOR: Cursor = { stage: "spec", attempt: 1 };
const databases: { drop(): Promise<void> }[] = [];
const stores: Store[] = [];

async function migrated(): Promise<string> {
  const database = await testDatabase();
  databases.push(database);
  const writer = new Store(new Db(database.url), () => 1000);
  stores.push(writer);
  await writer.migrate();
  await writer.upsertCard(card(1));
  return database.url;
}

function tracked(store: Store): Store {
  stores.push(store);
  return store;
}

async function readonly(url: string, clock?: () => number): Promise<Store> {
  return tracked(await Store.openReadonly(url, clock));
}

function card(issue: number) {
  return newCard({
    card_id: `o/r#${issue}`,
    repo: "o/r",
    issue_number: issue,
    mirror_item_id: `i${issue}`,
    cursor: CURSOR,
  });
}

afterEach(async () => {
  for (const store of stores.splice(0)) {
    try {
      await store.close();
    } catch {}
  }
  for (const database of databases.splice(0)) await database.drop();
});

test("reads the cards of a migrated database and keeps the injected clock", async () => {
  const url = await migrated();
  const reader = await readonly(url, () => 42);
  expect((await reader.cards()).map((row) => row.card_id)).toEqual(["o/r#1"]);
  expect(reader.now()).toBe(42);
});

test("refuses a database without a schema", async () => {
  const database = await testDatabase();
  databases.push(database);
  await expect(Store.openReadonly(database.url)).rejects.toThrow(StoreError);
});

test("refuses an empty schema_migrations table", async () => {
  const database = await testDatabase();
  databases.push(database);
  const db = new Db(database.url);
  await db.q.run(
    "CREATE TABLE schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  await db.close();
  await expect(Store.openReadonly(database.url)).rejects.toThrow(StoreError);
});

test("refuses a migration newer than the known files", async () => {
  const database = await testDatabase();
  databases.push(database);
  const db = new Db(database.url);
  await db.q.run(
    "CREATE TABLE schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  await db.q.run("INSERT INTO schema_migrations(version) VALUES (?)", 9999);
  await db.close();
  await expect(Store.openReadonly(database.url)).rejects.toThrow(StoreError);
});

test("reads beside a live writer, refuses its own writes and sees later ones", async () => {
  const url = await migrated();
  const reader = await readonly(url);
  expect((await reader.cards()).map((row) => row.card_id)).toEqual(["o/r#1"]);

  await expect(reader.upsertCard(card(2))).rejects.toThrow();
  expect((await reader.cards()).map((row) => row.card_id)).toEqual(["o/r#1"]);

  const writer = new Store(new Db(url));
  try {
    await writer.upsertCard(card(2));
  } finally {
    await writer.close();
  }
  expect((await reader.cards()).map((row) => row.card_id)).toEqual(["o/r#1", "o/r#2"]);
});

test("a driver message carries neither this connection string nor another url's password", () => {
  // Fake, and built from parts so the repository's own scanner does not match this file.
  const known = ["postgres://bridge:", "fakepassword", "@bridge-host.internal:5432/state"].join("");
  const other = ["postgres://analyst:", "othersecret", "@10.0.0.9:5432/state"].join("");
  const encoded = encodeURIComponent(known);
  const masked = redactUrl(`opened ${known}, encoded ${encoded}, replica ${other}`, known);
  // By shape: the password of the connection string, and of a url this process never touched.
  expect(masked).not.toContain("fakepassword");
  expect(masked).not.toContain("othersecret");
  // By value: the form the shape cannot see, the url percent-encoded as a log writes it.
  expect(masked).not.toContain(encoded);
  // The credential goes whole: the contract masks the user with the password, because the user field is where a token
  // is often carried. What stays is everything that is not a credential.
  expect(masked).toContain("10.0.0.9");
  expect(masked).toContain("[redacted]");
  // A url with a user and no password is not a credential.
  const plain = "see postgres://nopass@elsewhere/db";
  expect(redactUrl(plain, known)).toBe(plain);
});
