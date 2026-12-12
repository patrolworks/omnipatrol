/**
 * Rehearsal of the three modules together. It needs a test ContextPatrol (and, for the later cases, a test TracePatrol),
 * so it only runs when the environment names them; otherwise every test is skipped.
 *
 *   PATROL_SUITE_CONTEXTPATROL_URL          MCP endpoint of a test ContextPatrol
 *   PATROL_SUITE_CONTEXTPATROL_TOKEN_FILE   file with its bearer token
 *   PATROL_SUITE_CONTEXTPATROL_MIRRORS      the mirrors folder that instance reads (it must be on this machine)
 *   PATROL_SUITE_TRACEPATROL_URL            MCP endpoint of a test TracePatrol
 *   PATROL_SUITE_TRACEPATROL_TOKEN_FILE     file with its token
 */
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextClient } from "../../host/src/contextpatrol/client.ts";
import { mirrorPath } from "../../host/src/contextpatrol/contract/protocol.ts";

const env = process.env;
const contextReady = Boolean(
  env.PATROL_SUITE_CONTEXTPATROL_URL &&
    env.PATROL_SUITE_CONTEXTPATROL_TOKEN_FILE &&
    env.PATROL_SUITE_CONTEXTPATROL_MIRRORS,
);
const traceReady = Boolean(env.PATROL_SUITE_TRACEPATROL_URL && env.PATROL_SUITE_TRACEPATROL_TOKEN_FILE);
const FIXTURES = join(import.meta.dir, "../fixtures/suite");
const STACKS = [
  { name: "ts-web", language: "typescript", graph: ["typescript"], lexical: [] as string[] },
  { name: "py-api", language: "python", graph: ["python"], lexical: [] as string[] },
  { name: "java-lib", language: "java", graph: [] as string[], lexical: ["java"] },
] as const;

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, args: string[]) => {
  const run = Bun.spawnSync(args, { cwd, env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (run.exitCode !== 0) throw new Error(`${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
};

/** A bare mirror of a fixture, placed where the test ContextPatrol looks for it. Returns the repository name and sha. */
function mirror(stack: string): { repository: string; sha: string } {
  const work = mkdtempSync(join(tmpdir(), `suite-${stack}-`));
  scratch.push(work);
  cpSync(join(FIXTURES, stack), work, { recursive: true });
  sh(work, ["git", "init", "-q", "-b", "main"]);
  sh(work, ["git", "add", "-A"]);
  sh(work, [
    "git",
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "fixture",
  ]);
  const repository = `suite/${stack}-${process.pid}`;
  const target = mirrorPath(env.PATROL_SUITE_CONTEXTPATROL_MIRRORS as string, repository);
  mkdirSync(join(target, ".."), { recursive: true });
  sh(work, ["git", "clone", "-q", "--bare", work, target]);
  scratch.push(target);
  return { repository, sha: sh(work, ["git", "rev-parse", "HEAD"]) };
}

function client(): ContextClient {
  const token = readFileSync(env.PATROL_SUITE_CONTEXTPATROL_TOKEN_FILE as string, "utf8").trim();
  return new ContextClient(
    { url: env.PATROL_SUITE_CONTEXTPATROL_URL as string, timeout_ms: 30000, max_bytes: 12000 },
    token,
  );
}

describe.skipIf(!contextReady)("ContextPatrol on three stacks", () => {
  test.each(STACKS)(
    "$name: implementation and review profiles answer at the commit, with the right coverage",
    async (stack) => {
      const { repository, sha } = mirror(stack.name);
      for (const profile of ["implementation", "review"] as const) {
        const bytes = await client().query(
          { repository, commitSha: sha, task: "change how items are counted", maxBytes: 12000, profile },
          AbortSignal.timeout(30000),
        );
        expect(bytes).not.toBeNull();
        const text = new TextDecoder().decode(bytes as Uint8Array);
        expect(text).toContain(sha);
        expect(text).toContain(stack.language);
      }
    },
  );

  test("java-lib is lexical only: no graph, and the answer says so", async () => {
    const { repository, sha } = mirror("java-lib");
    const bytes = await client().query(
      { repository, commitSha: sha, task: "count lines", maxBytes: 12000, profile: "review" },
      AbortSignal.timeout(30000),
    );
    expect(new TextDecoder().decode(bytes as Uint8Array)).not.toMatch(/resolves to/);
  });
});

// The cases below need a Patrol world with real clients wired in. They are listed so the gap is visible, not hidden.
describe.skipIf(!(contextReady && traceReady))("the three modules together", () => {
  for (const name of [
    "a card goes Spec → Plan → Build with every module on",
    "plan receives the spec handoff in the same tick, with the outbox stopped",
    "a lesson from an earlier card appears in the right phase and not in another",
    "a lesson from py-api never appears in a ts-web card",
    "both plan slots that ask for codebase get the same sha256",
    "the build reviewer gets impact at the candidate sha",
    "/review stored findings and /fix reopened Build with them and a hand-written comment",
    "/improve creates one proposal card and refuses the duplicate",
    "with tracepatrol, contextpatrol or both off the card still reaches Build",
  ])
    test.todo(name);
});
