/** Strict loading of omnipatrol.yaml. */

import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { canonicalJson, type Stage, sha256Hex } from "@omnipatrol/kernel";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { DATABASE_URL_ENV, parseDatabaseUrl } from "./database.ts";
import {
  type ContextpatrolConfig,
  contextpatrolSchema,
  type TracepatrolConfig,
  tracepatrolSchema,
} from "./integrations.ts";
import {
  agentRef,
  buildWorkflows,
  ConfigError,
  type ContextKind,
  contextList,
  dumpWorkflows,
  EFFORT,
  HARNESS,
  refuseProfiles,
  validateWorkflowContexts,
  type WorkflowConfig,
  workflowSchema,
} from "./workflows.ts";

export {
  type AgentRef,
  agentLabel,
  ConfigError,
  type ContextKind,
  type StageConfig,
  type WorkflowConfig,
} from "./workflows.ts";

const repoName = z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/);

/** What one repository changes from the defaults. `deploy` is run by the deploy service, never by the bridge. */
const commandSchema = z.array(z.string().min(1)).min(1);
export const repositoryBackend = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("github"),
    operators: z.array(z.string().min(1)).min(1),
    required_checks: z.array(z.string()),
  }),
  z.strictObject({
    kind: z.literal("local"),
    path: z.string().min(1),
    branch: z.string().min(1),
    checks: z.record(z.string().min(1), commandSchema),
  }),
  z.strictObject({
    kind: z.literal("forgejo"),
    url: z.url().refine((value) => {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
    }, "expected an HTTP(S) URL without credentials"),
    repository: repoName.optional(),
    username: z.string().min(1),
    token_env: z.string().regex(/^PATROL_[A-Z_]+$/),
    operators: z.array(z.string().min(1)).min(1),
    required_checks: z.array(z.string()),
    draft_prefix: z.string().min(1).default("WIP:"),
  }),
]);
export type RepositoryBackend = z.infer<typeof repositoryBackend>;

const secretName = z.string().regex(/^PATROL_[A-Z_]+$/);
export const openCodeReviewSchema = z.strictObject({
  command: z
    .string()
    .regex(/^[A-Za-z0-9._/-]+$/)
    .refine((value) => !value.split("/").includes(".."), "command must not contain ..")
    .default("ocr"),
  url_env: secretName.default("PATROL_OCR_LLM_URL"),
  token_env: secretName.default("PATROL_OCR_LLM_TOKEN"),
  model_env: secretName.default("PATROL_OCR_LLM_MODEL"),
  use_anthropic: z.boolean().default(false),
  language: z
    .string()
    .regex(/^[A-Za-z0-9 ._-]+$/)
    .default("Portuguese"),
});

export type OpenCodeReviewConfig = z.infer<typeof openCodeReviewSchema>;

export const reviewProvider = z.enum(["open-code-review", "codex-github"]);

const improveInput = z.enum(["codebase", "memory", "stats", "proposals"]);
/** `/improve` for one repository: absent is off. */
export const improveSchema = z.strictObject({
  agent: agentRef,
  harness: z.enum(HARNESS),
  model: z.string().min(1),
  effort: z.enum(EFFORT).nullable().default(null),
  inputs: z
    .array(improveInput)
    .default([...improveInput.options])
    .refine((items) => new Set(items).size === items.length, "repeated input"),
  max_open: z.int().min(1).max(5).default(1),
  schedule: z.enum(["off", "weekly"]).default("off"),
});
export type ImproveConfig = z.infer<typeof improveSchema>;

const repoSchema = z.strictObject({
  backend: repositoryBackend,
  review: z.array(reviewProvider).default([]),
  improve: improveSchema.optional(),
  disable_contexts: contextList.default([]),
  image: z.string().min(1).optional(),
  policy: z.string().min(1).optional(),
  deploy: z.array(z.string().min(1)).min(1).optional(),
});

