import { bindIssue, destination, nativeIssue, remoteNumber } from "../store/native-issues.ts";
/** Comments, status moves and the durable outbox. One failure holds the rest of that issue. */

import type { Evidence, Rubric } from "@omnipatrol/kernel";
import { isReview, phaseOf, producerOf, reviewerOf, type Stage, sha256Hex } from "@omnipatrol/kernel";
import { ForgeError, ForgeUnavailable } from "../forge/github/errors.ts";
import { githubRepositories } from "../forge/open.ts";
import { identityNames, redactIdentity } from "../plugin/index.ts";
import { enqueueBuildRoundComment } from "../store/board.ts";
import type { Card, Execution, OutboxOp, SelectionRow } from "../store/rows.ts";
import type { Seen } from "../store/store.ts";
import { MemoryUnavailable } from "../tracepatrol/mcp.ts";
import { redact } from "../tracepatrol/redact.ts";
import type { MemoryRecord } from "../tracepatrol/types.ts";
import { buildCommentNotes } from "./build-quota.ts";
import { type Bridge, cardFields, decode, encode, hexId, isoUtc, tokensOf, work } from "./context.ts";
import { PublishConflict } from "./ports.ts";
import {
  type CandidateRow,
  type DecisionTrace,
  markerKey,
  renderDecision,
  renderRound,
  renderScoreboard,
} from "./trace.ts";

export function commentOp(item: Card, key: string, mark: string, body: string): OutboxOp {
  return op(key, item.card_id, "comment", { repo: item.repo, n: item.issue_number, marker: mark, body });
}

export function decisionOp(item: Card, kind: DecisionTrace["kind"], text: string, refs: string[] = []): OutboxOp {
  const id = hexId("d");
  return commentOp(
    item,
    `decision:${id}`,
    markerKey("decision_id", id),
    renderDecision({ decision_id: id, kind, text, refs }),
  );
}

export function statusOp(item: Card, expected: string, target: string): OutboxOp {
  return op(hexId(`status:${item.card_id}`), item.card_id, "status", { expected, target });
}

export function prOp(item: Card, kind: string): OutboxOp {
  return op(hexId(`${kind}:${item.card_id}`), item.card_id, kind, { repo: item.repo, n: item.pr_number });
}

export function discardRemoteOps(item: Card, number: number): OutboxOp[] {
  const marker = `<!-- patrol-discard:${item.card_id} -->`;
  const reason = item.reason.trim() || "discarded by operator";
  return [
    commentOp(
      { ...item, issue_number: number },
      `discard-comment:${item.card_id}`,
      marker,
      `${marker}\nDiscarded: ${reason}`,
    ),
    op(`discard-close:${item.card_id}`, item.card_id, "close", { repo: item.repo, n: number, reason: "not_planned" }),
  ];
}

export async function cleanupOps(bridge: Bridge, item: Card): Promise<OutboxOp[]> {
  const branches = [
    ...new Set(
      (await bridge.store.executions(item.card_id))
        .map((execution) => execution.candidate_branch)
        .filter((branch): branch is string => branch != null),
    ),
  ].sort();
  return branches.map((branch) =>
    op(`delete:${item.card_id}:${branch}`, item.card_id, "delete_branch", { repo: item.repo, branch }),
  );
}

export function retainOp(
  bridge: Bridge,
  item: Card,
  documentId: string,
  kind: string,
  content: string,
  tags: readonly string[] = [],
  metadata: Record<string, unknown> = {},
): OutboxOp[] {
  if (!bridge.memory?.enabled) return [];
  const lesson: MemoryRecord = {
    id: documentId,
    content: redact(content).slice(0, 12000),
    context: `Patrol ${kind.replaceAll("-", " ")} on ${item.repo}#${item.issue_number}`,
    occurred_at: isoUtc(bridge.store.now()),
    tags: [`kind:${kind}`, ...tags],
    metadata: { card_id: item.card_id, issue: String(item.issue_number), ...metadata },
  };
  return [op(`retain:${documentId}`, item.card_id, "retain", { repo: item.repo, items: [lesson] })];
}

