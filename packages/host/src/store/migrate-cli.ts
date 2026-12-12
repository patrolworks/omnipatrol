/** Apply the numbered migrations to the configured database. `bun run db:migrate`. */

import { loadDatabaseUrl } from "@omnipatrol/config";
import { Db } from "./db.ts";
import { applyMigrations } from "./migrate.ts";

let url: string;
try {
  url = loadDatabaseUrl();
} catch (error) {
  console.error((error as Error).message);
  process.exit(2);
}
const db = new Db(url);
try {
  const applied = await applyMigrations(db.sql);
  const row = await db.q.get<{ version: number }>("SELECT MAX(version) AS version FROM schema_migrations");
  console.log(`applied ${applied}; schema ${row?.version ?? 0}`);
} finally {
  await db.close();
}