const githubSchema = z.strictObject({
  project: z
    .strictObject({
      owner: z.string().min(1),
      number: z.int().positive(),
      stage_field: z.string().min(1).default("Status"),
    })
    .optional(),
  /** Owners with a GitHub App and a sandbox token of their own; the others use the one account. */
  apps: z
    .record(
      z.string().regex(/^[A-Za-z0-9-]+$/),
      z.strictObject({
        /** Names the secrets of this account, `PATROL_OMNIPATROL_APP_ID_<suffix>` and the rest: what omnipatrol-secrets.env accepts. */
        suffix: z.string().regex(/^[A-Z_]+$/),
        sandbox_provider: z.string().min(1).optional(),
      }),
    )
    .optional(),
});

export const codexReviewSchema = z.strictObject({
  bot_login: z.string().min(1).default("chatgpt-codex-connector[bot]"),
});

const fileSchema = z
  .strictObject({
    version: z.literal(1),
    github: githubSchema.optional(),
    openshell: z.strictObject({
      gateway: z.string().min(1).nullable().default(null),
      image: z.string().min(1),
      policy: z.string().min(1).default("deployment/host-image/policy.yaml"),
    }),
    workflows: z.record(z.string(), workflowSchema),
    workflow_limits: z.record(z.string(), z.int().positive()).default({
      agy: 2,
      codex: 1,
      claude: 2,
      grok: 2,
      opencode: 2,
      pi: 2,
    }),
    runtime: z.strictObject({
      instance: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, "runtime.instance must be a short slug"),
      poll_seconds: z.int().positive().default(30),
      max_active_executions: z.int().positive().default(4),
      standard_timeout_seconds: z.int().positive().default(1200),
      build_timeout_seconds: z.int().positive().default(3600),
      state_dir: z.string().min(1),
    }),
    plugins: z.array(z.string().min(1)).default(["plugins/patrol-workflow"]),
    repos: z.record(repoName, repoSchema).default({}),
    tracepatrol: tracepatrolSchema.optional(),
    contextpatrol: contextpatrolSchema.optional(),
    open_code_review: openCodeReviewSchema.optional(),
    codex_review: codexReviewSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (Object.keys(data.repos).length === 0) ctx.addIssue("configure at least one repository");
    const openCode = data.open_code_review != null;
    const forgejo = new Set<string>();
    for (const [repo, settings] of Object.entries(data.repos)) {
      if (settings.review.includes("codex-github") && settings.backend.kind !== "github")
        ctx.addIssue(`codex-github review needs the github backend: ${repo}`);
      if (settings.review.includes("open-code-review") && !openCode)
        ctx.addIssue(`open-code-review review needs the open_code_review section: ${repo}`);
      if (settings.backend.kind === "forgejo") {
        const url = new URL(settings.backend.url).href.replace(/\/$/, "");
        const destination = `${url}/${settings.backend.repository ?? repo}`.toLowerCase();
        if (forgejo.has(destination)) ctx.addIssue(`${repo} repeats a Forgejo repository`);
        forgejo.add(destination);
      }
    }
    for (const repo of data.contextpatrol?.repositories ?? []) {
      if (!(repo in data.repos)) ctx.addIssue(`contextpatrol repository not configured: ${repo}`);
    }
    validateWorkflowContexts(data.workflows, ctx);
  });

type FileData = z.infer<typeof fileSchema>;

/** `owner` is null for the one account, whose secrets have no suffix. */
export type Account = { owner: string | null; suffix: string; sandbox_provider: string };

export const DEFAULT_ACCOUNT: Account = { owner: null, suffix: "", sandbox_provider: "patrol-github" };