export async function upsertRoundComment(
  bridge: Bridge,
  item: Card,
  stage: Stage = item.cursor.stage,
  attempt: number = item.cursor.attempt,
  reveal = false,
): Promise<void> {
  const phase = phaseOf(stage);
  const producers = await bridge.store.round(item.card_id, item.generation, producerOf(phase), attempt);
  const reviewers = await bridge.store.round(item.card_id, item.generation, reviewerOf(phase), attempt);
  const quota = phase === "Build" ? await buildCommentNotes(bridge, item, attempt, producers, reveal) : null;
  const rows: CandidateRow[] = [];
  for (const executions of [producers, reviewers]) {
    for (const execution of executions) {
      const current = execution.stage;
      const who = reveal || isReview(current) ? `${execution.harness}/${execution.model}` : null;
      const state = `${execution.result_status || execution.state}${execution.infra_retry ? ` (retry ${execution.infra_retry})` : ""}`;
      rows.push({
        slot: execution.slot,
        role: isReview(current) ? "reviewer" : "producer",
        state,
        seconds: execution.run_seconds,
        tokens: tokensOf(execution),
        identity: who,
        note: quota && !isReview(current) ? quota.reason(execution.reason) : execution.reason,
      });
    }
  }
  if (quota) rows.push(...quota.rows);
  const roundId = `${item.card_id}:g${item.generation}:${phase}:a${attempt}`;
  const body = renderRound(
    roundId,
    phase,
    attempt,
    bridge.rules(item).max_review_attempts,
    rows,
    reveal ? "decided" : quota?.quotaOnly ? "waiting for quota" : item.state,
  );
  const mark = markerKey("round_id", roundId);
  if (quota) {
    await enqueueBuildRoundComment(bridge.store, commentOp(item, hexId(`round:${roundId}`), mark, body));
  } else {
    await bridge.store.enqueue([
      commentOp(item, `round:${roundId}:${sha256Hex(encode(body)).slice(0, 12)}`, mark, body),
    ]);
  }
}

export function scoreboardOp(
  item: Card,
  row: SelectionRow,
  rubric: Rubric,
  evidence: readonly Evidence[],
  producers: Record<string, Execution>,
): OutboxOp {
  const scores: Record<string, Record<string, number>> = {};
  for (const entry of evidence) {
    if (entry.score?.status === "scored") {
      scores[entry.slot] = Object.fromEntries(
        Object.entries(entry.score.categories).map(([category, value]) => [category, value.score]),
      );
    }
  }
  const identities: Record<string, string> = {};
  const tokenMap: Record<string, number> = {};
  const seconds: Record<string, number | null> = {};
  for (const [slot, producer] of Object.entries(producers)) {
    identities[slot] = `${producer.harness}/${producer.model}`;
    tokenMap[slot] = tokensOf(producer);
    seconds[slot] = producer.run_seconds;
  }
  const body = renderScoreboard({
    selectionId: row.selection_id,
    phase: row.phase,
    attempt: row.attempt,
    categories: rubric.categories.map((category) => [category.id, category.weight]),
    scores,
    totals: row.totals,
    reasons: row.reasons,
    identities,
    tokens: tokenMap,
    seconds,
    winner: row.winner_slot,
    tiebreak: row.tiebreak,
    threshold: rubric.threshold,
  });
  return commentOp(item, `selection:${row.selection_id}`, markerKey("selection_id", row.selection_id), body);
}

/**
 * One record per serious finding, so a lesson can be found, counted and cited by its own place: the category and the
 * location it names. Nothing is written for a clean candidate that stayed eligible.
 */
