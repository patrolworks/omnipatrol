/** One tick: every open card moves as far as its evidence allows. */

import type { Config } from "@omnipatrol/config";
import { TERMINAL } from "@omnipatrol/kernel";
import type { ContextPort } from "../contextpatrol/client.ts";
import { ForgeError } from "../forge/github/errors.ts";
import type { Code, IssueState, Issues, Mirror } from "../forge/ports.ts";
import { HARNESSES } from "../harness/index.ts";
import type { Harness } from "../harness/types.ts";
import { runImprove } from "../improve/run.ts";
import { improveTick } from "../improve/runs.ts";
import { type Logger, silentLogger } from "../log.ts";
import { releaseChecks } from "../maintenance.ts";
import type { PullReviewer } from "../review/port.ts";
import { collectPullReviews } from "../review/pull-reviews.ts";
import type { AgentRuntime } from "../runtime/types.ts";
import type { Card } from "../store/rows.ts";
import type { Store } from "../store/store.ts";
import type { MemoryPort } from "../tracepatrol/open.ts";
import { redact } from "../tracepatrol/redact.ts";
import { cancel, convergeLabel, pollCi, pullRequest, snapshot } from "./board.ts";
import { monitorCiMemory } from "./ci-memory.ts";
import { commands } from "./commands.ts";
import { type Bridge, cardFields, guard, type TickReport, work } from "./context.ts";
import { reportDeploys } from "./deploy.ts";
import { discover } from "./discover.ts";
import { EventReader } from "./events.ts";
import { reconcileMirror } from "./mirror.ts";
import { operatorRetry } from "./operator.ts";
import { flush } from "./outbox.ts";
import type { Publisher } from "./ports.ts";
import { applyRequests } from "./requests.ts";
import { dispatchPending, round } from "./round.ts";
import { TickTimer } from "./timing.ts";
import { progress, release } from "./turn.ts";

export type Outside = { issues: Issues; code: Code; mirror: Mirror | null };

export class Reconciler implements Bridge {
  readonly config: Config;
  readonly store: Store;
  readonly issues: Issues;
  readonly code: Code;
  readonly mirror: Mirror | null;
  readonly runtime: AgentRuntime;
  readonly publisher: Publisher;
  readonly harnesses: Record<string, Harness>;
  readonly memory: MemoryPort | null;
  readonly log: Logger;
  readonly reader: EventReader;
  reviewers: Record<string, PullReviewer> = {};
  improveRunner?: Bridge["improveRunner"] = runImprove;
  exporter?: Bridge["exporter"];
  draining = false;
  commentMark = new Map<string, string>();
  pending: Bridge["pending"] = [];
  dispatched = 0;
  accepted = 0;
  contextQueries: Bridge["contextQueries"] = new Map();
  repoTails = new Map<string, Promise<void>>();

  constructor(
    config: Config,
    store: Store,
    outside: Outside,
    runtime: AgentRuntime,
    publisher: Publisher,
    reader?: EventReader,
    harnesses?: Record<string, Harness>,
    memory: MemoryPort | null = null,
    log: Logger = silentLogger,
    readonly codeContext: ContextPort | null = null,
  ) {
    this.log = log;
    this.config = config;
    this.store = store;
    this.issues = outside.issues;
    this.code = outside.code;
    this.mirror = outside.mirror;
    this.runtime = runtime;
    this.publisher = publisher;
    this.harnesses = harnesses ?? HARNESSES;
    this.memory = memory?.enabled ? memory : null;
    this.reader = reader ?? new EventReader(store, runtime, (name) => mustHarness(this.harnesses, name), true);
  }

  rules(item?: Card | null) {
    const workflow = this.config.workflowOf(item?.workflow || null);
    return { handoff: workflow.handoff, max_review_attempts: workflow.max_review_attempts };
  }

  retry(cardId: string): Promise<string> {
    return operatorRetry(this, cardId);
  }