export type Config = {
  version: 1;
  instance: string;
  github: {
    project?: { owner: string; number: number; stage_field: string } | undefined;
    apps?: Record<string, { suffix: string; sandbox_provider?: string | undefined }> | undefined;
  };
  openshell: { gateway: string | null; image: string; policy: string };
  workflows: Record<string, WorkflowConfig>;
  defaultWorkflow: string;
  workflow_limits: Record<string, number>;
  workflowOf(name?: string | null): WorkflowConfig;
  runtime: {
    instance: string;
    poll_seconds: number;
    max_active_executions: number;
    standard_timeout_seconds: number;
    build_timeout_seconds: number;
    state_dir: string;
  };
  repos: FileData["repos"];
  tracepatrol: TracepatrolConfig | null;
  contextpatrol: ContextpatrolConfig | null;
  openCodeReview: OpenCodeReviewConfig | null;
  codexReview: { bot_login: string };
  /** The plugin directories, as written, relative to the root. */
  plugins: string[];
  contextEnabled(repo: string): boolean;
  repositories: string[];
  backend(repo: string): RepositoryBackend;
  operators(repo: string): string[];
  reviewProviders(repo: string): ("open-code-review" | "codex-github")[];
  /** `/improve` of a repository, or null when it is off. */
  improve(repo: string): ImproveConfig | null;
  improveRepositories(): string[];
  contextsFor(repo: string, agent: { contexts: readonly ContextKind[] }): ContextKind[];
  root: string;
  /** `PATROL_OMNIPATROL_DATABASE_URL` from the secrets file, or null when it is not in the environment. */
  databaseUrl: string | null;
  configHash: string;
  path(relativePath: string): string;
  requiredChecks(repo: string): string[];
  /** The credentials a repository is reached with, by its owner. */
  account(repo: string): Account;
  /** The image and the policy file of a repository's sandboxes. */
  sandbox(repo: string): { image: string; policy: string };
  deploy(repo: string): string[] | null;
  timeout(stage: Stage): number;
  ensureStateDir(): string;
};