export function lessons(
  bridge: Bridge,
  item: Card,
  row: SelectionRow,
  evidence: readonly Evidence[],
  producers: Record<string, Execution>,
): OutboxOp[] {
  const phase = row.phase.toLowerCase();
  const names = identityNames(Object.values(producers));
  const clean = (text: string) => redactIdentity(redact(text), names).replace(/\s+/g, " ").trim();
  const ops: OutboxOp[] = [];
  for (const entry of evidence) {
    const producer = producers[entry.slot];
    if (!producer) continue;
    const base = `selection:${row.selection_id}:${entry.slot}`;
    const meta = { execution_id: producer.execution_id, selection_id: row.selection_id };
    const findings = (entry.score?.findings ?? []).filter(
      (finding) => finding.severity === "blocking" || finding.severity === "major",
    );
    findings.forEach((finding, index) => {
      const place = finding.location ? ` at ${clean(finding.location)}` : "";
      const summary = clean(finding.summary);
      ops.push(
        ...retainOp(
          bridge,
          item,
          `${base}:finding:${index}`,
          "finding",
          `${finding.category}${place}: ${summary}`,
          [`phase:${phase}`],
          { ...meta, category: finding.category, location: finding.location ?? null, summary },
        ),
      );
    });
    const gates = entry.gates.filter((gate) => !gate.passed);
    gates.forEach((gate, index) => {
      ops.push(
        ...retainOp(
          bridge,
          item,
          `${base}:gate:${index}`,
          "gate",
          clean(gate.detail ? `${gate.id}: ${gate.detail}` : gate.id),
          [`phase:${phase}`],
          meta,
        ),
      );
    });
    if (!(row.eligible[entry.slot] ?? false)) {
      ops.push(
        ...retainOp(
          bridge,
          item,
          `${base}:ineligible`,
          "gate",
          clean(`Ineligible: ${row.reasons[entry.slot] ?? "no reason recorded"}`),
          [`phase:${phase}`],
          meta,
        ),
      );
    }
  }
  return ops;
}

export async function flush(bridge: Bridge, errors: string[]): Promise<void> {
  const stuck = new Set<string>();
  for (const operation of await bridge.store.dueOutbox()) {
    if (stuck.has(operation.card_id)) continue;
    try {
      const ref = await perform(bridge, operation);
      await bridge.store.outboxDone(operation.operation_key, ref);
    } catch (exc) {
      if (exc instanceof MemoryUnavailable) {
        await bridge.store.outboxFailed(operation.operation_key, redact(exc.message), bridge.store.now() + 300);
        bridge.log.warn("memory.retain_failed", {
          ...cardFields(await work(bridge, operation.card_id)),
          error: exc.message,
        });
        continue;
      }
      if (exc instanceof ForgeError || exc instanceof PublishConflict) {
        const retry = exc instanceof ForgeUnavailable ? exc.retryAt : bridge.store.now() + 300;
        await bridge.store.outboxFailed(
          operation.operation_key,
          redact(exc.message),
          Math.min(retry, bridge.store.now() + 900),
        );
        errors.push(`${operation.card_id}: ${operation.type}: ${redact(exc.message)}`);
        stuck.add(operation.card_id);
        continue;
      }
      throw exc;
    }
  }
}

async function proposalCard(bridge: Bridge, cardId: string): Promise<boolean> {
  const row = (await bridge.store.q.get("SELECT origin FROM cards WHERE id = ?", cardId)) as {
    origin: string;
  } | null;
  return row?.origin === "proposal";
}

