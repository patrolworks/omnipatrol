/** Flush finished spans, then their notes and metrics. One HTTP request per repository and signal. */

import { type Phase, phaseOf } from "@omnipatrol/kernel";
import type { LogQueue, QueuedLog } from "../log.ts";
import type { Destinations } from "./destinations.ts";
import { evaluationRecords } from "./evaluations.ts";
import { metricsBatch } from "./metrics.ts";
import { classifyResponse, endpointUrl, type PostResult, partialMessage, postJson, resource } from "./otlp.ts";
import { redact } from "./redact.ts";
import { bankId } from "./scope.ts";
import {
  executionSpan,
  isExportable,
  isPhaseExportable,
  TELEMETRY_VERSION,
  toolSpans,
  workflowSpan,
} from "./traces.ts";
import type { ExecutionView, SelectionView, TelemetrySource } from "./types.ts";

export type ExporterOptions = {
  destinations: Destinations;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  /** Transition logs waiting to be sent. */
  logs?: LogQueue;
};

type Group<T> = { ids: string[]; body: T[] };
type PhaseKey = { repo: string; cardId: string; generation: number; phase: Phase };

/** Groups are per repository, not per scope: the destination is the repository's. */
const scopeFor = (repo: string) => bankId(repo) ?? "";

export class Exporter {
  readonly enabled = true;

  constructor(private readonly options: ExporterOptions) {}

  private fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  private log(message: string): void {
    this.options.log?.(redact(message));
  }

  /** An empty export to each signal the exporter uses, at every destination. */
  async check(): Promise<string | null> {
    const { all } = this.options.destinations;
    for (const { endpoint, token } of all) {
      const where = all.length > 1 ? `${endpoint}: ` : "";
      for (const path of ["/v1/traces", "/v1/metrics"]) {
        const result = await postJson(this.fetchImpl(), endpointUrl(endpoint, path), token, {});
        if (result.network) return where + (redact(String(result.body)) || "network");
        if (result.status !== 200)
          return where + (path === "/v1/traces" ? `HTTP ${result.status}` : `${path}: HTTP ${result.status}`);
      }
    }
    return null;
  }

  /** `down` holds the endpoints that did not answer in this flush: they are left for the next one. */
  private async post(down: Set<string>, repo: string, path: string, payload: unknown): Promise<PostResult> {
    const { endpoint, token } = this.options.destinations(repo);
    if (down.has(endpoint)) return { status: 0, body: `${endpoint} is not answering`, network: true };
    const result = await postJson(this.fetchImpl(), endpointUrl(endpoint, path), token, payload);
    if (result.network) down.add(endpoint);
    return result;
  }

  /** One span of its own, for work that has no execution row: the `/improve` run. */
  async emitSpan(repo: string, span: Record<string, unknown>, instance: string): Promise<boolean> {
    const down = new Set<string>();
    const result = await this.post(down, repo, "/v1/traces", {
      resourceSpans: [
        {
          resource: resource(scopeFor(repo), instance),
          scopeSpans: [{ scope: { name: "patrol", version: TELEMETRY_VERSION }, spans: [span] }],
        },
      ],
    });
    const kind = classifyResponse(result.status, result.body, result.network);
    if (kind !== "ok")
      this.log(
        `tracepatrol improve span ${kind}: ${result.network ? redact(String(result.body)) : `HTTP ${result.status} ${redact(partialMessage(result.body))}`}`.trim(),
      );
    return kind === "ok";
  }

  async flush(source: TelemetrySource): Promise<number> {
    const down = new Set<string>();
    const spans = await this.flushSpans(source, down);
    const notes = await this.flushNotes(source, down);
    const metrics = await this.flushMetrics(source, down);
    await this.flushLogs(source, down);
    return spans + notes + metrics;
  }

  private async flushLogs(source: TelemetrySource, down: Set<string>): Promise<void> {
    const queue = this.options.logs;
    if (!queue) return;
    const instance = (await source.meta()).instance;
    const repos = new Map<string, QueuedLog[]>();
    for (const entry of queue.take()) repos.set(entry.repo, [...(repos.get(entry.repo) ?? []), entry]);
    const send = async ([repo, entries]: [string, QueuedLog[]]) => {
      const logRecords = entries.map((entry) => entry.record);
      const result = await this.post(down, repo, "/v1/logs", {
        resourceLogs: [{ resource: resource(scopeFor(repo), instance), scopeLogs: [{ logRecords }] }],
      });
      const kind = classifyResponse(result.status, result.body, result.network);
      if (kind === "retry") queue.restore(entries);
      if (kind !== "ok") {
        const why = result.network
          ? redact(String(result.body))
          : `HTTP ${result.status} ${redact(partialMessage(result.body))}`;
        this.log(`tracepatrol logs ${kind}: ${why}`.trim());
      }
    };
    await Promise.all([...repos].map(send));
  }

