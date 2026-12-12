/** The OpenCodeReview provider: `ocr` runs on this machine over the delivery diff, and what it finds goes to the pull request. */

import type { OpenCodeReviewConfig } from "@omnipatrol/config";
import { ForgeConflict } from "../forge/github/errors.ts";
import type { ReviewPost } from "../forge/ports.ts";
import type { Bridge } from "../reconcile/context.ts";
import { redact } from "../tracepatrol/redact.ts";
import {
  appendUnposted,
  ERROR_MARKER,
  failureNote,
  renderReview,
  reportFindings,
  SUMMARY_MARKER,
} from "./ocr-render.ts";
import { reviewDiff } from "./ocr-run.ts";
import type { Delivery, PullFinding, PullReviewer } from "./port.ts";

const TIMEOUT_MS = 30 * 60 * 1000;
const INLINE_MARKER = /<!--\s*ocr-\d+-\d+-[0-9a-f]{16}\s*-->/i;

/** What `patrol doctor` reports, and what a request hears, when the operator turned the feature on. */
export function openCodeReviewProblem(
  settings: OpenCodeReviewConfig,
  env: Record<string, string | undefined>,
  which: (command: string) => string | null = (command) => Bun.which(command),
): string | null {
  const missing = [settings.url_env, settings.token_env, settings.model_env].filter((name) => !env[name]?.trim());
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`missing ${missing.join(", ")}`);
  if (!which(settings.command)) parts.push(`command not found: ${settings.command}`);
  return parts.length > 0 ? parts.join("; ") : null;
}

type Run = { promise: Promise<void>; done: boolean; findings: PullFinding[]; error: Error | null };

export class OpenCodeReview implements PullReviewer {
  readonly name = "open-code-review" as const;
  private readonly runs = new Map<string, Run>();

  constructor(
    private readonly options: { config: OpenCodeReviewConfig; env: Record<string, string | undefined> },
    private readonly which?: (command: string) => string | null,
  ) {}

  problem(): string | null {
    return openCodeReviewProblem(this.options.config, this.options.env, this.which);
  }

  async request(bridge: Bridge, delivery: Delivery): Promise<string> {
    this.start(bridge, delivery);
    return `ocr:${delivery.head_sha}`;
  }

  /** A review lost with a restart starts again here, so a saved request is never left waiting for nothing. */
  async collect(bridge: Bridge, delivery: Delivery, _ref?: string): Promise<PullFinding[] | null> {
    const key = `${delivery.card_id}:${delivery.head_sha}`;
    const run = this.start(bridge, delivery);
    if (!run.done) return null;
    this.runs.delete(key);
    if (run.error) throw run.error;
    return run.findings;
  }

  async settled(): Promise<void> {
    await Promise.all([...this.runs.values()].map((run) => run.promise));
  }

  private start(bridge: Bridge, delivery: Delivery): Run {
    const key = `${delivery.card_id}:${delivery.head_sha}`;
    const found = this.runs.get(key);
    if (found) return found;
    const run: Run = { promise: Promise.resolve(), done: false, findings: [], error: null };
    run.promise = this.run(bridge, delivery).then(
      (findings) => {
        run.findings = findings;
        run.done = true;
      },
      (exc) => {
        run.error = new Error(redact(exc instanceof Error ? exc.message : "OpenCodeReview failed"));
        run.done = true;
      },
    );
    this.runs.set(key, run);
    return run;
  }

  private async run(bridge: Bridge, delivery: Delivery): Promise<PullFinding[]> {
    const { config: settings, env } = this.options;
    try {
      const problem = this.problem();
      if (problem) throw new Error(problem);
      if (!delivery.base_sha) throw new Error("the base commit of the delivery is unknown");
      const stdout = await reviewDiff(
        {
          command: settings.command,
          repo: delivery.repo,
          base: delivery.base_sha,
          head: delivery.head_sha,
          language: settings.language,
          url: env[settings.url_env] ?? "",
          model: env[settings.model_env] ?? "",
          llmToken: env[settings.token_env] ?? "",
          useAnthropic: settings.use_anthropic,
          timeoutMs: TIMEOUT_MS,
        },
        (dir) => bridge.code.fetchCommits(delivery.repo, [delivery.base_sha, delivery.head_sha], dir),
      );
      const raw = parseReport(stdout);
      if (posts(bridge, delivery)) await deliver(bridge, delivery, raw);
      return reportFindings(raw);
    } catch (exc) {
      if (posts(bridge, delivery)) {
        const reason = exc instanceof Error ? exc.message : "OpenCodeReview failed";
        // The note is for the people on the pull request. When it cannot be posted, the row still says why.
        await bridge.issues
          .upsertComment(delivery.repo, delivery.pr_number as number, ERROR_MARKER, failureNote(redact(reason)))
          .catch(() => undefined);
      }
      throw exc;
    }
  }
}

/** The local backend has no pull request to write on: the findings are only kept. */
function posts(bridge: Bridge, delivery: Delivery): boolean {
  return delivery.pr_number != null && bridge.config.backend(delivery.repo).kind !== "local";
}

/** Post the report. A line the forge rejects is folded into the sticky summary. */
export async function deliver(bridge: Bridge, delivery: Delivery, raw: unknown): Promise<void> {
  const number = delivery.pr_number as number;
  const rendered = renderReview(runIdOf(delivery.head_sha), 1, raw);
  const missed = await postInlines(bridge, delivery, number, rendered.comments);
  await bridge.issues.upsertComment(delivery.repo, number, SUMMARY_MARKER, appendUnposted(rendered.summary, missed));
}

/** A number that names the run, made from the commit, so a second run on the same commit posts nothing twice. */
function runIdOf(head: string): string {
  return BigInt(`0x${head.slice(0, 12)}`).toString();
}

async function postInlines(
  bridge: Bridge,
  delivery: Delivery,
  number: number,
  comments: readonly ReviewPost[],
): Promise<ReviewPost[]> {
  const pending = await unseenInlines(bridge, delivery, number, comments);
  if (pending.length === 0) return [];
  try {
    await bridge.code.postReview(delivery.repo, number, delivery.head_sha, pending);
    return [];
  } catch (exc) {
    if (!(exc instanceof ForgeConflict)) throw exc;
  }
  const missed: ReviewPost[] = [];
  for (const comment of pending) {
    try {
      await bridge.code.postReview(delivery.repo, number, delivery.head_sha, [comment]);
    } catch (exc) {
      if (!(exc instanceof ForgeConflict)) throw exc;
      missed.push(comment);
    }
  }
  return missed;
}

/** A retry must not publish an inline note whose marker is already on the pull request. */
async function unseenInlines(
  bridge: Bridge,
  delivery: Delivery,
  number: number,
  comments: readonly ReviewPost[],
): Promise<ReviewPost[]> {
  if (comments.length === 0) return [];
  const existing = await bridge.code.listReviewComments(delivery.repo, number);
  const seen = new Set<string>();
  for (const comment of existing) {
    const marker = comment.body.match(INLINE_MARKER)?.[0];
    if (marker) seen.add(marker);
  }
  return comments.filter((comment) => {
    const marker = comment.body.match(INLINE_MARKER)?.[0];
    return marker == null || !seen.has(marker);
  });
}

function parseReport(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) throw new Error("OpenCodeReview did not return JSON");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1)) as unknown;
      } catch {
        // The stdout is not a report. The message below names no part of it.
      }
    }
  }
  throw new Error("OpenCodeReview did not return JSON");
}
