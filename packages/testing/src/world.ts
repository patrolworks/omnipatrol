/** One Patrol wired to fakes. `reopen` is a new process with the same board. */

import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Config, loadConfig } from "@omnipatrol/config";
import {
  type Card,
  EventReader,
  type Logger,
  type MemoryPort,
  type PullRequest,
  Reconciler,
  type Store,
} from "@omnipatrol/host";
import { stringify } from "yaml";
import { testDatabase } from "../../../contract/database/testing.ts";
import type { ContextPort } from "../../host/src/contextpatrol/client.ts";
import type { Issues } from "../../host/src/forge/ports.ts";
import { openStoreAt, type TestDatabase } from "./db.ts";
import { FakeForge, type Issue } from "./fakes/github.ts";
import { FakePublisher } from "./fakes/publisher.ts";
import { FAKE_HARNESSES, FakeRuntime, type Step } from "./fakes/runtime.ts";

export const K = "o/r#1";
/** The key of the first card a new world creates. */
export const C = "P-1";
const ROOT = join(import.meta.dir, "../../..");
const PRODUCERS = { Spec: "analyst", Plan: "architect", Build: "developer" } as const;
const REVIEWERS = { Spec: "spec-reviewer", Plan: "architecture-reviewer", Build: "code-reviewer" } as const;
const HARNESS = ["claude", "opencode", "pi"] as const;

export type WorldInit = {
  script?: Record<string, Step[]>;
  candidates?: number;
  context?: Record<string, unknown>;
  codeContext?: ContextPort;
  memory?: MemoryPort | null;
  log?: Logger;
  max_active?: number;
  limits?: Record<string, number>;
  handoff?: "automatic" | "manual";
  enabled_through?: "Spec" | "Plan" | "Build";
  max_review_attempts?: number;
  max_infra_retries?: number;
  stages?: Record<string, unknown>;
  workflows?: Record<string, unknown>;
  /** `false` is a Patrol with no GitHub Project. */
  mirror?: boolean;
  apps?: Record<string, { suffix: string; sandbox_provider?: string }>;
  /** The `repos` section of the configuration. */
  repos?: Record<string, unknown>;
  /** The `open_code_review` and `codex_review` sections. */
  open_code_review?: Record<string, unknown>;
  codex_review?: Record<string, unknown>;
  /** `true` enables TracePatrol with a local endpoint. An object is the section. */
  tracepatrol?: true | Record<string, unknown>;
};

export class Clock {
  t = 1_000_000;
  call(): number {
    return this.t;
  }
}

export class World {
  readonly tmp: string;
  readonly config: Config;
  readonly clock = new Clock();
  readonly forge = new FakeForge();
  readonly rt: FakeRuntime;
  readonly pub: FakePublisher;
  readonly codeContext: ContextPort | null;
  readonly memory: MemoryPort | null;
  readonly log: Logger | undefined;
  /** Whether the GitHub Project mirrors the board; read at each `open`. */
  mirrored: boolean;
  private database: TestDatabase | null = null;
  store!: Store;
  rec!: Reconciler;
  last: { dispatched: number; accepted: number; errors: string[] } = { dispatched: 0, accepted: 0, errors: [] };

