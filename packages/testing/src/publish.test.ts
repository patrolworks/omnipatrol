/** GitPublisher against a local bare repo. The token stays out of argv and out of the mirror. */

import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CandidateRequest,
  GitPublisher,
  gitRun,
  PatchRejected,
  PublishConflict,
  type PublishRequest,
} from "@omnipatrol/host";
import { FakeForge } from "./fakes/github.ts";

const TOKEN = "ghs_supersecrettoken";
const AUTHOR = { name: "patrol[bot]", email: "patrol@example.com" };
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[], data?: Uint8Array): Buffer {
  const result = spawnSync(
    "git",
    ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    {
      input: data,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  );
  if (result.status !== 0) throw new Error(result.stderr?.toString("utf8") || result.error?.message || "git failed");
  return result.stdout ?? Buffer.alloc(0);
}

class Repo {
  readonly work: string;
  readonly bare: string;
  readonly base: string;

  constructor(tmp: string) {
    this.work = join(tmp, "w");
    this.bare = join(tmp, "bare.git");
    mkdirSync(this.work);
    git(this.work, ["init", "-q", "-b", "main"]);
    writeFileSync(join(this.work, "a.txt"), "a\n");
    git(this.work, ["add", "-A"]);
    git(this.work, ["commit", "-qm", "base"]);
    this.base = git(this.work, ["rev-parse", "HEAD"]).toString("utf8").trim();
    git(tmp, ["clone", "-q", "--bare", this.work, this.bare]);
  }

  patch(): Uint8Array {
    git(this.work, ["add", "-A", "-f"]);
    return git(this.work, ["diff", "--cached", "--binary", "HEAD"]);
  }

  show(sha: string, path: string): Buffer {
    return git(this.bare, ["show", `${sha}:${path}`]);
  }
}

function change(repo: Repo, text: string): Uint8Array {
  writeFileSync(join(repo.work, "a.txt"), text);
  return repo.patch();
}

function cand(repo: Repo, patch: Uint8Array, slot = "A", execution = "e-1", base?: string): CandidateRequest {
  return {
    card_id: "o/r#1",
    execution_id: execution,
    repo: "o/r",
    branch: `patrol/cand/1-g1-a1-${slot}`,
    base: base ?? repo.base,
    title: "Patrol: issue #1",
    patch,
    policy: { scope: ["**"] },
  };
}

function request(
  repo: string,
  issue: number,
  title: string,
  commit: string,
  tree: string,
  expected: string | null,
  body = "",
): PublishRequest {
  return { repo, issue, title, commit_sha: commit, tree_sha: tree, expected_remote: expected, body };
}

function setup(): { repo: Repo; forge: FakeForge; pub: GitPublisher; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "patrol-publish-"));
  dirs.push(tmp);
  const repo = new Repo(tmp);
  const forge = new FakeForge();
  forge.defaultBranchSha = repo.base;
  forge.branchSha = async (_name, branch) => {
    const out = spawnSync("git", ["-C", repo.bare, "rev-parse", "-q", "--verify", `refs/heads/${branch}`], {
      encoding: "utf8",
    });
    const sha = out.stdout.trim();
    return sha.length > 0 ? sha : null;
  };
  const pub = new GitPublisher(
    forge,
    join(tmp, "mirrors"),
    async () => TOKEN,
    AUTHOR,
    () => `file://${repo.bare}`,
  );
  return { repo, forge, pub, tmp };
}

test("candidate push creates its branch", async () => {
  const { repo, forge, pub } = setup();
  const pushed = await pub.pushCandidate(cand(repo, change(repo, "1\n")));
  expect(await forge.branchSha("o/r", pushed.branch)).toBe(pushed.commit_sha);
  expect(repo.show(pushed.commit_sha, "a.txt").toString("utf8")).toBe("1\n");
});

