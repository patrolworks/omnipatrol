/**
 * What was asked from the machine (`patrol add|start|stop`). Applied here, by the process that owns the cards, with the
 * rules of a comment. Whoever can reach the machine is allowed, as with `retry`.
 */

import { type Command, type CommandKind, validateCommand } from "@omnipatrol/kernel";
import { enqueueImprove } from "../improve/runs.ts";
import { createNativeIssue, destination, nativeIssue, pendingNative } from "../store/native-issues.ts";
import { repeatedRequest } from "../store/requests.ts";
import type { BoardRequest, Card } from "../store/rows.ts";
import { createCard } from "./board.ts";
import { type Bridge, guard } from "./context.ts";
import { type Origin, runCommand } from "./operator.ts";

export async function applyRequests(bridge: Bridge, errors: string[], waiting: ReadonlySet<string>): Promise<void> {
  for (const request of await bridge.store.pendingRequests()) {
    const card = await bridge.store.cardByIssue(request.repo, request.issue_number);
    if (card && waiting.has(card.card_id)) continue;
    if (card && request.kind === "start") {
      const native = await nativeIssue(bridge.store, card.card_id);
      if (native?.destination && native.remote_number === null) continue;
    }
    // A failure leaves it pending, for the next tick.
    await guard(
      `request ${request.id}`,
      errors,
      async () => await bridge.store.finishRequest(request.id, await apply(bridge, request)),
      bridge.log,
    );
  }
}

async function apply(bridge: Bridge, request: BoardRequest): Promise<string> {
  const { repo, issue_number } = request;
  if (!bridge.config.repositories.includes(repo)) return `refused: ${repo} is not a repository the Patrol serves`;
  const created = newNative(request);
  if (created)
    return `added as ${(await createNativeIssue(bridge.store, repo, created.title, created.body, destination(bridge.config, repo))).card_id}`;
  const command: Command = { kind: request.kind as CommandKind, arg: request.argument };
  const invalid = validateCommand(command);
  if (invalid) return `refused: ${invalid}`;
  if (command.kind === "improve") {
    const id = await enqueueImprove(bridge, {
      repo,
      requestedBy: request.source,
      source: "console",
      sourceRef: `request:${request.id}`,
      focus: command.arg,
    });
    return id == null ? "ignored: duplicate" : `improve ${id} queued`;
  }
  const card = await bridge.store.cardByIssue(repo, issue_number);
  const origin = { source: request.source as "cli" | "console", ref: `r${request.id}` };
  if (card && command.kind === "start" && (await repeatedRequest(bridge.store.q, request, bridge.store.now())))
    return "ignored: duplicate";
  if (command.kind === "add" || command.kind === "start") return open(bridge, request, card, command, origin);
  if (!card) return `refused: ${repo}#${issue_number} has no card`;
  if (await repeatedRequest(bridge.store.q, request, bridge.store.now())) return "ignored: duplicate";
  if (command.kind === "stop" && (card.state === "idle" || card.state === "cancelled" || card.state === "done"))
    return "nothing to stop";
  return runCommand(bridge, card, command, origin);
}

/** `add` and `start` may come before the card exists: the issue is read, and the card is made, here. */
async function open(
  bridge: Bridge,
  request: BoardRequest,
  card: Card | null,
  command: Command,
  origin: Origin,
): Promise<string> {
  const { repo, issue_number } = request;
  if (card && command.kind === "add") return `already ${card.card_id}`;
  if (command.kind === "start" && command.arg !== null && !Object.hasOwn(bridge.config.workflows, command.arg)) {
    return `refused: unknown workflow ${command.arg}`;
  }
  if (card && !startable(card)) return `nothing to start: ${card.card_id} is ${card.state} in ${card.accepted_stage}`;
  const issue = await bridge.issues.get(repo, card?.issue_number ?? issue_number);
  if (!issue) return `refused: there is no issue ${repo}#${issue_number}`;
  if (!card && (await pendingNative(bridge.store, repo, issue.body)))
    return "waiting for native issue link; use the original card ID";
  if (!issue.open) return `refused: the issue ${repo}#${issue_number} is closed`;
  const target = card ?? (await createCard(bridge, request, issue, null));
  if (command.kind === "add") return `added as ${target.card_id}`;
  return runCommand(bridge, target, command, origin, issue);
}

function startable(card: Card): boolean {
  return card.accepted_stage === "Backlog" && (card.state === "idle" || card.state === "cancelled");
}

/** The console's "new card": an `add` with no issue yet, whose argument carries the title and the body. */
function newNative(request: BoardRequest): { title: string; body: string } | null {
  if (request.kind !== "add" || request.issue_number !== 0 || !request.argument) return null;
  try {
    const parsed = JSON.parse(request.argument) as { title?: unknown; body?: unknown };
    return typeof parsed.title === "string" && typeof parsed.body === "string"
      ? { title: parsed.title, body: parsed.body }
      : null;
  } catch {
    return null;
  }
}
