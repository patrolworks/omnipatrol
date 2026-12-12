/** The `/improve` queue: durable, one run per repository at a time, and triggered from four places. */

import type { Config } from "@omnipatrol/config";
import type { Bridge } from "../reconcile/context.ts";
import {
  type ImproveRun,
  latestImproveOf,
  queuedImproveRuns,
  runningImproveRuns,
  saveImproveRun,
  setImproveRun,
} from "../store/improve.ts";
import type { Store } from "../store/store.ts";

/** What the queue needs of the bridge; the comment trigger adds the forge. */
export type ImproveQueue = {
  config: Config;
  store: Store;
  improveRunner?: ((bridge: Bridge, run: ImproveRun) => Promise<void>) | undefined;
};

export type ImproveRequest = {
  repo: string;
  requestedBy: string;
  source: "comment" | "cli" | "console" | "schedule";
  sourceRef: string;
  focus: string | null;
};

const WEEK = 7 * 86_400;
/** A just-claimed run has no execution yet; only a stale `running` row is treated as interrupted. */
const STALE_SECONDS = 300;

/** Null when the same request was already seen. The repository keeps its order: FIFO, one running. */
export async function enqueueImprove(queue: ImproveQueue, req: ImproveRequest): Promise<number | null> {
  const run = await saveImproveRun(queue.store, {
    repo: req.repo,
    requested_by: req.requestedBy,
    source: req.source,
    source_ref: req.sourceRef,
    focus: req.focus,
  });
  return run?.id ?? null;
}

async function runningIn(queue: ImproveQueue, repo: string): Promise<ImproveRun | null> {
  return (await runningImproveRuns(queue.store)).find((run) => run.repo === repo) ?? null;
}

/** A `running` row whose execution is gone goes back once; the second time it is failed. */
async function recover(queue: ImproveQueue): Promise<void> {
  for (const run of await runningImproveRuns(queue.store)) {
    if (queue.store.now() - run.updated_at < STALE_SECONDS) continue;
    const execution = run.execution_id == null ? null : await executionOf(queue, run.execution_id);
    const live = execution != null && ["dispatched", "running", "collecting"].includes(execution.state);
    if (live) continue;
    if (run.restarts === 0)
      await setImproveRun(queue.store, run.id, { state: "queued", execution_id: null, restarts: 1 });
    else await setImproveRun(queue.store, run.id, { state: "failed", execution_id: null, reason: "interrupted twice" });
  }
}

async function executionOf(queue: ImproveQueue, id: string) {
  try {
    return await queue.store.getExecution(id);
  } catch {
    return null;
  }
}

/** `weekly` asks only when the repository's last request is older than seven days. */
export async function weeklyImprove(queue: ImproveQueue): Promise<number[]> {
  const now = queue.store.now();
  const queued: number[] = [];
  for (const repo of queue.config.improveRepositories()) {
    if (queue.config.improve(repo)?.schedule !== "weekly") continue;
    const latest = await latestImproveOf(queue.store, repo);
    if (latest && now - latest.created_at < WEEK) continue;
    const id = await enqueueImprove(queue, {
      repo,
      requestedBy: "schedule",
      source: "schedule",
      sourceRef: `schedule:${repo}:${Math.floor(now / WEEK)}`,
      focus: null,
    });
    if (id != null) queued.push(id);
  }
  return queued;
}

/** Once per tick. It claims the next request and lets the run happen beside the tick. */
export async function improveTick(bridge: Bridge): Promise<void> {
  await recover(bridge);
  await weeklyImprove(bridge);
  for (const repo of bridge.config.repositories) {
    if (await runningIn(bridge, repo)) continue;
    const next = (await queuedImproveRuns(bridge.store)).find((run) => run.repo === repo);
    if (!next) continue;
    const claimed = await setImproveRun(bridge.store, next.id, { state: "running" });
    const runner = bridge.improveRunner;
    if (!runner) continue;
    void runner(bridge, claimed).catch((error: unknown) => {
      bridge.log.warn("improve.run_failed", {
        repo,
        run: claimed.id,
        error: error instanceof Error ? error.name : "unknown",
      });
      void setImproveRun(bridge.store, claimed.id, {
        state: "failed",
        reason: error instanceof Error ? error.message : "the run failed",
      });
    });
  }
}

/** The marker of one request's reply, updated in place where the request was written. */
export const improveMarker = (id: number) => `<!-- patrol:improve:${id} -->`;

export function improveReply(id: number, text: string): string {
  return `${improveMarker(id)}\n${text}`;
}
