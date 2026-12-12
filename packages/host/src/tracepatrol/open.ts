/** Enabled clients open a connection. Disabled clients are a value, not a missing branch. */

import { destinations, ingestDestinations, type Section } from "./destinations.ts";
import { Exporter, type ExporterOptions } from "./exporter.ts";
import { MemoryClient, type MemoryConfig, type MemoryOptions, type Recalled } from "./mcp.ts";

export type { MemoryConfig };

export type TelemetryConfig = Section & { enabled: boolean };

import type { MemoryRecord, TelemetrySource } from "./types.ts";

export interface TelemetryPort {
  readonly enabled: boolean;
  flush(source: TelemetrySource): Promise<number>;
  check(): Promise<string | null>;
}

export interface MemoryPort {
  readonly enabled: boolean;
  /** Throws `MemoryUnavailable` when the lessons cannot be read now. */
  recall(repo: string, query: string, phase: "spec" | "plan" | "build" | null): Promise<Recalled[]>;
  retain(repo: string, records: MemoryRecord[]): Promise<void>;
  check(): Promise<string | null>;
}

export class DisabledTelemetry implements TelemetryPort {
  readonly enabled = false;
  async flush(): Promise<number> {
    return 0;
  }
  async check(): Promise<string | null> {
    return null;
  }
}

export class DisabledMemory implements MemoryPort {
  readonly enabled = false;
  async recall(): Promise<Recalled[]> {
    return [];
  }
  async retain(): Promise<void> {}
  async check(): Promise<string | null> {
    return null;
  }
}

export function openTelemetry(
  config: TelemetryConfig,
  env: Record<string, string | undefined>,
  extra: Pick<ExporterOptions, "fetchImpl" | "log"> = {},
): TelemetryPort {
  if (!config.enabled) return new DisabledTelemetry();
  return new Exporter({ destinations: destinations(config, env, "telemetry"), ...extra });
}

export function openMemory(
  config: MemoryConfig,
  env: Record<string, string | undefined>,
  extra: Pick<MemoryOptions, "fetchImpl" | "log" | "session"> & {
    /** Lessons are written to the telemetry endpoint of their repository. */
    telemetry?: Pick<TelemetryConfig, "endpoint" | "repositories">;
  } = {},
): MemoryPort {
  if (!config.enabled) return new DisabledMemory();
  const repositories = Object.fromEntries(
    Object.entries(config.repositories ?? {}).map(([repo, entry]) => [
      repo,
      {
        ...(entry.url !== undefined ? { endpoint: entry.url } : {}),
        ...(entry.secret_env !== undefined ? { secret_env: entry.secret_env } : {}),
      },
    ]),
  );
  const query = destinations({ endpoint: config.url, secret_env: config.secret_env, repositories }, env, "memory");
  const { telemetry, ...client } = extra;
  const ingest = telemetry && ingestDestinations(telemetry, query, Object.keys(repositories));
  return new MemoryClient({ config, token: query("").token, query, ...(ingest ? { ingest } : {}), ...client });
}
