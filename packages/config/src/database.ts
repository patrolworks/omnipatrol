/** The module's database URL, read from its secrets file and never printed. */
import { ConfigError } from "./workflows.ts";

export const DATABASE_URL_ENV = "PATROL_OMNIPATROL_DATABASE_URL";

/** A `postgres://` URL with a host and a database, and nothing the driver would silently drop. */
export function parseDatabaseUrl(value: unknown, name = DATABASE_URL_ENV): string {
  if (typeof value !== "string" || value.trim() === "") throw new ConfigError(`${name} is not set`);
  if (value !== value.trim() || /\s/.test(value)) throw new ConfigError(`${name} must not contain spaces`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new ConfigError(`${name} must use the postgres scheme`);
  }
  if (!url.hostname) throw new ConfigError(`${name} needs a host`);
  if (!url.pathname || url.pathname === "/") throw new ConfigError(`${name} needs a database`);
  if (url.search || url.hash) throw new ConfigError(`${name} must not carry a query or a fragment`);
  return value;
}

/** The URL for a process that cannot work without it. The message never repeats the value. */
export function loadDatabaseUrl(env: Record<string, string | undefined> = process.env): string {
  return parseDatabaseUrl(env[DATABASE_URL_ENV]);
}
