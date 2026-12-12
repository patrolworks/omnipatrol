/**
 * The private file of the installation, read where its permission can be checked on any platform. `run.sh` asks for the
 * names a service reads and gets exactly those lines back: a secret never becomes an argument, and a message never
 * repeats a value.
 */
import { readFileSync, statSync } from "node:fs";

/** A secret the installation accepts: a name of the family, in capitals. */
const NAME = /^PATROL_[A-Z_]+$/;
/** Only the one who runs the service reads it. */
const MODE = 0o600;

export class SecretsError extends Error {}

/** The lines of the file, by name; a comment, a blank line and anything that is not a secret are refused or skipped. */
export function parseSecrets(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    const name = at === -1 ? "" : line.slice(0, at);
    const value = at === -1 ? "" : line.slice(at + 1);
    // The number is enough to point at the line: the value stays out of every message.
    if (!NAME.test(name) || value === "" || /\s/.test(value))
      throw new SecretsError(`line ${index + 1} is not a PATROL_* assignment`);
    found.set(name, value);
  }
  return found;
}

/** The file belongs to the account that runs the service, and nobody else reads it. */
export function checkPermissions(mode: number, owner: number, uid: number, path: string): void {
  if ((mode & 0o777) !== MODE) throw new SecretsError(`${path} must have mode 0600`);
  if (owner !== uid) throw new SecretsError(`${path} must be owned by the account that runs the service`);
}

/**
 * The `NAME=value` lines a caller asked for, in the order of the file, after both checks. `names` chooses what is read
 * and `except` removes what the caller must not see; both empty means the whole file.
 */
export function secretsFor(
  path: string,
  query: { names?: readonly string[]; except?: readonly string[] } = {},
  uid: number = process.getuid?.() ?? 0,
): string[] {
  const found = statSync(path);
  checkPermissions(found.mode, found.uid, uid, path);
  const parsed = parseSecrets(readFileSync(path, "utf8"));
  const hidden = new Set(query.except ?? []);
  const wanted = query.names?.length ? query.names : [...parsed.keys()];
  return wanted
    .filter((name) => parsed.has(name) && !hidden.has(name))
    .map((name) => `${name}=${parsed.get(name) ?? ""}`);
}

if (import.meta.main) {
  const [path = "", ...rest] = process.argv.slice(2);
  const at = rest.indexOf("--except");
  const names = at === -1 ? rest : rest.slice(0, at);
  const except = at === -1 ? [] : rest.slice(at + 1);
  if (path === "") {
    process.stderr.write("usage: secrets.ts <file> [NAME...] [--except NAME...]\n");
    process.exit(2);
  }
  try {
    for (const line of secretsFor(path, { names, except })) process.stdout.write(`${line}\n`);
  } catch (error) {
    process.stderr.write(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(78);
  }
}