test("candidate push is idempotent after a crash", async () => {
  const { repo, pub } = setup();
  const spec = cand(repo, change(repo, "1\n"));
  const first = await pub.pushCandidate(spec);
  expect(await pub.pushCandidate(spec)).toEqual(first);
});

test("candidate rejections push nothing", async () => {
  const { repo, forge, pub } = setup();
  await expect(pub.pushCandidate(cand(repo, new Uint8Array()))).rejects.toBeInstanceOf(PatchRejected);
  expect(await forge.branchSha("o/r", "patrol/cand/1-g1-a1-A")).toBeNull();
});

test("only candidate branches can be pushed or deleted", async () => {
  const { repo, pub } = setup();
  const spec = { ...cand(repo, change(repo, "1\n")), branch: "main" };
  await expect(pub.pushCandidate(spec)).rejects.toBeInstanceOf(PublishConflict);
  await expect(pub.deleteBranch("o/r", "patrol/issue-1")).rejects.toBeInstanceOf(PublishConflict);
});

test("publish points the issue branch at the winner", async () => {
  const { repo, forge, pub } = setup();
  const pushed = await pub.pushCandidate(cand(repo, change(repo, "1\n")));
  const published = await pub.publish(
    request("o/r", 1, "Patrol: issue #1", pushed.commit_sha, pushed.tree_sha, null, "Closes #1"),
  );
  expect(await forge.branchSha("o/r", "patrol/issue-1")).toBe(pushed.commit_sha);
  expect(published.pr_number).toBe(forge.prs[0]?.number ?? 0);
});

test("publish refuses a different tree", async () => {
  const { repo, pub } = setup();
  const pushed = await pub.pushCandidate(cand(repo, change(repo, "1\n")));
  await expect(pub.publish(request("o/r", 1, "t", pushed.commit_sha, "0".repeat(40), null))).rejects.toThrow(/differs/);
});

test("publish refuses an issue branch moved outside patrol", async () => {
  const { repo, forge, pub } = setup();
  const first = await pub.pushCandidate(cand(repo, change(repo, "1\n")));
  const second = await pub.pushCandidate(cand(repo, change(repo, "2\n"), "B", "e-2"));
  await pub.publish(request("o/r", 1, "t", first.commit_sha, first.tree_sha, null));
  await expect(pub.publish(request("o/r", 1, "t", second.commit_sha, second.tree_sha, "f".repeat(40)))).rejects.toThrow(
    /outside Patrol/,
  );
  const rework = await pub.publish(request("o/r", 1, "t", second.commit_sha, second.tree_sha, first.commit_sha));
  expect(rework.commit_sha).toBe(second.commit_sha);
  expect(await forge.branchSha("o/r", "patrol/issue-1")).toBe(second.commit_sha);
});

test("delete candidate branch twice is fine", async () => {
  const { repo, forge, pub } = setup();
  const pushed = await pub.pushCandidate(cand(repo, change(repo, "1\n")));
  await pub.deleteBranch("o/r", pushed.branch);
  await pub.deleteBranch("o/r", pushed.branch);
  expect(await forge.branchSha("o/r", pushed.branch)).toBeNull();
});

test("rework candidate builds on its previous candidate", async () => {
  const { repo, pub } = setup();
  const first = await pub.pushCandidate(cand(repo, change(repo, "1\n")));
  writeFileSync(join(repo.work, "a.txt"), "1\n");
  git(repo.work, ["commit", "-qam", "x"]);
  writeFileSync(join(repo.work, "a.txt"), "1\n2\n");
  const spec = { ...cand(repo, repo.patch(), "A", "e-3"), branch: "patrol/cand/1-g1-a2-A", base: first.commit_sha };
  const pushed = await pub.pushCandidate(spec);
  expect(repo.show(pushed.commit_sha, "a.txt").toString("utf8")).toBe("1\n2\n");
});