  private async flushMetrics(source: TelemetrySource, down: Set<string>): Promise<number> {
    const groups = new Map<string, { executions: ExecutionView[]; selections: SelectionView[] }>();
    const illegalExecutions: string[] = [];
    const illegalSelections: string[] = [];
    const groupOf = (repo: string) => {
      const group = groups.get(repo) ?? { executions: [], selections: [] };
      groups.set(repo, group);
      return group;
    };
    for (const execution of (await source.unmeasuredExecutions()).filter(isExportable)) {
      if (bankId(execution.repo)) groupOf(execution.repo).executions.push(execution);
      else illegalExecutions.push(execution.execution_id);
    }
    for (const selection of await source.unmeasuredSelections()) {
      if (bankId(selection.repo)) groupOf(selection.repo).selections.push(selection);
      else illegalSelections.push(selection.selection_id);
    }
    if (illegalExecutions.length > 0 || illegalSelections.length > 0) {
      this.log("tracepatrol metrics dropped: scope does not match ^[a-z0-9][a-z0-9_-]{0,63}$");
      await source.markMetricsExported(illegalExecutions, illegalSelections);
    }
    let marked = 0;
    const instance = (await source.meta()).instance;
    const send = async ([repo, { executions, selections }]: [
      string,
      { executions: ExecutionView[]; selections: SelectionView[] },
    ]) => {
      const events = new Map<string, Awaited<ReturnType<TelemetrySource["turnEvents"]>>>();
      for (const execution of executions)
        events.set(execution.execution_id, await source.turnEvents(execution.execution_id));
      const rounds = new Map<string, Awaited<ReturnType<TelemetrySource["phaseExecutions"]>>>();
      for (const selection of selections) {
        rounds.set(
          selection.selection_id,
          (await source.phaseExecutions(selection.card_id, selection.generation, selection.phase)).filter(
            (execution) => execution.attempt === selection.attempt,
          ),
        );
      }
      const payload = metricsBatch(
        scopeFor(repo),
        executions,
        (id) => events.get(id) ?? [],
        selections,
        (selection) => rounds.get(selection.selection_id) ?? [],
        instance,
      );
      if (payload) {
        const result = await this.post(down, repo, "/v1/metrics", payload);
        const kind = classifyResponse(result.status, result.body, result.network);
        if (kind === "retry") {
          this.log(
            `tracepatrol metrics retry: ${result.network ? redact(String(result.body)) : `HTTP ${result.status}`}`,
          );
          return;
        }
        if (kind === "drop")
          this.log(`tracepatrol metrics dropped: HTTP ${result.status} ${redact(partialMessage(result.body))}`.trim());
      }
      await source.markMetricsExported(
        executions.map((execution) => execution.execution_id),
        selections.map((selection) => selection.selection_id),
      );
      marked += executions.length + selections.length;
    };
    await Promise.all([...groups].map(send));
    return marked;
  }