/** Parses an already-loaded `omnipatrol.yaml` data object against the schema and relative `root` assets. */
export function parseConfigData(
  raw: unknown,
  env: Record<string, string | undefined> = process.env,
  root = process.cwd(),
): Config {
  refuseProfiles(raw);
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) throw new ConfigError(formatIssues(parsed.error));
  const data = parsed.data;
  const github = data.github ?? {};
  const repositories = Object.keys(data.repos);
  const workflows = buildWorkflows(data.workflows);
  const defaultWorkflow = Object.values(workflows).find((wf) => wf.default)?.name;
  if (!defaultWorkflow) throw new ConfigError("exactly one workflow must set default: true");
  const stateDir = expandHome(data.runtime.state_dir);
  const apps = github.apps;
  const config: Config = {
    version: 1,
    instance: data.runtime.instance,
    github,
    repositories,
    backend(repo) {
      const backend = data.repos[repo]?.backend;
      if (!backend) throw new ConfigError(`repository not configured: ${repo}`);
      if (backend.kind !== "local") return backend;
      return {
        ...backend,
        path:
          backend.path.startsWith("~/") || backend.path === "~"
            ? expandHome(backend.path)
            : resolve(root, backend.path),
      };
    },
    operators(repo) {
      const backend = this.backend(repo);
      return backend.kind === "local" ? [] : backend.operators;
    },
    reviewProviders(repo) {
      const row = data.repos[repo];
      if (!row) throw new ConfigError(`repository not configured: ${repo}`);
      return row.review;
    },
    improve(repo) {
      return data.repos[repo]?.improve ?? null;
    },
    improveRepositories() {
      return repositories.filter((repo) => data.repos[repo]?.improve != null);
    },
    contextsFor(repo, agent) {
      const disabled = new Set(data.repos[repo]?.disable_contexts ?? []);
      return agent.contexts.filter((kind) => !disabled.has(kind));
    },
    openshell: data.openshell,
    workflows,
    defaultWorkflow,
    workflow_limits: data.workflow_limits,
    workflowOf(name) {
      const target = name || defaultWorkflow;
      const found = workflows[target];
      if (!found) throw new ConfigError(`unknown workflow ${target}`);
      return found;
    },
    runtime: { ...data.runtime, state_dir: stateDir },
    repos: data.repos,
    tracepatrol: data.tracepatrol ?? null,
    contextpatrol: data.contextpatrol ?? null,
    openCodeReview: data.open_code_review ?? null,
    codexReview: data.codex_review ?? { bot_login: "chatgpt-codex-connector[bot]" },
    plugins: data.plugins,
    contextEnabled(repo) {
      return this.contextpatrol?.repositories.includes(repo) ?? false;
    },
    root,
    databaseUrl: env[DATABASE_URL_ENV] === undefined ? null : parseDatabaseUrl(env[DATABASE_URL_ENV]),
    configHash: "",
    path(relativePath) {
      return inside(root, relativePath);
    },
    requiredChecks(repo) {
      const backend = this.backend(repo);
      return backend.kind === "local" ? Object.keys(backend.checks) : backend.required_checks;
    },
    account(repo) {
      const owner = (repo.split("/")[0] ?? "").toLowerCase();
      const found = Object.entries(apps ?? {}).find(([name]) => name.toLowerCase() === owner);
      if (!found) return DEFAULT_ACCOUNT;
      const { suffix, sandbox_provider } = found[1];
      const named = `patrol-github-${suffix.toLowerCase().replaceAll("_", "-")}`;
      return { owner, suffix: `_${suffix}`, sandbox_provider: sandbox_provider ?? named };
    },
    sandbox(repo) {
      const own = data.repos[repo];
      return {
        image: own?.image ?? data.openshell.image,
        policy: inside(root, own?.policy ?? data.openshell.policy),
      };
    },
    deploy(repo) {
      return data.repos[repo]?.deploy ?? null;
    },
    timeout(stage) {
      return stage === "build" ? data.runtime.build_timeout_seconds : data.runtime.standard_timeout_seconds;
    },
    ensureStateDir() {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      chmodSync(stateDir, 0o700);
      return stateDir;
    },
  };
  config.configHash = sha256Hex(canonicalJson(dump(config)));
  config.path(config.openshell.policy);
  for (const repo of repositories) config.sandbox(repo);
  for (const wf of Object.values(workflows)) {
    for (const stage of Object.values(wf.stages)) {
      config.path(stage.rubric);
    }
  }
  for (const plugin of config.plugins) config.path(plugin);
  return config;
}

/**
 * `root` is the release the relative paths of the file are read from. It defaults to the folder of the file, which is
 * what a checkout with its configuration inside does; an installation keeps the file in `~/.config/patrol/` and passes
 * the release instead.
 */
export function loadConfig(
  path: string,
  env: Record<string, string | undefined> = process.env,
  root = resolve(path, ".."),
): Config {
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, "utf8"));
  } catch (exc) {
    throw new ConfigError(exc instanceof Error ? exc.message : "unreadable");
  }
  return parseConfigData(raw, env, root);
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

function inside(root: string, relativePath: string): string {
  const path = resolve(root, relativePath);
  const fromRoot = relative(root, path);
  if (fromRoot.startsWith("..") || isAbsolute(fromRoot) || !existsSync(path)) {
    throw new ConfigError(`${relativePath} does not exist inside ${root}`);
  }
  return path;
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return resolve(path);
}

function dump(config: Config): unknown {
  return {
    version: config.version,
    instance: config.instance,
    github: config.github,
    openshell: config.openshell,
    workflow_limits: config.workflow_limits,
    workflows: dumpWorkflows(config.workflows),
    runtime: config.runtime,
    repos: config.repos,
    tracepatrol: config.tracepatrol,
    contextpatrol: config.contextpatrol,
    openCodeReview: config.openCodeReview,
    codexReview: config.codexReview,
    plugins: config.plugins,
  };
}

/** Formats a validated omnipatrol configuration object as deterministic YAML. */
export function stringifyConfig(doc: unknown): string {
  return stringifyYaml(doc, { lineWidth: 120 });
}