test("token never appears in argv or the mirror", async () => {
  const { repo, pub, tmp } = setup();
  const seen: [string[], Record<string, string>][] = [];
  const real = gitRun.exec;
  gitRun.exec = (args, input, env) => {
    seen.push([args, env]);
    return real.call(gitRun, args, input, env);
  };
  try {
    const pushed = await pub.pushCandidate(cand(repo, change(repo, "1\n")));
    await pub.publish(request("o/r", 1, "t", pushed.commit_sha, pushed.tree_sha, null));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(([argv]) => !argv.join(" ").includes("ghs_"))).toBe(true);
    const withToken = seen
      .filter(([, env]) => Object.values(env).some((value) => value.includes("ghs_")))
      .map(([argv]) => argv);
    expect(withToken.length).toBeGreaterThan(0);
    expect(withToken.every((argv) => argv.includes("fetch") || argv.includes("push"))).toBe(true);
    for (const path of filesUnder(join(tmp, "mirrors"))) expect(readFileSync(path).includes("ghs_")).toBe(false);
  } finally {
    gitRun.exec = real;
  }
});

test("pull request body is sanitized", async () => {
  const { repo, forge, pub } = setup();
  const bodies: string[] = [];
  const original = forge.ensureDraftPr.bind(forge);
  forge.ensureDraftPr = async (name, branch, base, title, body) => {
    bodies.push(body);
    return original(name, branch, base, title, body);
  };
  const pushed = await pub.pushCandidate(cand(repo, change(repo, "1\n")));
  await pub.publish(
    request("o/r", 1, "t", pushed.commit_sha, pushed.tree_sha, null, `Closes #1 @octocat ghp_${"a".repeat(36)}`),
  );
  const body = bodies[0] ?? "";
  expect(body).toContain("Closes #1");
  expect(body).not.toContain("@octocat");
  expect(body).not.toContain("ghp_");
});

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

test("refreshing code context reuses the authenticated mirror without embedding the credential", async () => {
  const { repo, pub, tmp } = setup();
  await pub.refreshContextMirror("o/r", repo.base, AbortSignal.timeout(3000));
  const mirror = join(tmp, "mirrors/o__r.git");
  expect(git(mirror, ["show", `${repo.base}:a.txt`]).toString()).toBe("a\n");
  expect(readFileSync(join(mirror, "config"), "utf8")).not.toContain(TOKEN);
  // ContextPatrol lists a repository's history from the mirror's HEAD, so it must lead to the default branch.
  expect(git(mirror, ["rev-list", "--count", "HEAD"]).toString().trim()).not.toBe("0");
  const cancelled = AbortSignal.abort();
  await expect(pub.refreshContextMirror("o/r", repo.base, cancelled)).rejects.toThrow();
});

test("syncAll initializes missing mirrors, points HEAD to default branch, updates existing mirrors, and continues after per-repo errors", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "patrol-syncall-"));
  dirs.push(tmp);
  const d1 = join(tmp, "r1");
  const d2 = join(tmp, "r2");
  mkdirSync(d1);
  mkdirSync(d2);
  const r1 = new Repo(d1);
  const r2 = new Repo(d2);
  const forge = new FakeForge();
  forge.defaultBranchSha = r1.base;
  const pub = new GitPublisher(
    forge,
    join(tmp, "mirrors"),
    async () => TOKEN,
    AUTHOR,
    (name) => {
      if (name === "o/r") return `file://${r1.bare}`;
      if (name === "o/r2") return `file://${r2.bare}`;
      return join(tmp, "does-not-exist.git");
    },
  );
  const errors: [string, string][] = [];
  await pub.syncAll(["o/r", "o/bad", "o/r2"], (repo, message) => errors.push([repo, message]));
  expect(errors.length).toBe(1);
  expect(errors[0]?.[0]).toBe("o/bad");

  const mirror1 = join(tmp, "mirrors/o__r.git");
  const mirror2 = join(tmp, "mirrors/o__r2.git");
  expect(existsSync(mirror1)).toBe(true);
  expect(existsSync(mirror2)).toBe(true);
  expect(git(mirror1, ["symbolic-ref", "HEAD"]).toString().trim()).toBe("refs/remotes/origin/main");
  expect(git(mirror1, ["rev-parse", "HEAD"]).toString().trim()).toBe(r1.base);
  expect(git(mirror2, ["rev-parse", "HEAD"]).toString().trim()).toBe(r2.base);

  // Advance upstream default branch and verify syncAll pulls it into the existing mirror.
  writeFileSync(join(r1.work, "b.txt"), "b\n");
  git(r1.work, ["add", "b.txt"]);
  git(r1.work, ["commit", "-qm", "second"]);
  git(r1.work, ["push", "-q", r1.bare, "main:main"]);
  const nextSha = git(r1.work, ["rev-parse", "HEAD"]).toString().trim();

  await pub.syncAll(["o/r"]);
  expect(git(mirror1, ["rev-parse", "HEAD"]).toString().trim()).toBe(nextSha);
});

