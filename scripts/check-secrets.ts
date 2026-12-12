#!/usr/bin/env bun
/** Fails when a tracked file holds what looks like a real token. Names the file and the kind, never the value. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PATTERNS: [string, RegExp][] = [
  ["github pat", /\bgithub_pat_[A-Za-z0-9_]{16,}\b/],
  ["github token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ["sk key", /\bsk-(?:proj-|ant-|live-)[A-Za-z0-9_-]{20,}\b/],
  ["private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
];

export function findSecrets(files: { path: string; source: string }[]): string[] {
  return files.flatMap(({ path, source }) =>
    PATTERNS.filter(([, pattern]) => pattern.test(source)).map(([kind]) => `${path}: ${kind}`),
  );
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const files = Bun.spawnSync(["git", "-C", root, "ls-files"])
    .stdout.toString()
    .split("\n")
    .filter((path) => path && existsSync(join(root, path)))
    .map((path) => ({ path, source: readFileSync(join(root, path), "utf8") }));
  const found = findSecrets(files);
  if (found.length > 0) {
    console.error(`secret check failed:\n${found.join("\n")}`);
    process.exit(1);
  }
  console.log("check:secrets ok");
}
