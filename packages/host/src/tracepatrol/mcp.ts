/** MCP reads for tracepatrol. Curated writes go out as OTLP memory spans (`upsert_memory`), never as an MCP tool. */

import { type Destination, type Destinations, single } from "./destinations.ts";

/** Host-side memory client settings. */
export type MemoryConfig = {
  enabled: boolean;
  url: string;
  secret_env: string;
  max_tokens: number;
  repositories?: Record<string, { url?: string; secret_env?: string }>;
};

import { cleanRecords, memorySpans } from "./memory-records.ts";
import { classifyResponse, endpointUrl, partialMessage, postJson, resource } from "./otlp.ts";
import { redact } from "./redact.ts";
import { bankId } from "./scope.ts";
import type { SessionMeta } from "./session.ts";
import type { MemoryRecord } from "./types.ts";

const RETRYABLE = new Set([429, 502, 503, 504]);
const DEFAULT_TELEMETRY = "http://127.0.0.1:4318";

export class MemoryUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryUnavailable";
  }
}

/** A lesson as `recall_memories` answers it. `proofCount` is the number of distinct issues that taught it. */
export type Recalled = { documentId: string; kind: string | null; when: string; text: string; proofCount: number };

export type MemoryOptions = {
  config: MemoryConfig;
  token: string;
  /** OTLP base for memory spans. Defaults to the local tracepatrol listener. */
  telemetryEndpoint?: string;
  /** The query service of each repository; without it, `config.url` and `token` for all. */
  query?: Destinations;
  /** Where each repository's lessons are written; without it, `telemetryEndpoint` and `token` for all. */
  ingest?: Destinations;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  /** Session stamped on retained lessons. */
  session?: SessionMeta;
};

type RpcResult = { status: number; body: unknown; network: boolean };

export class MemoryClient {
  readonly enabled = true;

  private readonly query: Destinations;
  private readonly ingest: Destinations;

  constructor(private readonly options: MemoryOptions) {
    this.query = options.query ?? single(options.config.url, options.token);
    this.ingest = options.ingest ?? single(options.telemetryEndpoint ?? DEFAULT_TELEMETRY, options.token);
  }

  private log(message: string): void {
    this.options.log?.(redact(message));
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    to: Destination = this.query(""),
  ): Promise<RpcResult> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      const response = await fetchImpl(to.endpoint.replace(/\/$/, ""), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${to.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await response.text();
      try {
        return { status: response.status, body: text ? (JSON.parse(text) as unknown) : {}, network: false };
      } catch {
        return { status: response.status, body: {}, network: false };
      }
    } catch (exc) {
      const message = exc instanceof Error ? exc.message : "network";
      return { status: 0, body: message, network: true };
    }
  }

