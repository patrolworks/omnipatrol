/** `/review`: ask each configured provider to review the delivery, and keep what comes back. */

import { type Bridge, cardFields } from "../reconcile/context.ts";
import {
  finishPullReview,
  type PullReviewRow,
  pullReviewsOf,
  requestedPullReviews,
  savePullReview,
  setPullReviewRef,
} from "../store/pull-reviews.ts";
import type { Card } from "../store/rows.ts";
import { redact } from "../tracepatrol/redact.ts";
import type { Delivery, PullFinding, PullReviewer } from "./port.ts";

const TIMEOUT_SECONDS = 30 * 60;

function deliveryOf(card: Card, head: string): Delivery {
  return {
    card_id: card.card_id,
    repo: card.repo,
    base_sha: card.base_sha ?? "",
    head_sha: head,
    pr_number: card.pr_number != null && card.pr_number > 0 ? card.pr_number : null,
  };
}

/** One row for each provider of the repository and each head commit. Asking again for the same commit does nothing. */
export async function requestPullReviews(bridge: Bridge, card: Card): Promise<string> {
  const providers = bridge.config.reviewProviders(card.repo);
  const head = card.candidate_sha;
  if (providers.length === 0 || !head || card.pr_number == null) return "ignored";
  let asked = false;
  for (const name of providers) {
    const row = await savePullReview(bridge.store, card.card_id, name, head);
    if (!row) continue;
    asked = true;
    const provider = bridge.reviewers[name];
    const problem = provider ? provider.problem(card.repo) : "provider is not configured";
    if (!provider || problem) {
      await finishPullReview(bridge.store, row, "failed", null, redact(problem ?? "provider is not configured"));
      continue;
    }
    try {
      await setPullReviewRef(bridge.store, row, await provider.request(bridge, deliveryOf(card, head)));
    } catch (exc) {
      await finishPullReview(bridge.store, row, "failed", null, reasonOf(exc));
    }
  }
  return asked ? "review-requested" : "ignored";
}

/** Called once for each tick: a finished review is kept, a failed one is told why, and a silent one times out. */
export async function collectPullReviews(bridge: Bridge): Promise<void> {
  for (const row of await requestedPullReviews(bridge.store)) {
    const card = await bridge.store.getCard(row.card_id);
    if (!card) {
      await finishPullReview(bridge.store, row, "failed", null, "the card is gone");
      continue;
    }
    if (bridge.store.now() - row.requested_at > TIMEOUT_SECONDS) {
      await finishPullReview(bridge.store, row, "failed", null, "timeout after 30 min");
      bridge.log.warn("review.timeout", { ...cardFields(card), provider: row.provider });
      continue;
    }
    const provider: PullReviewer | undefined = bridge.reviewers[row.provider];
    if (!provider) {
      await finishPullReview(bridge.store, row, "failed", null, "provider is not configured");
      continue;
    }
    try {
      const found = await provider.collect(bridge, deliveryOf(card, row.head_sha), row.request_ref ?? "");
      if (found) await finishPullReview(bridge.store, row, "done", found, null);
    } catch (exc) {
      await finishPullReview(bridge.store, row, "failed", null, reasonOf(exc));
    }
  }
}

/** What the providers found on the commit the card stands on now. A finding of an older commit is stale. */
export async function currentFindings(bridge: Bridge, card: Card): Promise<(PullFinding & { provider: string })[]> {
  return (await pullReviewsOf(bridge.store, card.card_id))
    .filter((row: PullReviewRow) => row.state === "done" && row.head_sha === card.candidate_sha)
    .flatMap((row) => (row.findings as PullFinding[]).map((finding) => ({ ...finding, provider: row.provider })));
}

function reasonOf(exc: unknown): string {
  return redact(exc instanceof Error ? exc.message : "review failed").slice(0, 500) || "review failed";
}
