import { randomUUID } from "node:crypto";
import type { Config } from "@omnipatrol/config";
import { ForgeConflict } from "../forge/github/errors.ts";
import { CARD_COLUMNS } from "./columns.ts";
import { type Card, newCard } from "./rows.ts";
import type { Store } from "./store.ts";

type NativeIssue = {
  destination: string | null;
  marker: string;
  remote_number: number | null;
  remote_url: string | null;
};

export function destination(config: Config, repo: string): string | null {
  const backend = config.backend(repo);
  if (backend.kind === "local") return null;
  if (backend.kind === "forgejo") return `${backend.url.replace(/\/$/, "")}/${backend.repository ?? repo}`;
  return `https://github.com/${repo}`;
}

export async function createNativeIssue(
  store: Store,
  repo: string,
  title: string,
  body: string,
  target: string | null,
): Promise<Card> {
  return store.tx(async () => {
    const sequence = await store.newCardNumber();
    const card = newCard({
      card_id: `P-${sequence}`,
      repo,
      title,
      body,
      cursor: { stage: "spec", attempt: 1 },
      comments_from: store.now(),
      state_since: store.now(),
      // A unique synthetic issue number for the board and requests, beside the explicit issue_source.
      issue_number: -sequence,
      issue_source: "native",
      delivery_kind: target ? "pr" : "branch",
    });
    await store.putCard(card);
    const marker = `<!-- patrol-native:${randomUUID()}:${card.card_id} -->`;
    await store.q.run(
      "INSERT INTO native_issues (card_id, repo, destination, marker) VALUES (?, ?, ?, ?)",
      card.card_id,
      repo,
      target,
      marker,
    );
    if (target) {
      await store.insertOutbox({
        operation_key: `create-issue:${card.card_id}`,
        card_id: card.card_id,
        type: "create_issue",
        payload: {},
      });
    }
    return card;
  });
}

export async function nativeIssue(store: Store, cardId: string): Promise<NativeIssue | null> {
  return store.q.get<NativeIssue>(
    "SELECT destination, marker, remote_number, remote_url FROM native_issues WHERE card_id = ?",
    cardId,
  );
}

export async function pendingNative(store: Store, repo: string, body: string): Promise<boolean> {
  for (const marker of body.matchAll(/<!-- patrol-native:[a-f0-9-]{36}:P-[1-9]\d* -->/g)) {
    if (
      await store.q.get(
        "SELECT 1 FROM native_issues WHERE repo = ? AND marker = ? AND remote_number IS NULL",
        repo,
        marker[0],
      )
    )
      return true;
  }
  return false;
}

export async function bindIssue(store: Store, card: Card, link: { number: number; url: string }): Promise<void> {
  await store.tx(async () => {
    const existing = await store.cardByIssue(card.repo, link.number);
    if (existing && existing.card_id !== card.card_id)
      throw new ForgeConflict("remote issue already belongs to another card");
    await store.q.run(
      "UPDATE native_issues SET remote_number = ?, remote_url = ? WHERE card_id = ?",
      link.number,
      link.url,
      card.card_id,
    );
    if (card.state !== "discarded") {
      await store.insertOutbox({
        operation_key: `native-backlog:${card.card_id}`,
        card_id: card.card_id,
        type: "status",
        payload: { expected: "", target: "Backlog" },
      });
    }
  });
}

export async function remoteNumber(store: Store, repo: string, number: number): Promise<number | null> {
  if (number > 0) return number;
  const card = await store.cardByIssue(repo, number);
  return card ? ((await nativeIssue(store, card.card_id))?.remote_number ?? null) : null;
}

export async function recordDeliveryUrl(store: Store, card: string, url: string): Promise<void> {
  await store.q.run(
    `INSERT INTO native_deliveries(card_id, url) VALUES (?, ?)
     ON CONFLICT (card_id) DO UPDATE SET url = excluded.url`,
    card,
    url,
  );
}

export async function issueRow(store: Store, repo: string, issueNumber: number) {
  const direct = await store.q.get<Record<string, unknown>>(
    `SELECT ${CARD_COLUMNS} FROM cards WHERE repo = ? AND issue_number = ?`,
    repo,
    issueNumber,
  );
  if (direct || issueNumber < 0) return direct;
  return store.q.get<Record<string, unknown>>(
    `SELECT ${CARD_COLUMNS} FROM cards JOIN native_issues ON native_issues.card_id = cards.id
     WHERE native_issues.repo = ? AND remote_number = ?`,
    repo,
    issueNumber,
  );
}