test("syncAll resolves HEAD by anonymous ls-remote --symref without calling defaultBranch", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "patrol-syncall-lsremote-"));
  dirs.push(tmp);
  const dir = join(tmp, "r");
  mkdirSync(dir);
  const r = new Repo(dir);
  const forge = new FakeForge();
  forge.defaultBranchSha = r.base;
  let calls = 0;
  forge.defaultBranch = async () => {
    calls += 1;
    throw new Error("defaultBranch must not be called");
  };
  const pub = new GitPublisher(
    forge,
    join(tmp, "mirrors"),
    async () => "",
    AUTHOR,
    () => `file://${r.bare}`,
  );
  const errors: [string, string][] = [];
  await pub.syncAll(["o/r"], (repo, message) => errors.push([repo, message]));
  expect(errors).toEqual([]);
  expect(calls).toBe(0);
  const mirror = join(tmp, "mirrors/o__r.git");
  expect(git(mirror, ["symbolic-ref", "HEAD"]).toString().trim()).toBe("refs/remotes/origin/main");
  expect(git(mirror, ["rev-parse", "HEAD"]).toString().trim()).toBe(r.base);
});

test("syncAll reports an unresolvable HEAD through onError, naming the repository", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "patrol-syncall-nohead-"));
  dirs.push(tmp);
  const empty = join(tmp, "empty.git");
  spawnSync("git", ["init", "-q", "--bare", empty]);
  const forge = new FakeForge();
  forge.defaultBranch = async () => {
    throw new Error("no default branch");
  };
  const pub = new GitPublisher(
    forge,
    join(tmp, "mirrors"),
    async () => "",
    AUTHOR,
    () => `file://${empty}`,
  );
  const errors: [string, string][] = [];
  await pub.syncAll(["o/r"], (repo, message) => errors.push([repo, message]));
  expect(errors.length).toBe(1);
  expect(errors[0]?.[0]).toBe("o/r");
  expect(errors[0]?.[1]).toContain("o/r");
});

test("the HEAD failure is confined to syncAll and refreshContextMirror, not the publish paths", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "patrol-head-confined-"));
  dirs.push(tmp);
  const empty = join(tmp, "empty.git");
  spawnSync("git", ["init", "-q", "--bare", empty]);
  const forge = new FakeForge();
  forge.defaultBranch = async () => {
    throw new Error("no default branch");
  };
  const pub = new GitPublisher(
    forge,
    join(tmp, "mirrors"),
    async () => "",
    AUTHOR,
    () => `file://${empty}`,
  );
  // A publish-path sync tolerates the unresolvable HEAD: deleting a candidate branch that is not there is a no-op.
  await pub.deleteBranch("o/r", "patrol/cand/x");
  // The paths that prove the mirror still refuse it.
  await expect(pub.refreshContextMirror("o/r", "a".repeat(40), new AbortController().signal)).rejects.toThrow(
    /default branch|HEAD/,
  );
});