  async tick(): Promise<TickReport> {
    this.dispatched = 0;
    this.accepted = 0;
    this.pending = [];
    const errors: string[] = [];
    const timer = new TickTimer();
    const each = async (cards: readonly Card[], step: (card: Card) => Promise<void>) => {
      for (const card of cards)
        await guard(`${card.repo}#${card.issue_number}`, errors, () => step(card), this.log, cardFields(card));
    };
    // Delivery first: a merge moves the card to Done before anything reads where the mirror has it.
    const issues = new Map<string, IssueState | null>();
    const known = await this.open();
    const synced = new Set<string>();
    await timer.time("sync", () =>
      each(known, async (card) => {
        issues.set(card.card_id, await this.issues.get(card.repo, card.issue_number));
        if (card.pr_number != null && card.state !== "cancelled" && card.state !== "idle")
          await pullRequest(this, card);
        synced.add(card.card_id);
      }),
    );
    // A card whose delivery could not be read waits: nothing else about it is decided on a guess.
    const waiting = new Set(known.map((card) => card.card_id).filter((id) => !synced.has(id)));
    await timer.time("mirror", () => this.followMirror(errors, waiting));
    await timer.time("discover", async () => {
      await applyRequests(this, errors, waiting);
      for (const repo of this.config.repositories.filter((repo) => this.config.backend(repo).kind !== "local"))
        await guard(repo, errors, () => discover(this, repo), this.log, { repo });
    });
    await timer.time("reviews", () => guard("reviews", errors, () => collectPullReviews(this), this.log));
    await timer.time("improve", () => guard("improve", errors, () => improveTick(this), this.log));
    const ready = (await this.open()).filter((card) => !waiting.has(card.card_id));
    await each(ready, async (card) => {
      const issue = issues.has(card.card_id)
        ? (issues.get(card.card_id) as IssueState | null)
        : await this.issues.get(card.repo, card.issue_number);
      issues.set(card.card_id, issue);
      await advanceCard(this, card.card_id, issue, timer);
    });
    await timer.time("dispatch", () => dispatchPending(this, errors));
    await reportDeploys(this);
    await timer.time("outbox", () => flush(this, errors));
    await timer.time("labels", async () =>
      each(await this.store.cards(), async (card) => {
        const issue = issues.get(card.card_id);
        if (issue && card.state !== "done") await convergeLabel(this, card.card_id, issue.labels);
      }),
    );
    await timer.time("release", async () => {
      await guard("local checks", errors, () => releaseChecks(this.runtime, this.store), this.log);
      const finished = (await this.store.executions()).filter(
        (execution) => TERMINAL.has(execution.state) && execution.sandbox && execution.released_at == null,
      );
      await Promise.all(
        finished.map((execution) => guard(execution.card_id, errors, () => release(this, execution), this.log)),
      );
    });
    await timer.time("outbox", () => flush(this, errors));
    timer.report(this.log, this.dispatched, this.accepted);
    return { dispatched: this.dispatched, accepted: this.accepted, errors };
  }

  /** The cards still to be delivered. */
  private async open(): Promise<Card[]> {
    return (await this.store.cards()).filter((card) => card.state !== "done");
  }

  /** A mirror that fails is reported and waited for; the cards go on. */
  private async followMirror(errors: string[], waiting: ReadonlySet<string>): Promise<void> {
    if (!this.mirror) return;
    try {
      await reconcileMirror(this, await this.mirror.listItems(), errors, waiting);
    } catch (exc) {
      if (!(exc instanceof ForgeError)) throw exc;
      errors.push(`mirror: ${redact(exc.message)}`);
    }
  }
}

async function advanceCard(bridge: Bridge, id: string, issue: IssueState | null, timer: TickTimer): Promise<void> {
  const current = await work(bridge, id);
  if (current.state === "discarded") return;
  if (!issue?.open) {
    // A closed issue without a confirmed merge ends the work.
    if (current.state !== "idle" && current.state !== "cancelled") {
      const why = issue ? "the issue was closed without a confirmed merge" : "the issue is gone";
      await cancel(bridge, current, why, current.accepted_stage);
    }
    return;
  }
  await timer.time("sync", async () => {
    await commands(bridge, id, issue);
    await snapshot(bridge, id, issue);
  });
  await timer.time("progress", async () => {
    const active = await bridge.store.activeFor(id);
    const outcomes = await Promise.allSettled(active.map((execution) => progress(bridge, execution)));
    const failure = outcomes.find((outcome) => outcome.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  });
  await timer.time("round", async () => {
    const after = await work(bridge, id);
    if (after.state === "awaiting_ci") await pollCi(bridge, after);
    if (after.state === "dispatch" || after.state === "running") await round(bridge, id);
    if (after.state !== "awaiting_ci" && after.state !== "cancelled" && after.state !== "idle") {
      try {
        await monitorCiMemory(bridge, await work(bridge, id));
      } catch (error) {
        bridge.log.warn("memory.ci_unavailable", { ...cardFields(after), error: redact(String(error)) });
      }
    }
  });
}

function mustHarness(harnesses: Record<string, Harness>, name: string): Harness {
  const found = harnesses[name];
  if (!found) throw new Error(`unknown harness ${name}`);
  return found;
}
