/** The inputs of one `/improve` run, written once and pinned by sha256 in the run row. */

import { sha256Hex } from "@omnipatrol/kernel";
import type { Bridge } from "../reconcile/context.ts";
import type { ImproveRun } from "../store/improve.ts";

export const DEFAULT_QUERY = "recurring problems in this repository";
export const MAX_INPUT_BYTES = 64 * 1024;
const THIRTY_DAYS = 30 * 86_400;

export type PinnedInput = { name: string; sha256: string | null; outcome: "ready" | "unavailable" };
export type ImproveInputs = { files: [string, Uint8Array][]; pinned: PinnedInput[] };

const encode = (text: string) => new TextEncoder().encode(text);

/** A module that cannot answer leaves its input out and says so; it never fails the run. */
export async function buildInputs(bridge: Bridge, run: ImproveRun): Promise<ImproveInputs> {
  if (!run.base_sha) throw new Error("improve run has no base sha");
  const wanted = bridge.config.improve(run.repo)?.inputs ?? ["codebase", "memory", "stats", "proposals"];
  const files: [string, Uint8Array][] = [];
  const pinned: PinnedInput[] = [];
  const add = (name: string, data: Uint8Array | null) => {
    if (data == null) return pinned.push({ name, sha256: null, outcome: "unavailable" });
    files.push([name, data]);
    pinned.push({ name, sha256: sha256Hex(data), outcome: "ready" });
  };
  const builders = {
    codebase: () => codebase(bridge, run),
    memory: () => memory(bridge, run),
    stats: () => Promise.resolve(statsInput(bridge.store, run.repo)),
    proposals: () => proposals(bridge, run),
  };
  for (const name of wanted) {
    let data: Uint8Array | null = null;
    try {
      data = await builders[name]();
    } catch (error) {
      bridge.log.warn("improve.input_unavailable", {
        repo: run.repo,
        input: name,
        reason: error instanceof Error ? error.message.slice(0, 200) : "unreadable",
      });
    }
    add(`${name}.md`, data);
  }
  let instructions: Uint8Array | null = null;
  try {
    instructions = (await bridge.publisher.instructions?.(run.repo, run.base_sha)) ?? null;
  } catch (error) {
    bridge.log.warn("improve.input_unavailable", {
      repo: run.repo,
      input: "instructions",
      reason: error instanceof Error ? error.message.slice(0, 200) : "unreadable",
    });
  }
  add("repo-instructions.md", instructions);
  return { files, pinned };
}

async function codebase(bridge: Bridge, run: ImproveRun): Promise<Uint8Array | null> {
  if (!bridge.codeContext || !run.base_sha) return null;
  return bridge.codeContext.query(
    {
      repository: run.repo,
      commitSha: run.base_sha,
      task: run.focus ?? DEFAULT_QUERY,
      maxBytes: MAX_INPUT_BYTES,
      profile: "review",
    },
    AbortSignal.timeout(30_000),
  );
}

async function memory(bridge: Bridge, run: ImproveRun): Promise<Uint8Array | null> {
  if (!bridge.memory) return null;
  const items = await bridge.memory.recall(run.repo, run.focus ?? DEFAULT_QUERY, null);
  if (items.length === 0) return null;
  return encode(
    `${items.map((item) => `- ${item.documentId}: ${item.text.replace(/\s+/g, " ").trim()}`).join("\n")}\n`,
  );
}

/** The numbers the gate can cite, all from this machine's database: no network. */
export async function statsInput(store: Bridge["store"], repo: string): Promise<Uint8Array | null> {
  const since = new Date((store.now() - THIRTY_DAYS) * 1000);
  const lines: string[] = [];
  const executions = (await store.q.all(
    `SELECT e.stage AS stage, count(*)::int AS total,
         sum(CASE WHEN e.state = 'failed' THEN 1 ELSE 0 END)::int AS failed,
         sum(CASE WHEN e.attempt > 1 THEN 1 ELSE 0 END)::int AS retries
       FROM executions e JOIN cards c ON c.id = e.card_id
       WHERE c.repo = ? AND e.created_at >= ? GROUP BY e.stage ORDER BY e.stage`,
    repo,
    since,
  )) as { stage: string; total: number; failed: number; retries: number }[];
  for (const row of executions) {
    if (row.total > 0)
      lines.push(`- stage.${row.stage}.failure_rate: ${row.failed}/${row.total} executions failed in the last 30 days`);
    if (row.retries > 0) lines.push(`- stage.${row.stage}.retries: ${row.retries} executions after the first attempt`);
  }
  const checks = (await store.q.all(
    `SELECT i.check_name AS check_name, count(*)::int AS failures
       FROM ci_events i JOIN cards c ON c.id = i.card_id
       WHERE c.repo = ? AND i.state <> 'success' GROUP BY i.check_name ORDER BY i.check_name`,
    repo,
  )) as { check_name: string; failures: number }[];
  for (const row of checks)
    lines.push(`- check.${row.check_name}.failures: ${row.failures} failed check runs recorded`);
  const fixes = (await store.q.all(
    `SELECT e.card_id AS card_id, count(*)::int AS n
       FROM events e JOIN cards c ON c.id = e.card_id
       WHERE c.repo = ? AND e.event_type = 'fix' AND e.processed_at >= ?
       GROUP BY e.card_id ORDER BY e.card_id`,
    repo,
    since,
  )) as { card_id: string; n: number }[];
  for (const row of fixes) lines.push(`- card.${row.card_id}.fix_count: ${row.n} fix requests in the last 30 days`);
  return lines.length === 0 ? null : encode(`${lines.join("\n")}\n`);
}

async function proposals(bridge: Bridge, run: ImproveRun): Promise<Uint8Array> {
  const rows = (await bridge.store.q.all(
    `SELECT id AS card_id, issue_number, title, state, proposal_fingerprint FROM cards
       WHERE repo = ? AND origin = 'proposal' ORDER BY id`,
    run.repo,
  )) as {
    card_id: string;
    issue_number: number;
    title: string;
    state: string;
    proposal_fingerprint: string | null;
  }[];
  const lines: string[] = [];
  for (const row of rows) {
    let line = `- ${row.card_id}: ${row.title} [${row.proposal_fingerprint ?? "no fingerprint"}] (${row.state})`;
    if (row.state === "cancelled") {
      try {
        const comments = await bridge.issues.listComments(run.repo, row.issue_number);
        const last = comments.filter((comment) => !comment.author_is_bot).at(-1);
        if (last) line += `; last operator comment: ${last.body.replace(/\s+/g, " ").slice(0, 500)}`;
      } catch {
        // The forge is unavailable now: the proposal is still listed.
      }
    }
    lines.push(line);
  }
  return encode(lines.length === 0 ? "No proposals yet.\n" : `${lines.join("\n")}\n`);
}
