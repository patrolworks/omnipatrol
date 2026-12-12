/** Bring exactly the asked commits into a directory, with the credential kept out of argv, logs and the repository. */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "../tracepatrol/redact.ts";

const SHA = /^[0-9a-f]{40}$/;
const LIMIT = 16_000;
/** Below the improve run's stale limit: a fetch that hangs fails the run before the run is taken for dead. */
const FETCH_MS = 2 * 60 * 1000;
/** Several commits are compared with each other (a review's base and head), so they need the history that joins them. */
const JOINED_DEPTH = 500;

export type FetchCommits = {
  /** Where the commits live: an https address, or a path on this machine. */
  url: string;
  username: string;
  /** Empty for a path on this machine. */
  token: string;
  shas: readonly string[];
  /** A directory that exists. A repository is made there when it has none. */
  dir: string;
  signal?: AbortSignal;
};

/** Each commit is kept under `refs/patrol/<sha>` so it stays reachable. Nothing else is fetched. */
export async function fetchCommits(input: FetchCommits): Promise<void> {
  for (const sha of input.shas) if (!SHA.test(sha)) throw new Error("commit is not usable");
  if (input.url.startsWith("-") || /\s/.test(input.url)) throw new Error("repository address is not usable");
  const signal = input.signal ?? AbortSignal.timeout(FETCH_MS);
  await run(["git", "init", "-q"], input.dir, signal, {});
  // One commit is read alone. A shallow commit of its own has no parent, so two of them never share an ancestor.
  const depth = input.shas.length > 1 ? JOINED_DEPTH : 1;
  const fetch = async (extra: Record<string, string>) => {
    for (const sha of input.shas) {
      await run(
        [
          "git",
          "-c",
          // Without this, Apple git asks the system keychain helper first and waits on it forever in a service.
          "credential.helper=",
          "-c",
          "protocol.version=2",
          "fetch",
          "-q",
          "--no-tags",
          "--depth",
          String(depth),
          "--end-of-options",
          input.url,
          `${sha}:refs/patrol/${sha}`,
        ],
        input.dir,
        signal,
        extra,
        input.token,
      );
    }
  };
  if (!input.token) return fetch({});
  const tmp = mkdtempSync(join(tmpdir(), "patrol-askpass-"));
  try {
    const helper = join(tmp, "askpass");
    writeFileSync(
      helper,
      '#!/bin/sh\ncase "$1" in Username*) printf \'%s\\n\' "$PATROL_OMNIPATROL_GIT_USERNAME" ;; *) printf \'%s\\n\' "$PATROL_OMNIPATROL_GIT_TOKEN" ;; esac\n',
      { mode: 0o700 },
    );
    chmodSync(helper, 0o700);
    await fetch({
      GIT_ASKPASS: helper,
      GIT_ASKPASS_REQUIRE: "force",
      PATROL_OMNIPATROL_GIT_TOKEN: input.token,
      PATROL_OMNIPATROL_GIT_USERNAME: input.username,
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function run(
  args: string[],
  cwd: string,
  signal: AbortSignal,
  extra: Record<string, string>,
  secret = "",
): Promise<void> {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: cwd,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    ...extra,
  };
  const child = Bun.spawn(args, { cwd, env, signal, stdout: "ignore", stderr: "pipe" });
  const stderr = new Response(child.stderr).text();
  const code = await child.exited;
  if (code === 0) return;
  let detail = redact((await stderr).slice(-LIMIT));
  if (secret.length >= 8) detail = detail.split(secret).join("[redacted]");
  throw new Error(detail.trim().slice(-1500) || `git exited ${code}`);
}
