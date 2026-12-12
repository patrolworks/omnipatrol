import type { RequestWriter, Store } from "@omnipatrol/host";
import { type CommandKind, type Phase, validateCommand } from "@omnipatrol/host";

const KINDS = new Set<string>([
  "start",
  "discard",
  "approve",
  "revise",
  "allow-path",
  "restart",
  "stop",
  "review",
  "fix",
  "deploy",
  "deploy-confirm",
]);

const MAX_TITLE = 200;
const MAX_BODY = 64 * 1024;
/** A request body above this is refused by the server before it is read. */
export const MAX_REQUEST_BYTES = 256 * 1024;

const bad = (message: string) => Response.json({ error: message }, { status: 400 });

/** `POST /api/v1/cards/:id/commands`. The card is read from the readonly store; the request goes through the writer. */
export async function postCommand(
  request: Request,
  cardId: string,
  store: Store,
  writer: RequestWriter,
): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { kind?: unknown; arg?: unknown } | null;
  if (!body || typeof body.kind !== "string" || !KINDS.has(body.kind)) return bad("unknown command");
  if (body.arg !== undefined && body.arg !== null && typeof body.arg !== "string") return bad("arg must be text");
  const command = { kind: body.kind as CommandKind, arg: (body.arg as string | null | undefined) ?? null };
  const problem = command.kind === "approve" ? null : validateCommand(command);
  if (problem) return bad(problem);
  const card = await store.getCard(cardId);
  if (!card) return Response.json({ error: "no such card" }, { status: 404 });
  let argument = command.arg;
  if (command.kind === "approve") {
    const selection = await store.winner(card.card_id, card.accepted_stage as Phase);
    if (!selection) return bad("no selection awaiting approval");
    argument = selection.selection_id;
  }
  const requestId = await writer.add({
    kind: command.kind,
    repo: card.repo,
    issue_number: card.issue_number,
    argument,
    source: "console",
  });
  return Response.json({ requestId }, { status: 202 });
}

/** `POST /api/v1/improve`: one `/improve` request for a repository, answered by the bridge on its next tick. */
export async function postImprove(
  request: Request,
  repositories: readonly string[],
  writer: RequestWriter,
): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { repo?: unknown; focus?: unknown } | null;
  if (!body || typeof body.repo !== "string" || !repositories.includes(body.repo)) return bad("unknown repository");
  if (body.focus !== undefined && body.focus !== null && typeof body.focus !== "string")
    return bad("focus must be text");
  const focus = typeof body.focus === "string" ? body.focus.trim() : "";
  const problem = validateCommand({ kind: "improve", arg: focus || null });
  if (problem) return bad(problem);
  const requestId = await writer.add({
    kind: "improve",
    repo: body.repo,
    issue_number: 0,
    argument: focus || null,
    source: "console",
  });
  return Response.json({ requestId }, { status: 202 });
}

/** `POST /api/v1/cards`: a new native card, as an `add` request carrying its title and body. */
export async function postCard(
  request: Request,
  repositories: readonly string[],
  writer: RequestWriter,
): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { repo?: unknown; title?: unknown; body?: unknown } | null;
  if (!body || typeof body.repo !== "string" || !repositories.includes(body.repo)) return bad("unknown repository");
  if (typeof body.title !== "string" || !body.title.trim()) return bad("title is required");
  if (body.title.length > MAX_TITLE) return bad(`title is over ${MAX_TITLE} characters`);
  if (typeof body.body !== "string") return bad("body must be text");
  if (new TextEncoder().encode(body.body).length > MAX_BODY) return bad("body is over 64 KiB");
  const requestId = await writer.add({
    kind: "add",
    repo: body.repo,
    issue_number: 0,
    argument: JSON.stringify({ title: body.title.trim(), body: body.body }),
    source: "console",
  });
  return Response.json({ requestId }, { status: 202 });
}

export async function requestStatus(writer: RequestWriter, id: number): Promise<Response> {
  const row = Number.isSafeInteger(id) ? await writer.outcome(id) : null;
  return row
    ? Response.json({ handledAt: row.handled_at, outcome: row.outcome })
    : new Response("Not found", { status: 404 });
}