async function perform(bridge: Bridge, operation: OutboxOp): Promise<string> {
  const payload = operation.payload;
  switch (operation.type) {
    case "create_issue": {
      const card = await work(bridge, operation.card_id);
      const native = await nativeIssue(bridge.store, card.card_id);
      if (native?.remote_number != null) return String(native.remote_number);
      if (
        !native?.destination ||
        native.destination !== destination(bridge.config, card.repo) ||
        !bridge.issues.ensureIssue
      )
        throw new ForgeError("the issue publication destination is unavailable");
      const link = await bridge.issues.ensureIssue(card.repo, card.title, card.body, native.marker);
      if (!Number.isSafeInteger(link.number) || link.number < 1 || !link.url)
        throw new ForgeError("invalid issue link");
      await bindIssue(bridge.store, card, link);
      if (card.state === "discarded") {
        await bridge.store.enqueue(discardRemoteOps(card, link.number));
        return String(link.number);
      }
      if (await proposalCard(bridge, card.card_id)) {
        await bridge.issues.addLabel?.(card.repo, link.number, "patrol:proposal");
      }
      return String(link.number);
    }
    case "comment":
      return String(
        await bridge.issues.upsertComment(str(payload.repo), num(payload.n), str(payload.marker), str(payload.body)),
      );
    case "status": {
      const from = [str(payload.expected), ...(Array.isArray(payload.earlier) ? payload.earlier.map(str) : [])];
      return showColumn(bridge, operation, from, str(payload.target));
    }
    case "ready":
    case "draft": {
      const pr = await bridge.code.getPr(str(payload.repo), num(payload.n));
      if (pr.state === "open" && pr.draft === (operation.type === "ready")) {
        if (operation.type === "ready") await bridge.code.setReady(pr);
        else await bridge.code.setDraft(pr);
      }
      return pr.node_id;
    }
    case "close":
      await bridge.issues.close(
        str(payload.repo),
        num(payload.n),
        payload.reason === "not_planned" ? "not_planned" : "completed",
      );
      return "closed";
    case "label":
      await bridge.issues.setOperationalLabel(str(payload.repo), num(payload.n), null);
      return "labelled";
    case "delete_branch":
      await bridge.publisher.deleteBranch(str(payload.repo), str(payload.branch));
      return "deleted";
    case "retain":
      if (!bridge.memory?.enabled) return "skipped: memory disabled";
      await bridge.memory.retain(str(payload.repo), asRecords(payload.items));
      return "retained";
    default:
      throw new Error(operation.type);
  }
}

/**
 * Show a card column on the mirror: it is added when missing, or moved when it sits in the wrong one. `from` are the columns the
 * item may still be in. A `conflict` is somebody's move, and the next tick reads it as a request.
 */
async function showColumn(bridge: Bridge, operation: OutboxOp, from: string[], target: string): Promise<string> {
  const { mirror } = bridge;
  if (!mirror) return "skipped: no mirror";
  const cardId = operation.card_id;
  const card = await work(bridge, cardId);
  if (!githubRepositories(bridge.config).includes(card.repo)) return "skipped: no mirror for repository";
  const number = await remoteNumber(bridge.store, card.repo, card.issue_number);
  if (number === null) return "skipped: issue not linked";
  let itemId = card.mirror_item_id;
  const may = [...from];
  let seen = operation.payload.seen as Seen | undefined;
  if (!itemId) {
    // A new item has no column; one that was already there is where the card believes it was.
    itemId = await mirror.addItem(card.repo, number);
    await bridge.store.upsertCard({ ...(await work(bridge, cardId)), mirror_item_id: itemId });
    may.unshift("");
    seen = undefined;
  }
  const now = await mirror.column(itemId);
  if (now.column === target) return "done";
  // After a move with no answer, the item is ours only if that move is what changed it, or nothing did: a column set
  // back to where it was has another revision.
  const ours = seen
    ? now.column === seen.target || (now.column === seen.column && now.revision === seen.revision)
    : may.includes(now.column);
  if (!ours) return "conflict";
  await bridge.store.markSeen(operation.operation_key, { ...now, target });
  await mirror.setColumn(itemId, target);
  return "done";
}

async function _issueText(bridge: Bridge, item: Card): Promise<string> {
  return item.issue_artifact_id ? decode((await bridge.store.getArtifact(item.issue_artifact_id)).data) : "";
}

function op(key: string, cardId: string, type: string, payload: Record<string, unknown>): OutboxOp {
  return { operation_key: key, card_id: cardId, type, payload };
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function asRecords(value: unknown): MemoryRecord[] {
  return Array.isArray(value) ? (value as MemoryRecord[]) : [];
}
