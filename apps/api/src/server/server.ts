import { timingSafeEqual } from "node:crypto";
import type { BridgeMode, RequestWriter, Store, WorkflowsView } from "@omnipatrol/host";
import { MAX_REQUEST_BYTES, postCard, postCommand, postImprove, requestStatus } from "./api/commands.ts";
import { RESOURCES } from "./api/index.ts";
import { events, executions, stream } from "./live.ts";

export type Options = {
  host?: string;
  port: number;
  token: string;
  /** Lets the API write requests. Without it, every POST is refused. */
  operatorToken?: string | undefined;
  repositories?: readonly string[];
  /** The repositories where `/improve` is on. */
  improveRepositories?: readonly string[];
  workflows?: WorkflowsView;
  openRequests?(): RequestWriter;
  openStore(): Promise<Store>;
  /** The mode the running bridge stamped in its heartbeat. Every POST is a write and is refused unless it proves full mode. */
  bridgeMode?: () => BridgeMode | null;
};

function authenticated(value: string | null, token: string): boolean {
  const actual = Buffer.from(value ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function serve(options: Options): { port: number; stop(): void } {
  const bindHost = options.host ?? "127.0.0.1";
  const server = Bun.serve({
    hostname: bindHost,
    port: options.port,
    maxRequestBodySize: MAX_REQUEST_BYTES,
    async fetch(request, instance) {
      const host = (request.headers.get("host") ?? "").toLowerCase();
      const allowed = new Set([`127.0.0.1:${instance.port}`, `localhost:${instance.port}`]);
      if (bindHost !== "0.0.0.0") allowed.add(`${bindHost.toLowerCase()}:${instance.port}`);
      if (!allowed.has(host)) return new Response("Invalid host", { status: 421 });
      const url = new URL(request.url);
      if (request.method === "POST") return post(request, url, options);
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      if (url.pathname === "/health/live") return Response.json({ status: "live" });
      if (url.pathname === "/health") return Response.json({ status: "ok" });
      if (url.pathname.startsWith("/api/")) {
        if (!authenticated(request.headers.get("authorization"), options.token)) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (url.pathname === "/api/v1/workflows") {
          return Response.json(options.workflows ?? { default: "", workflows: [] });
        }
        if (url.pathname === "/api/v1/live/stream") {
          let cursor: Record<string, number> = {};
          try {
            const parsed: unknown = JSON.parse(url.searchParams.get("cursor") ?? "{}");
            if (
              !parsed ||
              typeof parsed !== "object" ||
              Array.isArray(parsed) ||
              Object.entries(parsed).some(
                ([key, value]) => key.length > 200 || !Number.isSafeInteger(value) || Number(value) < 0,
              ) ||
              Object.keys(parsed).length > 1000
            )
              throw new Error("Invalid cursor");
            cursor = parsed as Record<string, number>;
          } catch {
            return new Response("Invalid cursor", { status: 400 });
          }
          return stream(options.openStore, request.signal, cursor);
        }
        let store: Store | undefined;
        try {
          const asked = /^\/api\/v1\/requests\/(\d+)$/.exec(url.pathname);
          if (asked && options.openRequests) {
            const writer = options.openRequests();
            try {
              return await requestStatus(writer, Number(asked[1]));
            } finally {
              await writer.close();
            }
          }
          store = await options.openStore();
          if (url.pathname === "/api/v1/live") return Response.json({ executions: await executions(store) });
          const history = /^\/api\/v1\/executions\/([^/]+)\/events$/.exec(url.pathname);
          if (history) {
            const after = Number(url.searchParams.get("after") ?? "0");
            const limit = Number(url.searchParams.get("limit") ?? "200");
            if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
              return new Response("Invalid cursor", { status: 400 });
            return Response.json({
              events: await events(store, decodeURIComponent(history[1] ?? ""), after, limit),
            });
          }
          for (const resource of RESOURCES) {
            const match = resource.pattern.exec(url.pathname);
            if (!match) continue;
            const params = Object.fromEntries(
              Object.entries(match.groups ?? {}).map(([key, value]) => [key, decodeURIComponent(value)]),
            );
            const result = await resource.get({
              store,
              params,
              improveRepositories: options.improveRepositories ?? [],
            });
            if (result === null) return new Response("Not found", { status: 404 });
            return typeof result === "string"
              ? new Response(result, { headers: { "content-type": "text/plain; charset=utf-8" } })
              : Response.json(result);
          }
          return new Response("Not found", { status: 404 });
        } catch {
          return Response.json({ error: "database_unavailable" }, { status: 503 });
        } finally {
          await store?.close();
        }
      }
      return new Response("Not found", { status: 404 });
    },
  });
  if (server.port === undefined) throw new Error("server has no TCP port");
  return { port: server.port, stop: () => server.stop(true) };
}

/** Every POST: the operator token, the request header and the same host check as a read. */
async function post(request: Request, url: URL, options: Options): Promise<Response> {
  if (!url.pathname.startsWith("/api/")) return new Response("Method not allowed", { status: 405 });
  const header = request.headers.get("authorization");
  const operator = options.operatorToken !== undefined && authenticated(header, options.operatorToken);
  if (!operator)
    return authenticated(header, options.token)
      ? new Response("Forbidden", { status: 403 })
      : new Response("Unauthorized", { status: 401 });
  if (request.headers.get("x-patrol-request") !== "1")
    return Response.json({ error: "missing X-Patrol-Request" }, { status: 400 });
  if (!options.openRequests) return new Response("Method not allowed", { status: 405 });
  const mode = options.bridgeMode?.() ?? null;
  if (mode !== "full")
    return Response.json(
      {
        error:
          mode === "read"
            ? "read mode: no GitHub App (cards are off)"
            : "no bridge heartbeat proves full mode (start the bridge first)",
      },
      { status: 409 },
    );
  const command = /^\/api\/v1\/cards\/([^/]+)\/commands$/.exec(url.pathname);
  if (url.pathname === "/api/v1/improve") {
    const writer = options.openRequests();
    try {
      return await postImprove(request, options.repositories ?? [], writer);
    } finally {
      await writer.close();
    }
  }
  const creating = url.pathname === "/api/v1/cards";
  if (!command && !creating) return new Response("Not found", { status: 404 });
  const writer = options.openRequests();
  let store: Store | undefined;
  try {
    if (creating) return await postCard(request, options.repositories ?? [], writer);
    store = await options.openStore();
    return await postCommand(request, decodeURIComponent(command?.[1] ?? ""), store, writer);
  } catch {
    return Response.json({ error: "database_unavailable" }, { status: 503 });
  } finally {
    await store?.close();
    await writer.close();
  }
}