  constructor(tmp: string, init: WorldInit = {}) {
    for (const dir of ["plugins", "rubrics"]) cpSync(join(ROOT, dir), join(tmp, dir), { recursive: true });
    mkdirSync(join(tmp, "deployment/host-image"), { recursive: true });
    cpSync(join(ROOT, "deployment/host-image/policy.yaml"), join(tmp, "deployment/host-image/policy.yaml"));
    const maxActive = init.max_active ?? 4;
    const limits = init.limits ?? { codex: 1, claude: 2, opencode: 2, pi: 2 };
    const defaultWorkflow: Record<string, unknown> = {
      default: true,
      stages: init.stages ?? stages(init.candidates ?? 1),
    };
    if (init.handoff) defaultWorkflow.handoff = init.handoff;
    if (init.enabled_through) defaultWorkflow.enabled_through = init.enabled_through;
    if (init.max_review_attempts) defaultWorkflow.max_review_attempts = init.max_review_attempts;
    if (init.max_infra_retries != null) defaultWorkflow.max_infra_retries = init.max_infra_retries;
    const workflows = init.workflows ?? { default: defaultWorkflow };
    const backend = { kind: "github", operators: ["alice"], required_checks: ["test"] };
    const repos: Record<string, unknown> = {
      "o/r": { backend: { ...backend } },
      "o/s": { backend: { ...backend } },
    };
    for (const [name, settings] of Object.entries(init.repos ?? {})) {
      const current = (repos[name] ?? {}) as Record<string, unknown>;
      repos[name] = { ...current, ...(settings as Record<string, unknown>) };
    }
    const mirrored = init.mirror ?? true;
    const github =
      init.apps || mirrored
        ? {
            ...(init.apps ? { apps: init.apps } : {}),
            ...(mirrored ? { project: { owner: "o", number: 1 } } : {}),
          }
        : undefined;
    const contextpatrol = contextSection(init.context, Object.keys(repos));
    const tracepatrol =
      init.tracepatrol === true
        ? { endpoint: "http://127.0.0.1:9", query_url: "http://127.0.0.1:9" }
        : init.tracepatrol;
    const cfg = {
      version: 1,
      ...(github ? { github } : {}),
      openshell: { image: "img" },
      repos,
      ...(contextpatrol ? { contextpatrol } : {}),
      ...(init.open_code_review ? { open_code_review: init.open_code_review } : {}),
      ...(init.codex_review ? { codex_review: init.codex_review } : {}),
      ...(tracepatrol ? { tracepatrol } : {}),
      workflows,
      workflow_limits: limits,
      runtime: { instance: "test", state_dir: join(tmp, "state"), max_active_executions: maxActive },
    };
    writeFileSync(join(tmp, "omnipatrol.yaml"), stringify(cfg));
    this.tmp = tmp;
    this.config = loadConfig(join(tmp, "omnipatrol.yaml"));
    this.config.ensureStateDir();
    this.rt = new FakeRuntime(init.script);
    this.pub = new FakePublisher(this.forge);
    this.codeContext = init.codeContext ?? null;
    this.memory = init.memory ?? null;
    this.log = init.log;
    this.mirrored = init.mirror ?? true;
    this.forge.clock = () => this.clock.t;
  }

  get url(): string {
    if (!this.database) throw new Error("World has not been opened");
    return this.database.url;
  }

  /**
   * What `forge/open.ts` gives the bridge: a repository with the `local` backend has no tracker, so its cards live in
   * the store alone; every other repository goes to the fake forge.
   */
  private issuesPort(): Issues {
    const local = (repo: string) => this.config.backend(repo).kind === "local";
    const forge = this.forge;
    const publish = () => (forge as unknown as Partial<Issues>).ensureIssue?.bind(forge);
    return {
      get ensureIssue() {
        return publish();
      },
      botLogin: (repo) => (local(repo) ? "patrol" : forge.botLogin(repo)),
      get: async (repo, number) => {
        if (!local(repo)) return forge.get(repo, number);
        const card = await this.store.cardByIssue(repo, number);
        if (!card) return null;
        return {
          title: card.title,
          body: card.body,
          open: card.state !== "done",
          labels: [],
          updated_at: new Date(card.updated_at * 1000).toISOString(),
        };
      },
      listComments: async (repo, number) => (local(repo) ? [] : forge.listComments(repo, number)),
      commentedSince: async (repo, since) => (local(repo) ? [] : forge.commentedSince(repo, since)),
      permission: async (repo, login) => (local(repo) ? "none" : forge.permission(repo, login)),
      upsertComment: async (repo, number, marker, body) =>
        local(repo) ? 0 : forge.upsertComment(repo, number, marker, body),
      addLabel: async (repo, number, label) => {
        if (!local(repo)) await forge.addLabel(repo, number, label);
      },
      setOperationalLabel: async (repo, number, label) => {
        if (!local(repo)) await forge.setOperationalLabel(repo, number, label);
      },
      close: async (repo, number, reason) => {
        if (!local(repo)) await forge.close(repo, number, reason);
      },
    };
  }

