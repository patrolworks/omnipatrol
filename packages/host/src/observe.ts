/** The bridge's logger, telemetry exporter and memory client, wired to each other. */

import type { Config, TracepatrolConfig } from "@omnipatrol/config";
import { createLogger, type Logger, LogQueue } from "./log.ts";
import { assertSameInstall, destinations } from "./tracepatrol/destinations.ts";
import { Exporter } from "./tracepatrol/exporter.ts";
import type { MemoryConfig } from "./tracepatrol/mcp.ts";
import { type MemoryPort, openMemory, type TelemetryConfig } from "./tracepatrol/open.ts";
import type { SessionMeta } from "./tracepatrol/session.ts";

export type Observability = { log: Logger; exporter: Exporter | null; memory: MemoryPort | null };

export function openObservability(
  config: Config,
  env: Record<string, string | undefined>,
  write: (text: string) => void,
  meta: SessionMeta = { instance: config.instance, epoch: "0" },
): Observability {
  const trace = config.tracepatrol;
  const queue = trace ? new LogQueue() : null;
  const log = createLogger(write, queue, Date.now, meta);
  // The clients' own messages have no card: they never go back into the queue.
  const note = (event: string) => (message: string) => log.warn(event, { message });
  if (!trace) return { log, exporter: null, memory: null };
  const { telemetry, memory: memoryConfig } = tracepatrolClients(trace);
  assertSameInstall(telemetry, memoryConfig);
  const memory = openMemory(memoryConfig, env, { telemetry, log: note("memory.client"), session: meta });
  const exporter = new Exporter({
    destinations: destinations(telemetry, env, "telemetry"),
    log: note("telemetry.export"),
    ...(queue ? { logs: queue } : {}),
  });
  return { log, exporter, memory };
}

/**
 * One TracePatrol section feeds both clients. The recall takes no score floor and no
 * second scope: the repository is the scope and the phase is the tag.
 */
export function tracepatrolClients(trace: TracepatrolConfig): { telemetry: TelemetryConfig; memory: MemoryConfig } {
  const repositories = trace.repositories ?? {};
  return {
    telemetry: {
      enabled: true,
      endpoint: trace.endpoint,
      secret_env: trace.secret_env,
      repositories: Object.fromEntries(
        Object.entries(repositories).map(([repo, entry]) => [
          repo,
          {
            ...(entry.endpoint !== undefined ? { endpoint: entry.endpoint } : {}),
            ...(entry.secret_env !== undefined ? { secret_env: entry.secret_env } : {}),
          },
        ]),
      ),
    },
    memory: {
      enabled: true,
      url: trace.query_url,
      secret_env: trace.secret_env,
      max_tokens: trace.max_tokens,
      repositories: Object.fromEntries(
        Object.entries(repositories).map(([repo, entry]) => [
          repo,
          {
            ...(entry.query_url !== undefined ? { url: entry.query_url } : {}),
            ...(entry.secret_env !== undefined ? { secret_env: entry.secret_env } : {}),
          },
        ]),
      ),
    },
  };
}

/** The distinct addresses doctor asked: the default and the repositories' own. */
export function addresses(fallback: string, repositories: Record<string, { endpoint?: string; url?: string }> = {}) {
  const own = Object.values(repositories).flatMap((entry) => entry.endpoint ?? entry.url ?? []);
  return [...new Set([fallback, ...own])].join(", ");
}
