/** The gate: code, never a model, decides whether a proposal becomes a card. The first refusal is the answer. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "../git/publisher.ts";
import type { Bridge } from "../reconcile/context.ts";
import type { ImproveRun } from "../store/improve.ts";
import { fingerprint, type Proposal } from "./result.ts";

export type GateAnswer = { ok: true } | { ok: false; reason: string };

const textOf = (files: readonly [string, Uint8Array][], name: string): string | null => {
  const found = files.find(([file]) => file === name);
  return found ? new TextDecoder().decode(found[1]) : null;
};

/** How the gate sees the commit. Tests substitute it; production reads the fetched commit with git. */
export type FileProbe = { exists(path: string): boolean; lines(path: string): number };

export async function gate(
  bridge: Bridge,
  run: ImproveRun,
  proposal: Proposal,
  files: readonly [string, Uint8Array][],
  probe?: (run: ImproveRun) => Promise<FileProbe | null>,
): Promise<GateAnswer> {
  const memory = textOf(files, "memory.md");
  const stats = textOf(files, "stats.md");
  let checkout: string | null = null;
  let seen: FileProbe | null = null;
  if (probe) seen = await probe(run);
  try {
    for (const evidence of proposal.evidence) {
      if (evidence.kind === "file") {
        const [path, lineText] = splitRef(evidence.ref);
        if (!path)
          return { ok: false, reason: `evidence file ${evidence.ref} does not exist at ${short(run.base_sha)}` };
        if (!probe) checkout ??= await fetch(bridge, run);
        const found = probe ? seen?.exists(path) === true : exists(checkout as string, run.base_sha, path);
        if (!found)
          return { ok: false, reason: `evidence file ${evidence.ref} does not exist at ${short(run.base_sha)}` };
        const line = lineText === null ? null : Number(lineText);
        const total = probe ? (seen?.lines(path) ?? 0) : lines(checkout as string, run.base_sha, path);
        if (line !== null && (!Number.isSafeInteger(line) || line < 1 || line > total))
          return { ok: false, reason: `evidence file ${evidence.ref} does not exist at ${short(run.base_sha)}` };
      } else if (evidence.kind === "memory") {
        if (!hasId(memory, evidence.ref))
          return { ok: false, reason: `evidence memory ${evidence.ref} was not in memory.md` };
      } else if (!hasId(stats, evidence.ref)) {
        return { ok: false, reason: `evidence metric ${evidence.ref} was not in stats.md` };
      }
    }
    const duplicate = (await bridge.store.q.get(
      "SELECT id AS card_id, state FROM cards WHERE repo = ? AND proposal_fingerprint = ? LIMIT 1",
      run.repo,
      fingerprint(proposal.category, proposal.target),
    )) as { card_id: string; state: string } | null;
    if (duplicate) return { ok: false, reason: `duplicate of ${duplicate.card_id} (${duplicate.state})` };
    const max = bridge.config.improve(run.repo)?.max_open ?? 1;
    const open = await openProposals(bridge, run.repo);
    if (open >= max) return { ok: false, reason: `${open} proposals already open (max_open ${max})` };
    return { ok: true };
  } finally {
    if (checkout) rmSync(dirname(checkout), { recursive: true, force: true });
  }
}

export async function openProposals(bridge: Bridge, repo: string): Promise<number> {
  const row = (await bridge.store.q.get(
    `SELECT count(*) AS n FROM cards WHERE repo = ? AND origin = 'proposal' AND state NOT IN ('done', 'cancelled', 'discarded')`,
    repo,
  )) as { n: number };
  return Number(row.n);
}

/** An id is the whole `- <id>:` of a line, never a piece of one: `d-1` is not in a file that only has `d-10`. */
function hasId(text: string | null, id: string): boolean {
  return text?.split("\n").some((line) => line.startsWith(`- ${id}:`)) === true;
}

/** Lines of a file as an editor numbers them: a final newline does not start another. */
export function countLines(text: string): number {
  return text === "" ? 0 : text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
}

const short = (sha: string | null) => (sha ?? "").slice(0, 7);

function splitRef(ref: string): [string, string | null] {
  const at = ref.lastIndexOf(":");
  if (at <= 0) return [ref, null];
  const line = ref.slice(at + 1);
  return /^\d+$/.test(line) ? [ref.slice(0, at), line] : [ref, null];
}

async function fetch(bridge: Bridge, run: ImproveRun): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "improve-gate-"));
  if (!run.base_sha) throw new Error("improve run has no base sha");
  await bridge.code.fetchCommits(run.repo, [run.base_sha], dir);
  // `fetchCommits` makes a repository with a work tree; `git --git-dir` wants the repository itself.
  return join(dir, ".git");
}

function exists(dir: string, sha: string | null, path: string): boolean {
  try {
    git(dir, ["cat-file", "-e", `${sha}:${path}`]);
    return true;
  } catch {
    return false;
  }
}

function lines(dir: string, sha: string | null, path: string): number {
  const data = git(dir, ["show", `${sha}:${path}`]);
  return countLines(new TextDecoder().decode(data));
}