  /** Tool payload, null when the call was rejected for good, or throws when the outbox should retry. */
  private result(response: RpcResult): Record<string, unknown> | null {
    if (response.network || RETRYABLE.has(response.status) || response.status >= 500) {
      throw new MemoryUnavailable(
        response.network ? redact(String(response.body)) || "network" : `HTTP ${response.status}`,
      );
    }
    if (response.status !== 200) {
      this.log(`memory: HTTP ${response.status}`);
      return null;
    }
    const envelope = response.body as { result?: Record<string, unknown> };
    const result = envelope.result ?? {};
    if (result.isError === true) {
      // A tool error is text, `CODE: message`, and final: an unavailable service answers 503 instead.
      const blocks = (Array.isArray(result.content) ? result.content : []) as { text?: unknown }[];
      const text = blocks
        .map((block) => (typeof block?.text === "string" ? block.text : ""))
        .join(" ")
        .trim();
      this.log(`memory: ${redact(text || "rejected")}`);
      return null;
    }
    const structured = result.structuredContent;
    if (
      structured &&
      typeof structured === "object" &&
      !Array.isArray(structured) &&
      Object.keys(structured).length > 0
    ) {
      return structured as Record<string, unknown>;
    }
    const content = result.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
          try {
            const parsed = JSON.parse(String((block as { text?: string }).text ?? "")) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
              return parsed as Record<string, unknown>;
          } catch {
            return {};
          }
        }
      }
    }
    return result;
  }

  async check(): Promise<string | null> {
    for (const to of this.query.all) {
      const problem = await this.checkOne(to);
      if (problem) return this.query.all.length > 1 ? `${to.endpoint}: ${problem}` : problem;
    }
    return null;
  }

  private async checkOne(to: Destination): Promise<string | null> {
    try {
      const payload = this.result(await this.rpc("tools/list", {}, to));
      if (!payload) return "memory rejected";
      const names = Array.isArray(payload.tools)
        ? payload.tools.map((tool) => (tool && typeof tool === "object" ? (tool as { name?: string }).name : undefined))
        : [];
      return names.includes("recall_memories") ? null : "recall_memories missing";
    } catch (exc) {
      return redact(exc instanceof Error ? exc.message : "memory") || "memory";
    }
  }

  /**
   * The lessons of one repository for one phase. The scope is the repository and the tag is the phase, so no other
   * repository and no other phase can come back. Without a phase the recall asks each phase in turn, because the
   * gateway requires at least one tag, and merges the answers without repeats. Any failure, rejection included,
   * throws `MemoryUnavailable`.
   */
  async recall(repo: string, query: string, phase: "spec" | "plan" | "build" | null): Promise<Recalled[]> {
    const scope = bankId(repo);
    if (!scope) {
      this.log("memory recall dropped: scope does not match the gateway");
      return [];
    }
    const phases = phase === null ? (["spec", "plan", "build"] as const) : [phase];
    const out: Recalled[] = [];
    const seen = new Set<string>();
    for (const tag of phases) {
      for (const item of await this.recallOne(repo, scope, query, `phase:${tag}`)) {
        if (item.documentId && seen.has(item.documentId)) continue;
        seen.add(item.documentId);
        out.push(item);
      }
    }
    return out;
  }

  private async recallOne(repo: string, scope: string, query: string, tag: string): Promise<Recalled[]> {
    const arguments_ = {
      scope,
      query: query.slice(0, 4000),
      tags: [tag],
      maxTokens: this.options.config.max_tokens,
    };
    const payload = this.result(
      await this.rpc("tools/call", { name: "recall_memories", arguments: arguments_ }, this.query(repo)),
    );
    if (!payload) throw new MemoryUnavailable("recall rejected");
    const out: Recalled[] = [];
    for (const hit of Array.isArray(payload.memories) ? payload.memories : []) {
      if (!hit || typeof hit !== "object") continue;
      const row = hit as Record<string, unknown>;
      out.push({
        documentId: String(row.documentId ?? ""),
        kind: typeof row.kind === "string" ? row.kind : null,
        when: String(row.occurredAt ?? ""),
        text: String(row.text ?? ""),
        proofCount: Number.isInteger(row.proofCount) ? Number(row.proofCount) : 1,
      });
    }
    return out;
  }

  async retain(repo: string, records: MemoryRecord[]): Promise<void> {
    const scope = bankId(repo);
    if (!scope) {
      this.log("memory retain dropped: scope does not match the gateway");
      return;
    }
    const clean = cleanRecords(records, (message) => this.log(message));
    if (clean.length === 0) return;
    const meta = this.options.session ?? { instance: "local", epoch: "0" };
    const { endpoint, token } = this.ingest(repo);
    const payload = {
      resourceSpans: [
        {
          resource: resource(scope, meta.instance),
          scopeSpans: [{ scope: { name: "patrol" }, spans: memorySpans(scope, clean, meta) }],
        },
      ],
    };
    let result: Awaited<ReturnType<typeof postJson>>;
    try {
      result = await postJson(this.options.fetchImpl ?? fetch, endpointUrl(endpoint, "/v1/traces"), token, payload);
    } catch (exc) {
      throw new MemoryUnavailable(redact(exc instanceof Error ? exc.message : "network") || "network");
    }
    const kind = classifyResponse(result.status, result.body, result.network);
    if (kind === "retry") {
      const detail = result.network ? redact(String(result.body)) || "network" : `HTTP ${result.status}`;
      throw new MemoryUnavailable(detail);
    }
    if (kind === "drop") {
      this.log(`memory retain dropped: HTTP ${result.status} ${redact(partialMessage(result.body))}`.trim());
    }
  }

  async listScopes(): Promise<Record<string, unknown> | null> {
    return this.call("list_scopes", {});
  }

  async listSessions(arguments_: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    return this.call("list_sessions", arguments_);
  }

  async getSession(arguments_: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    return this.call("get_session", arguments_);
  }

  private async call(name: string, arguments_: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    try {
      return this.result(await this.rpc("tools/call", { name, arguments: arguments_ }));
    } catch (exc) {
      if (exc instanceof MemoryUnavailable) throw exc;
      throw new MemoryUnavailable(redact(exc instanceof Error ? exc.message : "network"));
    }
  }
}
