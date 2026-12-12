import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPermissions, parseSecrets, secretsFor } from "./secrets.ts";

const uid = process.getuid?.() ?? 0;

function privateFile(content: string, mode = 0o600) {
  const dir = mkdtempSync(join(tmpdir(), "omnipatrol-secrets-"));
  const path = join(dir, "omnipatrol-secrets.env");
  writeFileSync(path, content);
  chmodSync(path, mode);
  return { path, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

test("the names a caller asks for come back, and nothing else does", () => {
  const file = privateFile(
    "# the installation's secrets\nPATROL_OMNIPATROL_DATABASE_URL=postgres://u:p@127.0.0.1:5432/db\n\nPATROL_OMNIPATROL_OPERATOR_TOKEN=op\n",
  );
  try {
    expect(secretsFor(file.path, { names: ["PATROL_OMNIPATROL_DATABASE_URL"] }, uid)).toEqual([
      "PATROL_OMNIPATROL_DATABASE_URL=postgres://u:p@127.0.0.1:5432/db",
    ]);
    expect(secretsFor(file.path, {}, uid)).toHaveLength(2);
    expect(secretsFor(file.path, { names: ["PATROL_OMNIPATROL_PROJECT_TOKEN"] }, uid)).toEqual([]);
  } finally {
    file.remove();
  }
});

test("a file others can read, or another account owns, is refused", () => {
  const open = privateFile("PATROL_OMNIPATROL_APP_ID=1\n", 0o644);
  try {
    expect(() => secretsFor(open.path, {}, uid)).toThrow("must have mode 0600");
  } finally {
    open.remove();
  }
  expect(() => checkPermissions(0o600, uid + 1, uid, "/x")).toThrow("owned by the account");
  expect(() => checkPermissions(0o600, uid, uid, "/x")).not.toThrow();
});

test("a service that must not see a name asks for everything but it", () => {
  const file = privateFile(
    "PATROL_OMNIPATROL_READ_TOKEN=r\nPATROL_OMNIPATROL_APP_ID=1\nPATROL_OMNIPATROL_OPERATOR_TOKEN=o\n",
  );
  try {
    expect(
      secretsFor(file.path, { except: ["PATROL_OMNIPATROL_READ_TOKEN", "PATROL_OMNIPATROL_OPERATOR_TOKEN"] }, uid),
    ).toEqual(["PATROL_OMNIPATROL_APP_ID=1"]);
    expect(
      secretsFor(file.path, { names: ["PATROL_OMNIPATROL_APP_ID"], except: ["PATROL_OMNIPATROL_APP_ID"] }, uid),
    ).toEqual([]);
  } finally {
    file.remove();
  }
});

test("a line that is not a secret names its number and never its value", () => {
  const value = "do-not-repeat-me";
  const bad = `PATROL_OMNIPATROL_APP_ID=1\nAPP_KEY=${value}\n`;
  expect(() => parseSecrets(bad)).toThrow("line 2 is not a PATROL_* assignment");
  try {
    parseSecrets(bad);
  } catch (error) {
    expect(String(error)).not.toContain(value);
  }
  expect(() => parseSecrets("PATROL_OMNIPATROL_APP_ID=has space\n")).toThrow("line 1");
  expect(() => parseSecrets("PATROL_OMNIPATROL_APP_ID=\n")).toThrow("line 1");
});

test("the command prints the lines for the shell, and answers 78 when the file is wrong", () => {
  const file = privateFile("PATROL_OMNIPATROL_DATABASE_URL=postgres://u:p@127.0.0.1:5432/db\n");
  try {
    const good = Bun.spawnSync([process.execPath, join(import.meta.dir, "secrets.ts"), file.path]);
    expect(good.exitCode).toBe(0);
    expect(good.stdout.toString().trim()).toBe("PATROL_OMNIPATROL_DATABASE_URL=postgres://u:p@127.0.0.1:5432/db");
  } finally {
    file.remove();
  }
  const open = privateFile("PATROL_OMNIPATROL_APP_ID=1\n", 0o640);
  try {
    const refused = Bun.spawnSync([process.execPath, join(import.meta.dir, "secrets.ts"), open.path]);
    expect(refused.exitCode).toBe(78);
    expect(refused.stdout.toString()).toBe("");
    expect(refused.stderr.toString()).toContain("0600");
  } finally {
    open.remove();
  }
});
