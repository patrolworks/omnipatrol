/** The only component with Git write access. Application content is never checked out or executed. */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@omnipatrol/kernel";
import { mirrorPath } from "../contextpatrol/contract/protocol.ts";
import { ForgeConflict, ForgeError } from "../forge/github/errors.ts";
import type { Code } from "../forge/ports.ts";
import {
  type CandidatePush,
  type CandidateRequest,
  PatchRejected,
  PublishConflict,
  type PublishedCandidate,
  type PublishRequest,
} from "../reconcile/ports.ts";
import { sanitize } from "../reconcile/trace.ts";
import { redact } from "../tracepatrol/redact.ts";
import { repoInstructions } from "./instructions.ts";

export const MAX_PATCH_BYTES = 10 * 1024 * 1024;
const PROTECTED = [
  ".github/**",
  ".forgejo/**",
  ".gitea/**",
  ".gitmodules",
  "**/.gitattributes",
  "**/CODEOWNERS",
  "**/.git/**",
];
const BASE_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_ATTR_NOSYSTEM: "1",
};
const FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "credential.helper=",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.protectHFS=true",
  "-c",
  "core.protectNTFS=true",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "gc.auto=0",
];

export type Author = { name: string; email: string };
export type Commit = { commit_sha: string; tree_sha: string; patch_sha256: string; files: string[] };

export class GitFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitFailed";
  }
}

export const gitRun = {
  exec(
    args: string[],
    input: Uint8Array | null,
    env: Record<string, string>,
  ): { code: number; stdout: Buffer; stderr: Buffer } {
    const result = spawnSync(args[0] ?? "git", args.slice(1), { input: input ?? undefined, env });
    const stderr = result.stderr && result.stderr.length > 0 ? result.stderr : Buffer.from(result.error?.message ?? "");
    return { code: result.status ?? 1, stdout: result.stdout ?? Buffer.alloc(0), stderr };
  },
};

export function git(repo: string, args: string[], data?: Uint8Array, env?: Record<string, string>): Buffer {
  const result = gitRun.exec(["git", ...FLAGS, "--git-dir", repo, ...args], data ?? null, { ...BASE_ENV, ...env });
  if (result.code !== 0) throw new GitFailed(`git ${args[0] ?? ""}: ${result.stderr.toString("utf8").slice(0, 300)}`);
  return result.stdout;
}

function glob(pattern: string): RegExp {
  let out = "";
  let index = 0;
  while (index < pattern.length) {
    if (pattern.startsWith("**/", index)) {
      out += "(?:.*/)?";
      index += 3;
    } else if (pattern.startsWith("**", index)) {
      out += ".*";
      index += 2;
    } else if (pattern[index] === "*") {
      out += "[^/]*";
      index += 1;
    } else if (pattern[index] === "?") {
      out += "[^/]";
      index += 1;
    } else {
      out += pattern[index]?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") ?? "";
      index += 1;
    }
  }
  return new RegExp(`^${out}$`, "s");
}

function matches(path: string, patterns: readonly string[], fold: boolean): boolean {
  const norm = (value: string) => {
    const composed = value.normalize("NFC");
    return fold ? composed.toLowerCase() : composed;
  };
  return patterns.some((pattern) => glob(norm(pattern)).test(norm(path)));
}

function changes(repo: string, base: string, env: Record<string, string>): [string, string, string][] {
  const raw = git(repo, ["diff-index", "--cached", "--raw", "-z", "--no-renames", base], undefined, env);
  const parts = splitZero(raw);
  const out: [string, string, string][] = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const meta = parts[index] ?? Buffer.alloc(0);
    const path = parts[index + 1] ?? Buffer.alloc(0);
    const fields = meta.toString("utf8").replace(/^:/, "").split(" ");
    const oldMode = fields[0] ?? "";
    const newMode = fields[1] ?? "";
    try {
      out.push([oldMode, newMode, new TextDecoder("utf-8", { fatal: true }).decode(path)]);
    } catch {
      throw new PatchRejected("path", [path.toString("utf8")]);
    }
  }
  return out;
}

