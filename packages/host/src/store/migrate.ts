/** Apply the numbered migrations through the shared database contract. */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SQL } from "bun";
import { migrate } from "../../../../contract/database/migrate.ts";

export const MIGRATIONS_DIR = join(import.meta.dir, "migrations");

export function migrationFiles(): { version: number; sql: string }[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ version: Number(name.slice(0, 4)), sql: readFileSync(join(MIGRATIONS_DIR, name), "utf8") }));
}

export async function applyMigrations(sql: SQL): Promise<number> {
  return migrate(sql, migrationFiles());
}