  async open(): Promise<void> {
    if (!this.database) this.database = await testDatabase();
    this.store = openStoreAt(this.database.url, () => this.clock.call());
    await this.store.migrate(this.config.instance);
    const reader = new EventReader(
      this.store,
      this.rt,
      (name) => {
        const harness = FAKE_HARNESSES[name];
        if (!harness) throw new Error(`unknown harness ${name}`);
        return harness;
      },
      false,
    );
    this.rec = new Reconciler(
      this.config,
      this.store,
      { issues: this.issuesPort(), code: this.forge, mirror: this.mirrored ? this.forge : null },
      this.rt,
      this.pub,
      reader,
      FAKE_HARNESSES,
      this.memory,
      this.log,
      this.codeContext,
    );
  }

  async reopen(): Promise<void> {
    await this.close();
    await this.open();
  }

  async ticks(n = 1) {
    for (let i = 0; i < n; i += 1) {
      this.clock.t += 30;
      this.last = await this.rec.tick();
    }
    return this.last;
  }

  async until(pred: () => boolean | Promise<boolean>, limit = 60): Promise<void> {
    for (let i = 0; i < limit; i += 1) {
      if (await pred()) return;
      await this.ticks();
    }
    const item = await this.item();
    throw new Error(
      `not reached; state=${item?.state ?? "none"} reason=${item?.reason ?? ""} errors=${this.last.errors.join(" | ")}`,
    );
  }

  /** The card of an issue, `owner/repo#n`. */
  async item(key = K): Promise<Card | null> {
    const [repo, issue] = key.split("#");
    return await this.store.cardByIssue(repo as string, Number(issue));
  }

  issue(key = K): Issue {
    const found = this.forge.issues.get(key);
    if (!found) throw new Error(`missing issue ${key}`);
    return found;
  }

  async start(n = 1, fields: Partial<Issue> = {}): Promise<Issue> {
    return this.forge.add(n, { status: "Spec", ...fields });
  }

  async ready(): Promise<void> {
    await this.start();
    await this.until(async () => (await this.item())?.state === "ready");
    await this.ticks();
  }

  comments(key = K): string[] {
    return this.forge.botComments(key);
  }

  merge(fields: Partial<PullRequest> = {}): void {
    const pr = this.forge.prs.at(-1);
    if (!pr) throw new Error("no pull request");
    this.forge.setPr(pr.number, { state: "closed", merged: true, merge_commit_sha: "m".repeat(40), ...fields });
  }

  async close(): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.close();
    } catch {
      /* already closed */
    }
  }

  async destroy(): Promise<void> {
    await this.close();
    await this.database?.drop();
    this.database = null;
    rmSync(this.tmp, { recursive: true, force: true });
  }
}

/** `{ enabled: true }` lists every repository. A false flag omits the section. Other fields pass through. */
function contextSection(context: Record<string, unknown> | undefined, repos: string[]) {
  if (!context) return undefined;
  const raw = { ...context };
  const enabled = raw.enabled !== false;
  delete raw.enabled;
  if (!enabled && raw.repositories == null) return undefined;
  const repositories = (raw.repositories as string[] | undefined) ?? repos;
  delete raw.repositories;
  return { url: "https://example.test/mcp", ...raw, repositories };
}

/** One stage of a draft, as the configuration file would carry it. */
export type StageDraft = {
  candidates: { agent: string; harness: string | undefined; model: string }[];
  reviewer: { agent: string; harness: string; model: string; effort: string };
  rubric: string;
};

export function stages(n = 1): Record<keyof typeof PRODUCERS, StageDraft> {
  const stage = (phase: keyof typeof PRODUCERS): StageDraft => ({
    candidates: Array.from({ length: n }, (_, index) => ({
      agent: `patrol-workflow:${PRODUCERS[phase]}`,
      harness: HARNESS[index],
      model: `model-${HARNESS[index]}`,
    })),
    reviewer: {
      agent: `patrol-workflow:${REVIEWERS[phase]}`,
      harness: "codex",
      model: "model-codex",
      effort: "high",
    },
    rubric: `rubrics/${phase.toLowerCase()}.yaml`,
  });
  return { Spec: stage("Spec"), Plan: stage("Plan"), Build: stage("Build") };
}

export async function tempWorld(init: WorldInit = {}): Promise<World> {
  const tmp = mkdtempSync(join(tmpdir(), "patrol-world-"));
  let world: World;
  try {
    world = new World(tmp, init);
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
  try {
    await world.open();
    return world;
  } catch (error) {
    await world.destroy();
    throw error;
  }
}

export async function removeWorld(world: World): Promise<void> {
  await world.destroy();
}