function validate(rows: [string, string, string][], policy: CandidateRequest["policy"]): void {
  const paths = rows.map(([, , path]) => path);
  if (paths.length === 0) throw new PatchRejected("empty");
  if (paths.length > (policy.max_files ?? 500)) throw new PatchRejected("too_many_files", paths);
  const reject = (code: string, bad: string[]) => {
    if (bad.length > 0) throw new PatchRejected(code, bad);
  };
  const unsafe = (path: string) =>
    path.startsWith("/") ||
    path.split("/").some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git") ||
    [...path].some((char) => char.charCodeAt(0) < 32);
  reject("path", paths.filter(unsafe));
  reject(
    "gitlink",
    rows.filter(([oldMode, newMode]) => oldMode === "160000" || newMode === "160000").map(([, , path]) => path),
  );
  reject(
    "symlink",
    rows.filter(([oldMode, newMode]) => oldMode === "120000" || newMode === "120000").map(([, , path]) => path),
  );
  const allow = policy.allow_protected ?? [];
  reject(
    "protected",
    paths.filter((path) => matches(path, PROTECTED, true) && !matches(path, allow, false)),
  );
  reject(
    "out_of_scope",
    paths.filter((path) => !matches(path, policy.scope, false) && !matches(path, allow, false)),
  );
}