  private async flushSpans(source: TelemetrySource, down: Set<string>): Promise<number> {
    const executions = (await source.unexportedExecutions()).filter(isExportable);
    const selections = await source.unexportedSelections();
    const instance = (await source.meta()).instance;
    const groups = new Map<string, Group<Record<string, unknown>>>();
    const executionIds = new Map<string, string[]>();
    const selectionIds = new Map<string, string[]>();
    const illegalExecutions: string[] = [];
    const illegalSelections: string[] = [];
    const phases = new Map<string, PhaseKey>();
    const touch = (repo: string, cardId: string, generation: number, phase: Phase) => {
      phases.set(JSON.stringify([cardId, generation, phase]), { repo, cardId, generation, phase });
    };

    for (const execution of executions) {
      const { repo } = execution;
      if (!bankId(repo)) {
        illegalExecutions.push(execution.execution_id);
        continue;
      }
      const group = groups.get(repo) ?? { ids: [], body: [] };
      const events = await source.turnEvents(execution.execution_id);
      const meta = await source.meta();
      group.body.push(executionSpan(execution, events, meta), ...toolSpans(execution, events, meta));
      groups.set(repo, group);
      touch(repo, execution.card_id, execution.generation, phaseOf(execution.stage));
      const ids = executionIds.get(repo) ?? [];
      ids.push(execution.execution_id);
      executionIds.set(repo, ids);
    }
    for (const selection of selections) {
      const { repo } = selection;
      if (!bankId(repo)) {
        illegalSelections.push(selection.selection_id);
        continue;
      }
      const group = groups.get(repo) ?? { ids: [], body: [] };
      groups.set(repo, group);
      touch(repo, selection.card_id, selection.generation, selection.phase);
      const ids = selectionIds.get(repo) ?? [];
      ids.push(selection.selection_id);
      selectionIds.set(repo, ids);
    }
    // The workflow span is rebuilt from the whole phase whenever any part of it is sent.
    for (const { repo, cardId, generation, phase } of phases.values()) {
      const rows = await source.phaseExecutions(cardId, generation, phase);
      const chosen = await source.phaseSelections(cardId, generation, phase);
      if (isPhaseExportable(rows, chosen)) {
        groups.get(repo)?.body.push(workflowSpan(cardId, generation, phase, rows, chosen, await source.meta()));
      }
    }
    if (illegalExecutions.length > 0 || illegalSelections.length > 0) {
      this.log(`tracepatrol spans dropped: scope does not match ^[a-z0-9][a-z0-9_-]{0,63}$`);
      await source.markExported(illegalExecutions, illegalSelections);
    }

    let marked = illegalExecutions.length + illegalSelections.length;
    const send = async ([repo, group]: [string, Group<Record<string, unknown>>]) => {
      const payload = {
        resourceSpans: [
          {
            resource: resource(scopeFor(repo), instance),
            scopeSpans: [{ scope: { name: "patrol", version: TELEMETRY_VERSION }, spans: group.body }],
          },
        ],
      };
      const result = await this.post(down, repo, "/v1/traces", payload);
      const kind = classifyResponse(result.status, result.body, result.network);
      if (kind === "retry") {
        this.log(`tracepatrol spans retry: ${result.network ? redact(String(result.body)) : `HTTP ${result.status}`}`);
        return;
      }
      if (kind === "drop") {
        this.log(`tracepatrol spans dropped: HTTP ${result.status} ${redact(partialMessage(result.body))}`.trim());
      }
      const execIds = executionIds.get(repo) ?? [];
      const selIds = selectionIds.get(repo) ?? [];
      await source.markExported(execIds, selIds);
      marked += execIds.length + selIds.length;
    };
    await Promise.all([...groups].map(send));
    return marked;
  }

  private async flushNotes(source: TelemetrySource, down: Set<string>): Promise<number> {
    const pending = await source.unscoredSelections();
    const instance = (await source.meta()).instance;
    const groups = new Map<string, Group<ReturnType<typeof evaluationRecords>[number]>>();
    const illegal: string[] = [];
    for (const selection of pending) {
      const { repo } = selection;
      const rounds = new Map<string, Awaited<ReturnType<TelemetrySource["round"]>>>();
      const scores = new Map<string, Awaited<ReturnType<TelemetrySource["scores"]>>>();
      const rows = await source.phaseExecutions(selection.card_id, selection.generation, selection.phase);
      for (const row of rows) {
        scores.set(row.execution_id, await source.scores(row.execution_id));
        rounds.set(
          row.stage,
          await source.round(selection.card_id, selection.generation, row.stage, selection.attempt),
        );
      }
      const records = evaluationRecords(
        selection,
        (stage) => rounds.get(stage) ?? [],
        (executionId) => scores.get(executionId) ?? [],
        { instance, epoch: (await source.meta()).epoch },
      );
      if (!bankId(repo)) {
        illegal.push(selection.selection_id);
        continue;
      }
      const group = groups.get(repo) ?? { ids: [], body: [] };
      group.ids.push(selection.selection_id);
      group.body.push(...records);
      groups.set(repo, group);
    }
    if (illegal.length > 0) {
      this.log("tracepatrol notes dropped: scope does not match ^[a-z0-9][a-z0-9_-]{0,63}$");
      await source.markScoresExported(illegal);
    }
    let records = 0;
    const send = async ([repo, group]: [string, Group<ReturnType<typeof evaluationRecords>[number]>]) => {
      if (group.body.length > 0) {
        const payload = {
          resourceLogs: [{ resource: resource(scopeFor(repo), instance), scopeLogs: [{ logRecords: group.body }] }],
        };
        const result = await this.post(down, repo, "/v1/logs", payload);
        const kind = classifyResponse(result.status, result.body, result.network);
        if (kind === "retry") {
          this.log(
            `tracepatrol notes retry: ${result.network ? redact(String(result.body)) : `HTTP ${result.status}`}`,
          );
          return;
        }
        if (kind === "drop")
          this.log(`tracepatrol notes dropped: HTTP ${result.status} ${redact(partialMessage(result.body))}`.trim());
        records += group.body.length;
      }
      await source.markScoresExported(group.ids);
    };
    await Promise.all([...groups].map(send));
    return records;
  }
}
