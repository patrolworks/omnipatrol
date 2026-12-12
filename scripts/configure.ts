#!/usr/bin/env bun
/** Deterministic `lifecycle.configure` for omnipatrol: reads ConfigureInput on stdin and emits omnipatrol.yaml on stdout. */

import { join, resolve } from "node:path";
import {
  DEFAULT_WORKFLOWS,
  loadVersions,
  parseConfigData,
  stringifyConfig,
  validateConfigureSettings,
} from "@omnipatrol/config";
import {
  ConfigError,
  type ConfigureInput,
  parseConfigureInput,
  type RepositoryPolicy,
} from "../contract/config/config.ts";

function buildRepos(
  inputRepos: Record<string, RepositoryPolicy>,
  settings: ReturnType<typeof validateConfigureSettings>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const repo of Object.keys(inputRepos).sort()) {
    const policy = inputRepos[repo];
    if (!policy) continue;
    const custom = settings.repositories?.[repo];
    const backend = custom?.backend ?? {
      kind: "github",
      operators: [...policy.operators],
      required_checks: [...policy.required_checks],
    };
    const entry: Record<string, unknown> = { backend };
    if (custom?.review !== undefined) entry.review = custom.review;
    if (custom?.improve !== undefined) entry.improve = custom.improve;
    out[repo] = entry;
  }
  return out;
}

function buildTracepatrol(input: ConfigureInput): Record<string, unknown> | null {
  const telemetry = input.integrations.telemetry;
  if (!telemetry) return null;
  const endpoint = telemetry.urls.otlp;
  const queryUrl = telemetry.urls.query;
  if (!endpoint) throw new ConfigError("integrations.telemetry.urls.otlp", "is missing");
  if (!queryUrl) throw new ConfigError("integrations.telemetry.urls.query", "is missing");
  return {
    endpoint,
    query_url: queryUrl,
    secret_env: telemetry.secret_env,
  };
}

function buildContextpatrol(input: ConfigureInput): Record<string, unknown> | null {
  const context = input.integrations.context;
  if (!context) return null;
  const url = context.urls.mcp;
  if (!url) throw new ConfigError("integrations.context.urls.mcp", "is missing");
  return {
    url,
    secret_env: context.secret_env,
    repositories: Object.keys(input.repositories).sort(),
  };
}

/** Pure conversion from ConfigureInput JSON to deterministic omnipatrol.yaml text. */
export function configure(raw: unknown, root = resolve(import.meta.dir, "..")): string {
  const input = parseConfigureInput(raw);
  if (input.module !== "omnipatrol") {
    throw new ConfigError("module", `expected omnipatrol, got ${input.module}`);
  }
  const settings = validateConfigureSettings(input.settings, Object.keys(input.repositories));
  const versions = loadVersions(join(root, "deployment/versions.lock.yaml"));

  const doc: Record<string, unknown> = {
    version: 1,
    ...(input.github.project !== null
      ? {
          github: {
            project: {
              owner: input.github.owner,
              number: input.github.project.number,
              stage_field: input.github.project.stage_field,
            },
          },
        }
      : {}),
    openshell: {
      gateway: null,
      image: versions.image,
      policy: "deployment/host-image/policy.yaml",
    },
    workflows: settings.workflows ?? DEFAULT_WORKFLOWS,
    runtime: {
      instance: input.instance,
      state_dir: input.state_dir,
    },
    repos: buildRepos(input.repositories, settings),
  };

  const tracepatrol = buildTracepatrol(input);
  if (tracepatrol) doc.tracepatrol = tracepatrol;
  const contextpatrol = buildContextpatrol(input);
  if (contextpatrol) doc.contextpatrol = contextpatrol;
  if (settings.open_code_review !== undefined) doc.open_code_review = settings.open_code_review;
  if (settings.codex_review !== undefined) doc.codex_review = settings.codex_review;

  parseConfigData(doc, {}, root);
  return stringifyConfig(doc);
}

if (import.meta.main) {
  try {
    const rawText = await new Response(Bun.stdin.stream()).text();
    const parsed = JSON.parse(rawText) as unknown;
    process.stdout.write(configure(parsed));
  } catch (error) {
    const message = error instanceof Error ? error.message.replace(/\s+/g, " ").trim() : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  }
}
