/** A review of a pull request, asked of a provider and read back as findings. The provider is the only one that knows how. */

import type { Bridge } from "../reconcile/context.ts";

export type PullFinding = {
  severity: "blocking" | "major" | "minor";
  category: string;
  location: string | null;
  summary: string;
};

export type Delivery = {
  card_id: string;
  repo: string;
  base_sha: string;
  head_sha: string;
  /** Null when the delivery has no pull request on a forge (the local backend). */
  pr_number: number | null;
};

export interface PullReviewer {
  readonly name: "open-code-review" | "codex-github";
  /** Null when a review can run. Otherwise the reason, in English, with no secret in it. */
  problem(repo: string): string | null;
  /** Starts the review and answers at once with a reference to it. */
  request(bridge: Bridge, delivery: Delivery): Promise<string>;
  /** Null while the review is not finished. Throws when it failed. */
  collect(bridge: Bridge, delivery: Delivery, ref: string): Promise<PullFinding[] | null>;
  /** Resolves when no review of this provider is running here. A one-shot tick waits for it. */
  settled?(): Promise<void>;
}