export function commitPatch(
  bare: string,
  baseSha: string,
  patch: Uint8Array,
  policy: CandidateRequest["policy"],
  message: string,
  author: Author,
  date?: number,
): Commit {
  if (patch.byteLength > MAX_PATCH_BYTES) throw new PatchRejected("too_large");
  if (new TextDecoder().decode(patch).trim().length === 0) throw new PatchRejected("empty");
  const tmp = mkdtempSync(join(tmpdir(), "patrol-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(tmp, "index") };
    git(bare, ["read-tree", baseSha], undefined, env);
    try {
      git(bare, ["apply", "--cached", "--check", "--whitespace=nowarn", "-"], patch, env);
      git(bare, ["apply", "--cached", "--whitespace=nowarn", "-"], patch, env);
    } catch (exc) {
      throw new PatchRejected("does_not_apply", [exc instanceof Error ? exc.message : "apply"]);
    }
    const rows = changes(bare, baseSha, env);
    validate(rows, policy);
    const tree = git(bare, ["write-tree"], undefined, env).toString("utf8").trim();
    const stamp = `${date ?? Math.floor(Date.now() / 1000)} +0000`;
    const who: Record<string, string> = {};
    for (const role of ["AUTHOR", "COMMITTER"]) {
      who[`GIT_${role}_NAME`] = author.name;
      who[`GIT_${role}_EMAIL`] = author.email;
      who[`GIT_${role}_DATE`] = stamp;
    }
    const sha = git(bare, ["commit-tree", tree, "-p", baseSha], Buffer.from(message, "utf8"), { ...env, ...who })
      .toString("utf8")
      .trim();
    return { commit_sha: sha, tree_sha: tree, patch_sha256: sha256Hex(patch), files: rows.map(([, , path]) => path) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export class GitPublisher {
  constructor(
    private readonly code: Code,
    private readonly mirrorDir: string,
    private readonly token: (repo: string) => Promise<string>,
    private readonly author: Author | ((repo: string) => Author),
    private readonly remoteUrl: (repo: string) => string = (repo) => `https://github.com/${repo}.git`,
    private readonly username: (repo: string) => string = () => "x-access-token",
  ) {}

  async pushCandidate(req: CandidateRequest): Promise<CandidatePush> {
    if (!req.branch.startsWith("patrol/cand/")) throw new PublishConflict(`${req.branch} is not a candidate branch`);
    const token = await this.token(req.repo);
    const mirror = await this.sync(req.repo, token);
    const message = `${req.title}\n\nPatrol-Execution: ${req.execution_id}\nPatrol-Patch: ${sha256Hex(req.patch)}\n`;
    const remote = await this.code.branchSha(req.repo, req.branch);
    if (remote != null) {
      const body = git(mirror, ["log", "-1", "--format=%B", remote]).toString("utf8");
      if (body.split("\n").includes(`Patrol-Execution: ${req.execution_id}`)) {
        const tree = git(mirror, ["rev-parse", `${remote}^{tree}`])
          .toString("utf8")
          .trim();
        return { branch: req.branch, commit_sha: remote, tree_sha: tree };
      }
    }
    const author = typeof this.author === "function" ? this.author(req.repo) : this.author;
    const commit = commitPatch(mirror, req.base, req.patch, req.policy, message, author);
    await this.push(mirror, req.repo, commit.commit_sha, req.branch, token, remote);
    return { branch: req.branch, commit_sha: commit.commit_sha, tree_sha: commit.tree_sha };
  }

  async publish(req: PublishRequest): Promise<PublishedCandidate> {
    if (req.issue === 0) throw new PublishConflict("invalid issue number");
    const branch = req.branch ?? `patrol/issue-${req.issue}`;
    if (!/^patrol\/issue-(?:P-)?[1-9]\d*$/.test(branch)) throw new PublishConflict("invalid delivery branch");
    const token = await this.token(req.repo);
    const mirror = await this.sync(req.repo, token);
    let tree: string;
    try {
      tree = git(mirror, ["rev-parse", `${req.commit_sha}^{tree}`])
        .toString("utf8")
        .trim();
    } catch (exc) {
      if (exc instanceof GitFailed)
        throw new PublishConflict(`winner commit ${req.commit_sha.slice(0, 12)} is not in the repository`);
      throw exc;
    }
    if (tree !== req.tree_sha) {
      throw new PublishConflict(
        `winner tree ${tree.slice(0, 12)} differs from the one that passed CI (${req.tree_sha.slice(0, 12)})`,
      );
    }
    const remote = await this.code.branchSha(req.repo, branch);
    if (remote != null && remote !== req.expected_remote && remote !== req.commit_sha) {
      throw new PublishConflict(`${branch} moved to ${remote.slice(0, 12)} outside Patrol`);
    }
    if (remote !== req.commit_sha) await this.push(mirror, req.repo, req.commit_sha, branch, token, remote);
    if ((await this.code.branchSha(req.repo, branch)) !== req.commit_sha) {
      throw new PublishConflict(`${branch} is not at the pushed commit`);
    }
    const [defaultBranch] = await this.code.defaultBranch(req.repo);
    const body = sanitize(redact(req.body ?? "")).slice(0, 60_000);
    try {
      const pr = await this.code.ensureDraftPr(req.repo, branch, defaultBranch, req.title, body);
      return { commit_sha: req.commit_sha, tree_sha: tree, pr_number: pr.number, url: pr.url };
    } catch (exc) {
      if (exc instanceof ForgeConflict) throw new PublishConflict(exc.message);
      throw exc;
    }
  }

  async deleteBranch(repo: string, branch: string): Promise<void> {
    if (!branch.startsWith("patrol/cand/")) throw new PublishConflict(`refusing to delete ${branch}`);
    const token = await this.token(repo);
    const mirror = await this.sync(repo, token);
    try {
      await this.remote(["push", "-q", this.remoteUrl(repo), `:refs/heads/${branch}`], mirror, token, repo);
    } catch (exc) {
      if (!(exc instanceof GitFailed) || !exc.message.includes("remote ref does not exist")) {
        throw new PublishConflict(exc instanceof Error ? exc.message : "delete");
      }
    }
  }

  async diff(repo: string, base: string, head: string): Promise<Uint8Array> {
    const mirror = await this.sync(repo, await this.token(repo));
    return git(mirror, [
      "diff",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
      "--end-of-options",
      `${base}..${head}`,
      "--",
    ]);
  }

  async bundle(repo: string, sha: string): Promise<Uint8Array> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new PublishConflict("invalid bundle commit");
    const tmp = mkdtempSync(join(tmpdir(), "patrol-bundle-"));
    try {
      const mirror = await this.sync(repo, await this.token(repo));
      const isolated = join(tmp, "repo.git");
      git(isolated, ["init", "-q", "--bare"]);
      git(isolated, ["fetch", "-q", "--no-tags", mirror, sha]);
      git(isolated, ["update-ref", "refs/heads/patrol-snapshot", sha]);
      const path = join(tmp, "source.bundle");
      git(isolated, ["bundle", "create", path, "refs/heads/patrol-snapshot"]);
      return readFileSync(path);
    } catch (error) {
      if (error instanceof GitFailed)
        throw new ForgeError(`unable to export checkout ${sha.slice(0, 12)}: ${error.message}`);
      throw error;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** The repository's instructions at `sha`, read from the mirror, which fetches the commit when it lacks it. */
  async instructions(repo: string, sha: string): Promise<Uint8Array | null> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new GitFailed("Invalid instructions commit");
    const token = await this.token(repo);
    const mirror = await this.sync(repo, token);
    try {
      git(mirror, ["cat-file", "-e", `${sha}^{commit}`]);
    } catch {
      await this.remote(["fetch", "-q", "--no-tags", this.remoteUrl(repo), sha], mirror, token, repo);
    }
    return repoInstructions(mirror, sha);
  }

  /** Initializes or updates bare mirrors for all configured repositories at startup, reporting per-repo failures. */
  async syncAll(
    repos: readonly string[],
    onError?: (repo: string, message: string) => void,
    signal?: AbortSignal,
    onSynced?: (repo: string) => void,
  ): Promise<void> {
    for (const repo of repos) {
      if (signal?.aborted) return;
      try {
        const token = await this.token(repo);
        await this.sync(repo, token, signal, true);
        onSynced?.(repo);
      } catch (exc) {
        onError?.(repo, exc instanceof Error ? exc.message : "sync failed");
      }
    }
  }

  async refreshContextMirror(repo: string, sha: string, signal: AbortSignal): Promise<void> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new GitFailed("Invalid context commit");
    signal.throwIfAborted();
    const token = await this.token(repo);
    signal.throwIfAborted();
    const mirror = await this.sync(repo, token, signal, true);
    try {
      git(mirror, ["cat-file", "-e", `${sha}^{commit}`]);
    } catch {
      await this.remote(["fetch", "-q", "--no-tags", this.remoteUrl(repo), sha], mirror, token, repo, signal);
    }
  }

  /**
   * Fetch the mirror up to date and, when `requireHead` is set (only `syncAll` and `refreshContextMirror` pass
   * it), refuse a mirror whose HEAD cannot be resolved. Publish and push paths call this without it: they work on
   * refs and commits, so an unborn HEAD must not break them — the failure surfaces where a mirror is proven.
   */
  private async sync(repo: string, token: string, signal?: AbortSignal, requireHead = false): Promise<string> {
    const mirror = mirrorPath(this.mirrorDir, repo);
    if (!existsSync(mirror)) {
      mkdirSync(this.mirrorDir, { recursive: true, mode: 0o700 });
      git(mirror, ["init", "-q", "--bare"]);
    }
    await this.remote(
      ["fetch", "-q", "--no-tags", "--prune", this.remoteUrl(repo), "+refs/heads/*:refs/remotes/origin/*"],
      mirror,
      token,
      repo,
      signal,
    );
    // A bare repository made by `init` has an unborn `master` for HEAD. ContextPatrol reads a repository's history from
    // HEAD, so it must lead to the default branch that was just fetched. The branch comes from an anonymous
    // `ls-remote --symref` (no API, no token); `code.defaultBranch` is only the fallback when ls-remote does not say.
    // A HEAD that still does not resolve is a reported error only on the paths that prove the mirror (`syncAll`,
    // `refreshContextMirror`); publish and push paths ignore it, because they never read HEAD.
    let base = await this.lsRemoteHead(repo, signal).catch(() => null);
    if (!base) {
      try {
        [base] = await this.code.defaultBranch(repo);
      } catch {
        base = null;
      }
    }
    if (!base) {
      if (requireHead) throw new GitFailed(`mirror ${repo}: cannot resolve the default branch`);
      return mirror;
    }
    git(mirror, ["symbolic-ref", "HEAD", `refs/remotes/origin/${base}`]);
    try {
      git(mirror, ["rev-parse", "--verify", "HEAD^{commit}"]);
    } catch {
      if (requireHead) throw new GitFailed(`mirror ${repo}: HEAD does not resolve to a commit`);
    }
    return mirror;
  }

  private async push(
    mirror: string,
    repo: string,
    source: string,
    branch: string,
    token: string,
    expected: string | null,
  ): Promise<void> {
    const ref = `refs/heads/${branch}`;
    try {
      await this.remote(
        ["push", "-q", `--force-with-lease=${ref}:${expected ?? ""}`, this.remoteUrl(repo), `${source}:${ref}`],
        mirror,
        token,
        repo,
      );
    } catch (exc) {
      throw new PublishConflict(exc instanceof Error ? exc.message : "push");
    }
  }

  /** The default branch `ls-remote --symref` advertises for HEAD, asked anonymously (never with a token). */
  private async lsRemoteHead(repo: string, signal?: AbortSignal): Promise<string | null> {
    const out = (
      await this.remote(
        ["ls-remote", "--symref", this.remoteUrl(repo), "HEAD"],
        mirrorPath(this.mirrorDir, repo),
        "",
        repo,
        signal,
      )
    ).toString("utf8");
    return /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(out)?.[1] ?? null;
  }

  private async remote(
    args: string[],
    mirror: string,
    token: string,
    repo: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const run = async (args: string[], env?: Record<string, string>): Promise<Buffer> => {
      if (!signal) return git(mirror, args, undefined, env);
      signal.throwIfAborted();
      const child = Bun.spawn(["git", ...FLAGS, "--git-dir", mirror, ...args], {
        env: { ...BASE_ENV, ...env },
        signal,
        stdout: "pipe",
        stderr: "ignore",
      });
      const stdout = Buffer.from(await new Response(child.stdout).arrayBuffer());
      if ((await child.exited) !== 0) throw new GitFailed("Context mirror fetch failed");
      return stdout;
    };
    if (!token) {
      const localArgs =
        args[0] === "push" && this.remoteUrl(repo).startsWith("/")
          ? [
              "push",
              "--receive-pack=git -c core.hooksPath=/dev/null -c receive.procReceiveRefs= receive-pack",
              ...args.slice(1),
            ]
          : args;
      return run(localArgs);
    }
    const tmp = mkdtempSync(join(tmpdir(), "patrol-askpass-"));
    try {
      const helper = join(tmp, "askpass");
      writeFileSync(
        helper,
        '#!/bin/sh\ncase "$1" in Username*) printf \'%s\\n\' "$PATROL_OMNIPATROL_GIT_USERNAME" ;; *) printf \'%s\\n\' "$PATROL_OMNIPATROL_GIT_TOKEN" ;; esac\n',
      );
      chmodSync(helper, 0o700);
      return await run(args, {
        GIT_ASKPASS: helper,
        PATROL_OMNIPATROL_GIT_TOKEN: token,
        PATROL_OMNIPATROL_GIT_USERNAME: this.username(repo),
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
}

function splitZero(data: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < data.length; index += 1) {
    if (data[index] !== 0) continue;
    parts.push(data.subarray(start, index));
    start = index + 1;
  }
  if (start < data.length) parts.push(data.subarray(start));
  return parts;
}
