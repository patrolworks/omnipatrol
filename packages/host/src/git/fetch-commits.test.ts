import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchCommits } from "./fetch-commits.ts";

const SHA = "a".repeat(40);
const saved = process.env.PATH;
const dirs: string[] = [];

afterEach(() => {
  process.env.PATH = saved;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("the fetch resets the credential helpers, so a service never waits on the system keychain", async () => {
  const bin = mkdtempSync(join(tmpdir(), "fake-git-"));
  const work = mkdtempSync(join(tmpdir(), "fetch-work-"));
  dirs.push(bin, work);
  const log = join(bin, "calls.log");
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$@" >> "${log}"\n`);
  chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  await fetchCommits({ url: "https://example.test/o/r.git", username: "x", token: "", shas: [SHA], dir: work });
  const calls = readFileSync(log, "utf8").trim().split("\n");
  const fetch = calls.find((line) => line.includes("fetch"));
  expect(fetch).toContain("-c credential.helper= ");
  expect(fetch).toContain(`${SHA}:refs/patrol/${SHA}`);
});

test("two commits of one branch are fetched with the history that joins them, so the merge base resolves", async () => {
  process.env.PATH = saved;
  const src = mkdtempSync(join(tmpdir(), "fetch-src-"));
  const work = mkdtempSync(join(tmpdir(), "fetch-work-"));
  dirs.push(src, work);
  const git = (cwd: string, ...args: string[]) => {
    const out = Bun.spawnSync(
      ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
      { cwd, env: { PATH: saved ?? "", HOME: cwd } },
    );
    if (out.exitCode !== 0) throw new Error(out.stderr.toString());
    return out.stdout.toString().trim();
  };
  git(src, "init", "-q", "-b", "main");
  writeFileSync(join(src, "a"), "1");
  git(src, "add", "a");
  git(src, "commit", "-q", "-m", "base");
  const base = git(src, "rev-parse", "HEAD");
  writeFileSync(join(src, "a"), "2");
  git(src, "commit", "-q", "-am", "head");
  const head = git(src, "rev-parse", "HEAD");
  await fetchCommits({ url: src, username: "", token: "", shas: [base, head], dir: work });
  expect(git(join(work), "merge-base", base, head)).toBe(base);
});
