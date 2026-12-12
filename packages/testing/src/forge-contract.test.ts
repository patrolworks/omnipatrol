import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Code, Issues } from "@omnipatrol/host";
import { ForgejoClient } from "../../host/src/forge/forgejo/client.ts";
import { GitHubClient } from "../../host/src/forge/github/client.ts";
import { LocalCode } from "../../host/src/forge/local/code.ts";
import { FakeForge } from "./fakes/github.ts";
import { FakeRuntime } from "./fakes/runtime.ts";
import { removeWorld, tempWorld } from "./world.ts";

type Forge = { code: Code; issues: Issues | null; known: string[]; seed(n: number): void };

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

function makeFake(): Forge {
  const forge = new FakeForge();
  forge.strictChecks = true;
  return {
    code: forge as unknown as Code,
    issues: forge as unknown as Issues,
    known: [],
    seed: (n) => forge.add(n, { repo: "lab/app" }),
  };
}

/** A runtime that can check out the bundle the local backend sends to its check sandbox. */
async function makeLocal(): Promise<Forge> {
  const dir = mkdtempSync(join(tmpdir(), "forge-contract-repo-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "x"), "");
  git("add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "initial");
  const backend = { kind: "local" as const, path: dir, branch: "main", checks: { test: ["true"] } };
  const world = await tempWorld({ repos: { "lab/app": { backend } } });
  cleanup.push(() => removeWorld(world));
  const code = new LocalCode(
    backend,
    world.config,
    world.store,
    new FakeRuntime() as never,
    async () => new Uint8Array(),
  );
  return { code, issues: null, known: [git("rev-parse", "main")], seed: () => {} };
}

describe.each([
  ["fake", makeFake],
  ["local", makeLocal],
])("%s forge", (_name, make) => {
  test("issue round trip: get and upsertComment where the backend has a tracker", async () => {
    const forge = await make();
    if (forge.issues === null) {
      // The local backend keeps its issues in the store, never in a tracker.
      expect(forge.issues).toBeNull();
      return;
    }
    forge.seed(7);
    expect((await forge.issues.get("lab/app", 7))?.open).toBe(true);
    const first = await forge.issues.upsertComment("lab/app", 7, "<!-- m -->", "<!-- m --> one");
    const again = await forge.issues.upsertComment("lab/app", 7, "<!-- m -->", "<!-- m --> two");
    expect(again).toBe(first);
    const comments = await forge.issues.listComments("lab/app", 7);
    expect(comments.filter((c) => c.body.includes("<!-- m -->")).map((c) => c.body)).toHaveLength(1);
  });

  test("checks of an unknown sha are pending, never success", async () => {
    const forge = await make();
    const unknown = "f".repeat(40);
    const summary = await forge.code.checks("lab/app", unknown, ["test"]);
    expect(summary.state).toBe("pending");
  });

  test("listReviews of a delivery without reviews is empty", async () => {
    const forge = await make();
    expect(await forge.code.listReviews("lab/app", 7)).toEqual([]);
  });

  test("there is no merge operation", async () => {
    expect("merge" in (await make()).code).toBe(false);
  });
});

/** A `git` that writes its argument list down, then runs the real one. */
function loggedGit(): { dir: string; log: string; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "forge-contract-shim-"));
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const log = join(dir, "argv.log");
  const shim = join(dir, "git");
  writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = `${dir}:${previous ?? ""}`;
  return {
    dir,
    log,
    restore: () => {
      process.env.PATH = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("fetchCommits", () => {
  const TOKEN = "forge-token-value-1234567890";

  /** A bare repository at `<root>/lab/app.git` with two commits. */
  function source() {
    const root = mkdtempSync(join(tmpdir(), "forge-contract-source-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tree = join(root, "work");
    execFileSync("git", ["init", "-q", "-b", "main", tree]);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", tree, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
        encoding: "utf8",
      }).trim();
    writeFileSync(join(tree, "x"), "1");
    git("add", ".");
    git("commit", "-qm", "one");
    const first = git("rev-parse", "HEAD");
    writeFileSync(join(tree, "x"), "2");
    git("commit", "-qam", "two");
    const second = git("rev-parse", "HEAD");
    git("config", "uploadpack.allowReachableSHA1InWant", "true");
    execFileSync("git", ["clone", "-q", "--bare", tree, join(root, "lab", "app.git")]);
    execFileSync("git", ["-C", join(root, "lab", "app.git"), "config", "uploadpack.allowReachableSHA1InWant", "true"]);
    return { root, tree, first, second };
  }

  async function bring(code: Code, shas: string[]): Promise<{ dir: string; log: string }> {
    const shim = loggedGit();
    const dir = mkdtempSync(join(tmpdir(), "forge-contract-fetch-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }), shim.restore);
    await code.fetchCommits("lab/app", shas, dir);
    return { dir, log: readFileSync(shim.log, "utf8") };
  }

  const known = (dir: string, sha: string) => {
    try {
      execFileSync("git", ["-C", dir, "cat-file", "-e", `${sha}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  };

  test("fetchCommits brings exactly the asked shas and never puts a credential in argv (local)", async () => {
    const lab = source();
    const backend = { kind: "local" as const, path: lab.tree, branch: "main", checks: { test: ["true"] } };
    const world = await tempWorld({ repos: { "lab/app": { backend } } });
    cleanup.push(() => removeWorld(world));
    const code = new LocalCode(
      backend,
      world.config,
      world.store,
      new FakeRuntime() as never,
      async () => new Uint8Array(),
    );
    const { dir, log } = await bring(code, [lab.second]);
    expect(known(dir, lab.second)).toBe(true);
    expect(known(dir, lab.first)).toBe(false);
    expect(log).toContain(lab.second);
    expect(log).not.toContain(lab.first);
  });

  test("fetchCommits brings exactly the asked shas and never puts a credential in argv (forgejo)", async () => {
    const lab = source();
    const backend = {
      kind: "forgejo" as const,
      url: `file://${lab.root}`,
      username: "patrol",
      token_env: "PATROL_OMNIPATROL_FORGEJO_TOKEN",
      operators: ["alice"],
      required_checks: ["test"],
      draft_prefix: "WIP:",
    };
    const code = new ForgejoClient(backend, TOKEN, async () => new Uint8Array());
    const { dir, log } = await bring(code, [lab.first]);
    expect(known(dir, lab.first)).toBe(true);
    expect(known(dir, lab.second)).toBe(false);
    expect(log).not.toContain(TOKEN);
    expect(readFileSync(join(dir, ".git", "config"), "utf8")).not.toContain(TOKEN);
  });

  test("fetchCommits brings exactly the asked shas and never puts a credential in argv (github)", async () => {
    const lab = source();
    const bare = join(lab.root, "lab", "app.git");
    // GitHub's address is fixed, so a `git` stand-in logs what it was given and fetches from the local copy instead.
    const dir = mkdtempSync(join(tmpdir(), "forge-contract-gh-"));
    const log = join(dir, "argv.log");
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(dir, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nprintf 'env %s\\n' "$GIT_ASKPASS" >> '${log}'\nfor a in "$@"; do shift; case "$a" in https://github.com/*) a='${bare}' ;; esac; set -- "$@" "$a"; done\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
    const previous = process.env.PATH;
    process.env.PATH = `${dir}:${previous ?? ""}`;
    const target = mkdtempSync(join(tmpdir(), "forge-contract-fetch-"));
    cleanup.push(
      () => {
        process.env.PATH = previous;
      },
      () => rmSync(dir, { recursive: true, force: true }),
      () => rmSync(target, { recursive: true, force: true }),
    );
    const code = new GitHubClient({ token: async () => TOKEN }, { botLogin: "bot" });
    await code.fetchCommits("lab/app", [lab.second], target);
    expect(known(target, lab.second)).toBe(true);
    expect(known(target, lab.first)).toBe(false);
    const argv = readFileSync(log, "utf8");
    expect(argv).toContain("https://github.com/lab/app.git");
    expect(argv).not.toContain(TOKEN);
    expect(readFileSync(join(target, ".git", "config"), "utf8")).not.toContain(TOKEN);
  });

  test("fetchCommits refuses what is not a full commit id, before git runs", async () => {
    const lab = source();
    const backend = { kind: "local" as const, path: lab.tree, branch: "main", checks: { test: ["true"] } };
    const world = await tempWorld({ repos: { "lab/app": { backend } } });
    cleanup.push(() => removeWorld(world));
    const code = new LocalCode(
      backend,
      world.config,
      world.store,
      new FakeRuntime() as never,
      async () => new Uint8Array(),
    );
    const dir = mkdtempSync(join(tmpdir(), "forge-contract-fetch-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    await expect(code.fetchCommits("lab/app", ["--upload-pack=x"], dir)).rejects.toThrow("commit is not usable");
  });

  test("fetchCommits of the fake forge is recorded", async () => {
    const forge = new FakeForge();
    await (forge as unknown as Code).fetchCommits("lab/app", ["a".repeat(40)], "/tmp/x");
    expect(forge.fetched).toEqual([{ repo: "lab/app", shas: ["a".repeat(40)], dir: "/tmp/x" }]);
  });

  test("addLabel is idempotent where the backend has it", async () => {
    const forge = new FakeForge();
    forge.issues.set("lab/app#1", {
      number: 1,
      repo: "lab/app",
      title: "t",
      body: "b",
      state: "OPEN",
      labels: [],
      comments: [],
      updated_at: "2026-01-01T00:00:00Z",
    } as never);
    await forge.addLabel("lab/app", 1, "patrol:proposal");
    await forge.addLabel("lab/app", 1, "patrol:proposal");
    expect(forge.issues.get("lab/app#1")?.labels).toEqual(["patrol:proposal"]);
  });
});
