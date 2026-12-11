/** Reading the store without writing: a connection that Postgres refuses to write through. */

import { maskKnown, redactText } from "../../../../contract/redact/redact.ts";
import { Db } from "./db.ts";
import { migrationFiles } from "./migrate.ts";
import { StoreError } from "./rows.ts";
import { Store } from "./store.ts";

/**
 * A driver error may echo the connection string, and a log line may carry another one: the password never leaves this
 * function. Two layers, because each catches what the other misses — the connection string this call opened goes by
 * value, in the four encodings a log uses, and anything credential-shaped goes by shape, so a url this process never
 * touched is masked too. A url with a user and no password is not a credential and stays.
 */
export function redactUrl(message: string, url: string): string {
  return maskKnown(redactText(message), [url]);
}

/**
 * Opens an existing, migrated database with `default_transaction_read_only` on. It never migrates and refuses a
 * database that holds a migration newer than the ones this checkout knows.
 */
export async function openReadonly(url: string, clock?: () => number): Promise<Store> {
  const db = new Db(url);
  try {
    await db.sql`set default_transaction_read_only = on`;
    const table = await db.q.get("SELECT 1 AS ok FROM schema_migrations LIMIT 1");
    if (!table) throw new StoreError("the state has no schema_migrations table");
    const row = await db.q.get<{ version: number | null }>("SELECT MAX(version) AS version FROM schema_migrations");
    if (row?.version == null) throw new StoreError("the state has no applied migrations");
    const known = migrationFiles().reduce((highest, file) => Math.max(highest, file.version), 0);
    if (Number(row.version) > known) {
      throw new StoreError(`the state holds migration ${row.version}, newer than the known ${known}`);
    }
    return new Store(db, clock);
  } catch (error) {
    await db.close();
    if (error instanceof StoreError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new StoreError(`cannot open the state for reading: ${redactUrl(message, url)}`);
  }
}
