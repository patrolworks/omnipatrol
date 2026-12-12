/** The Codex provider: the review is the GitHub bot's, asked for with a comment and read back from the pull request. */

import type { Bridge } from "../reconcile/context.ts";
import type { Delivery, PullFinding, PullReviewer } from "./port.ts";

const REQUEST = "@codex review";
const SUMMARY_LIMIT = 500;
const SEAL = /!\[P[0-3] Badge\]\([^)]*\)|<\/?sub>|\*\*|\[?\bP[0-3]\b\]?:?/g;

type Settings = { backend(repo: string): { kind: string }; codexReview: { bot_login: string } };

const markerOf = (head: string) => `<!-- patrol:codex-review:${head} -->`;

function severityOf(body: string): PullFinding["severity"] {
  const priority = /\bP([0-3])\b/.exec(body.slice(0, 300))?.[1];
  if (priority === "0" || priority === "1") return "blocking";
  return priority === "2" ? "major" : "minor";
}

function summaryOf(body: string): string {
  return body.replace(SEAL, " ").replace(/\s+/g, " ").trim().slice(0, SUMMARY_LIMIT);
}

export class CodexGithub implements PullReviewer {
  readonly name = "codex-github" as const;

  constructor(private readonly config: Settings) {}

  problem(repo: string): string | null {
    return this.config.backend(repo).kind === "github" ? null : "codex-github needs the github backend";
  }

  async request(bridge: Bridge, delivery: Delivery): Promise<string> {
    if (delivery.pr_number == null) throw new Error("codex-github needs a pull request");
    const id = await bridge.issues.upsertComment(
      delivery.repo,
      delivery.pr_number,
      markerOf(delivery.head_sha),
      `${markerOf(delivery.head_sha)}\n${REQUEST}`,
    );
    return String(id);
  }

  async collect(bridge: Bridge, delivery: Delivery, ref: string): Promise<PullFinding[] | null> {
    if (delivery.pr_number == null) throw new Error("codex-github needs a pull request");
    const bot = this.config.codexReview.bot_login.toLowerCase();
    const asked = (await bridge.issues.listComments(delivery.repo, delivery.pr_number)).find(
      (comment) => String(comment.id) === ref,
    );
    const since = asked?.created_at ?? 0;
    const reviews = await bridge.code.listReviews(delivery.repo, delivery.pr_number);
    const review = reviews.find(
      (item) =>
        item.author.toLowerCase() === bot && item.commit_sha === delivery.head_sha && item.submitted_at >= since,
    );
    if (!review) return null;
    const notes = await bridge.code.listReviewComments(delivery.repo, delivery.pr_number);
    return notes
      .filter((note) => note.author.toLowerCase() === bot && note.commit_sha === delivery.head_sha)
      .map((note) => ({
        severity: severityOf(note.body),
        category: "codex",
        location: note.path ? (note.line ? `${note.path}:${note.line}` : note.path) : null,
        summary: summaryOf(note.body),
      }));
  }
}
