/** patrol once | run | doctor | board | add | start | stop | deploy | show | status | stats | problems | retry | resend | orphans */

import { chmodSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Config,
  ConfigError,
  configPath,
  loadConfig,
  loadVersions,
  moduleRoot,
  type Versions,
  VersionsError,
} from "@omnipatrol/config";
import { PHASES } from "@omnipatrol/kernel";
import { ask, boardLines, CARD_COMMANDS, keyOf, type RequestKind, requestArgument, UsageError } from "./cli-board.ts";
import { doctor } from "./cli-doctor.ts";
import { show } from "./cli-show.ts";
import { issues, memory, problems, proposals, scoreboard, skills } from "./cli-stats.ts";
import { ContextClient } from "./contextpatrol/client.ts";
import { openRepositories } from "./forge/open.ts";
import type { Code, Issues, Mirror } from "./forge/ports.ts";
import { readBridgeMode, writeBridgeHeartbeat } from "./heartbeat.ts";
import { enqueueImprove } from "./improve/runs.ts";
import { findOrphans } from "./maintenance.ts";
import { openObservability } from "./observe.ts";
import { OpenShellRuntime } from "./openshell/runtime.ts";
import { Reconciler } from "./reconcile/loop.ts";
import type { Publisher } from "./reconcile/ports.ts";
import { CodexGithub } from "./review/codex-github.ts";
import { OpenCodeReview } from "./review/open-code-review.ts";
import type { AgentRuntime } from "./runtime/types.ts";
import { createNativeIssue, destination, nativeIssue } from "./store/native-issues.ts";
import { LockHeld } from "./store/rows.ts";
import { openStore, type Store } from "./store/store.ts";
import type { MemoryPort } from "./tracepatrol/open.ts";
import { redact } from "./tracepatrol/redact.ts";
import type { TelemetrySource } from "./tracepatrol/types.ts";

export { PROJECT_SECRET, SECRETS } from "./forge/open.ts";

/** The store is a Postgres database; the loader reads its URL from the module's secrets file. */
function requiredDatabaseUrl(config: Config): string {
  if (!config.databaseUrl) throw new ConfigError("PATROL_OMNIPATROL_DATABASE_URL is not in the environment");
  return config.databaseUrl;
}

export type Check = { level: "PASS" | "WARN" | "FAIL"; name: string; detail: string };

export type ProbedRuntime = AgentRuntime & {
  version(): Promise<string>;
  providers(): Promise<readonly string[]>;
};

export type CliExporter = {
  check(): Promise<string | null>;
  flush(source: TelemetrySource): Promise<number>;
};

export type App = {
  config: Config;
  store: Store;
  /** Null in read mode (no GitHub App): the bridge then only keeps the mirrors synced. */
  reconciler: Reconciler | null;
  code: Code;
  issues: Issues;
  mirror: Mirror | null;
  runtime: ProbedRuntime;
  versions: Versions;
  exporter: CliExporter | null;
  memory: MemoryPort | null;
  publisher: Publisher;
  mode: "read" | "full";
  close: (() => Promise<void>) | null;
};

export const io = {
  out(text: string): void {
    process.stdout.write(`${text}\n`);
  },
  err(text: string): void {
    process.stderr.write(`${text}\n`);
  },
};

export type Args = {
  cmd: string;
  config: string;
  cardId: string;
  title: string;
  bodyFile: string;
  textFile: string;
  value: string;
  dest: string;
  release: boolean;
  probe: boolean;
  stage: string | null;
  since: string | null;
  rubric: string | null;
  json: boolean;
  issues: boolean;
  confirm: boolean;
  skills: boolean;
  memory: boolean;
  repo: string | null;
  focus: string;
  proposals: boolean;
};

export function readPrivate(path: string): string {
  try {
    const info = statSync(path);
    if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
      throw new ConfigError(`${path} must be owned by you with mode 0600`);
    }
    return readFileSync(path, "utf8");
  } catch (exc) {
    if (exc instanceof ConfigError) throw exc;
    throw new ConfigError(`${path}: ${exc instanceof Error ? exc.message : "unreadable"}`);
  }
}

export async function assemble(
  config: Config,
  store: Store,
  env: Record<string, string | undefined> = process.env,
): Promise<App> {
  const runtime = new OpenShellRuntime(
    config.openshell.image,
    config.path(config.openshell.policy),
    config.openshell.gateway,
  );
  const { code, issues, mirror, publisher, mode } = openRepositories(config, store, runtime, env, readPrivate, io.err);
  const versions = loadVersions(config.path("deployment/versions.lock.yaml"));
  const { log, exporter, memory } = openObservability(config, env, (text) => io.err(text), await store.meta());
  const context = config.contextpatrol;
  const contextToken = context ? env[context.secret_env] : undefined;
  // In read mode (no GitHub App) no reconciler is mounted: the bridge only keeps mirrors synced.
  const reconciler =
    mode === "read"
      ? null
      : new Reconciler(
          config,
          store,
          { issues, code, mirror },
          runtime,
          publisher,
          undefined,
          undefined,
          memory,
          log,
          context && contextToken && config.repositories.some((repo) => config.contextEnabled(repo))
            ? new ContextClient(context, contextToken)
            : null,
        );
  if (reconciler) {
    reconciler.exporter = exporter ?? undefined;
    if (config.openCodeReview)
      reconciler.reviewers["open-code-review"] = new OpenCodeReview({ config: config.openCodeReview, env });
    if (config.repositories.some((repo) => config.reviewProviders(repo).includes("codex-github")))
      reconciler.reviewers["codex-github"] = new CodexGithub(config);
  }
  return {
    config,
    store,
    reconciler,
    code,
    issues,
    mirror,
    runtime,
    versions,
    exporter,
    memory,
    publisher,
    mode,
    close: async () => {
      await reconciler?.reader.close();
    },
  };
}

export const hooks = { assemble };

export class RunStop {
  stopped = false;
  private waiters: (() => void)[] = [];
  set(): void {
    this.stopped = true;
    for (const wake of this.waiters.splice(0)) wake();
  }
  wait(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(), ms);
      this.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export async function runLoop(app: App, stop: RunStop, poll: number): Promise<void> {
  const stateDir = app.config.runtime.state_dir;
  const beat = () => writeBridgeHeartbeat(stateDir, new Date(), app.mode);
  const syncMirrors = async (): Promise<void> => {
    if (stop.stopped || !app.publisher.syncAll) return;
    try {
      await app.publisher.syncAll(
        app.config.repositories,
        (repo, message) => io.err(redact(`mirror sync ${repo}: ${message}`)),
        undefined,
        () => beat(),
      );
    } catch (exc) {
      io.err(redact(exc instanceof Error ? exc.message : "mirror sync failed"));
    }
  };
  if (app.mode === "read") {
    io.err(redact("read mode: no GitHub App, cards off, mirrors only"));
    beat();
    while (!stop.stopped) {
      await syncMirrors();
      beat();
      await stop.wait(poll * 1000);
    }
    return;
  }
  const reconciler = app.reconciler;
  if (!reconciler) return;
  beat();
  await syncMirrors();
  // A tick can run agent turns for minutes: beat on an interval too, so the heartbeat proves liveness during a
  // long operation instead of going stale while the bridge is working.
  const timer = setInterval(beat, Math.min(poll, 30) * 1000);
  try {
    while (!stop.stopped) {
      beat();
      reconciler.draining = existsSync(join(stateDir, "drain"));
      // An accepted result usually unlocks the next step: take it now instead of after a sleep.
      let accepted = 0;
      try {
        const report = await reconciler.tick();
        accepted = report.accepted;
        for (const error of report.errors) io.err(redact(error));
        if (app.exporter) await app.exporter.flush(app.store);
      } catch (exc) {
        io.err(redact(exc instanceof Error ? exc.message : "tick failed"));
      }
      if (accepted === 0) await stop.wait(poll * 1000);
    }
  } finally {
    clearInterval(timer);
  }
}

export async function main(argv: string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (exc) {
    io.err(exc instanceof Error ? exc.message : "usage");
    return 2;
  }
  let store: Store | null = null;
  try {
    const config = loadConfig(args.config, process.env, moduleRoot());
    // Reading one card is a read-only command: it must not create the state directory, migrate or assemble integrations.
    if (args.cmd === "show") return show(config, args.cardId, args.json);
    const stateDir = config.ensureStateDir();
    store = await openStore(requiredDatabaseUrl(config), config.instance);
    return await command(args, config, store, stateDir);
  } catch (exc) {
    if (exc instanceof ConfigError || exc instanceof VersionsError) {
      io.err(`configuration: ${redact(exc.message)}`);
      return 2;
    }
    if (exc instanceof LockHeld) {
      io.err(exc.message);
      return 3;
    }
    throw exc;
  } finally {
    store?.close();
  }
}

/** Commands that run beside a bridge that holds the lock. */
const BESIDE = new Set([
  "board",
  "create",
  "add",
  "start",
  "stop",
  "approve",
  "deploy",
  ...CARD_COMMANDS,
  "status",
  "stats",
  "problems",
]);

async function request(
  store: Store,
  kind: RequestKind,
  name: string,
  argument: string | null = null,
  mode: "read" | "full" = "full",
): Promise<number> {
  try {
    io.out(await ask(store, kind, name, argument, mode));
    return 0;
  } catch (exc) {
    if (!(exc instanceof UsageError)) throw exc;
    io.err(exc.message);
    return 2;
  }
}

async function command(args: Args, config: Config, store: Store, stateDir: string): Promise<number> {
  // Beside commands never see the bridge's secrets, so the mode comes from the heartbeat the bridge stamps —
  // never from this process's environment. Writes are refused unless that heartbeat proves full mode.
  const stampedMode = () => readBridgeMode(stateDir, config.runtime.poll_seconds);
  const refuseUnlessFull = (what: string): void => {
    const mode = stampedMode();
    if (mode === "full") return;
    throw new ConfigError(
      mode === "read"
        ? `refusing ${what} in read mode: no GitHub App (cards are off)`
        : `refusing ${what}: no bridge heartbeat proves full mode (start the bridge first)`,
    );
  };
  if (args.cmd === "improve") {
    refuseUnlessFull("improve");
    await store.migrate(config.instance);
    const repo = args.repo ?? "";
    if (!config.repositories.includes(repo)) throw new ConfigError(`unknown repository ${repo}`);
    const id = await enqueueImprove(
      { config, store },
      {
        repo,
        requestedBy: `cli:${process.env.USER ?? "operator"}`,
        source: "cli",
        sourceRef: `cli:${crypto.randomUUID()}`,
        focus: args.focus.trim() || null,
      },
    );
    io.out(id == null ? "already queued" : `improve ${id} queued`);
    return 0;
  }
  if (BESIDE.has(args.cmd)) {
    await store.migrate(config.instance);
    if (args.cmd === "create") {
      refuseUnlessFull("create");
      if (!config.repositories.includes(args.cardId)) throw new ConfigError(`unknown repository ${args.cardId}`);
      io.out(
        (
          await createNativeIssue(
            store,
            args.cardId,
            args.title.trim(),
            issueBody(args.bodyFile),
            destination(config, args.cardId),
          )
        ).card_id,
      );
      return 0;
    }
    if (args.cmd === "board") {
      for (const text of await boardLines(store)) io.out(text);
      return 0;
    }
    const mode = stampedMode() ?? "full";
    if (args.cmd === "start") return request(store, "start", args.cardId, args.value || null, mode);
    if (args.cmd === "add" || args.cmd === "stop" || args.cmd === "approve")
      return request(store, args.cmd, args.cardId, null, mode);
    if ((CARD_COMMANDS as readonly string[]).includes(args.cmd))
      return request(
        store,
        args.cmd as RequestKind,
        args.cardId,
        requestArgument(args.cmd, args.value, args.textFile),
        mode,
      );
    if (args.cmd === "deploy") {
      // A card may be named by its key; what is recorded is its issue.
      const card = await store.getCard(await keyOf(store, args.cardId));
      const name = card?.card_id ?? args.cardId;
      return request(store, args.confirm ? "deploy-confirm" : "deploy", name, null, mode);
    }
    if (args.cmd === "status") return await status(store);
    if (args.cmd === "problems") return await problems(store, args.since, args.json);
    if (args.cmd === "stats" && args.proposals) return await proposals(store, args.repo, args.json);
    if (args.cmd === "stats" && args.skills) return await skills(store, config, args);
    if (args.cmd === "stats" && args.memory) return await memory(store, args);
    if (args.cmd === "stats")
      return args.issues
        ? await issues(store, args.since, args.json)
        : await scoreboard(store, args.stage, args.since, args.rubric, args.json);
    io.err(`unknown command ${args.cmd}`);
    return 2;
  }
  const unlock = args.cmd === "doctor" ? null : await store.acquire(`${process.pid} ${args.cmd}`);
  try {
    await store.migrate(config.instance);
    const app = await hooks.assemble(config, store);
    try {
      if (args.cmd === "once") return await once(app);
      if (args.cmd === "run") return await run(app);
      if (args.cmd === "doctor") return await printDoctor(app, args.probe);
      if (args.cmd === "orphans") return await orphans(app, args.release);
      if (args.cmd === "retry") return await retry(app, args.cardId);
      if (args.cmd === "resend") return await resend(app, args.cardId);
      io.err(`unknown command ${args.cmd}`);
      return 2;
    } finally {
      await app.close?.();
    }
  } finally {
    await unlock?.();
  }
}

function issueBody(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new ConfigError(`cannot read issue body from ${path}`);
  }
}

async function once(app: App): Promise<number> {
  if (!app.reconciler) {
    io.err("read mode: no reconciler is mounted (no GitHub App, cards off)");
    return 1;
  }
  const report = await app.reconciler.tick();
  // A review outlives the tick. Leave only after it has finished, or the next run starts it again.
  for (const reviewer of Object.values(app.reconciler.reviewers)) await reviewer.settled?.();
  if (app.exporter) await app.exporter.flush(app.store);
  io.out(`dispatched ${report.dispatched}, accepted ${report.accepted}, errors ${report.errors.length}`);
  for (const error of report.errors) io.out(`  ${error}`);
  return report.errors.length > 0 ? 1 : 0;
}

async function run(app: App): Promise<number> {
  const stop = new RunStop();
  const halt = () => stop.set();
  process.on("SIGTERM", halt);
  process.on("SIGINT", halt);
  await runLoop(app, stop, app.config.runtime.poll_seconds);
  return 0;
}

async function printDoctor(app: App, probe: boolean): Promise<number> {
  const checks = await doctor(app, probe);
  for (const check of checks)
    io.out(`${check.level.padEnd(4)}  ${check.name}${check.detail ? `: ${check.detail}` : ""}`);
  return checks.some((check) => check.level === "FAIL") ? 1 : 0;
}

async function orphans(app: App, release: boolean): Promise<number> {
  for (const name of await findOrphans(app.runtime, app.store)) {
    io.out(name);
    if (release) {
      await app.runtime.delete(name);
      io.out("  deleted");
    }
  }
  return 0;
}

async function resend(app: App, cardId: string): Promise<number> {
  if (!app.exporter) {
    io.out("telemetry is disabled in omnipatrol.yaml");
    return 1;
  }
  const queued = await app.store.resetExport(await keyOf(app.store, cardId));
  let total = 0;
  let sent = await app.exporter.flush(app.store);
  while (sent > 0) {
    total += sent;
    sent = await app.exporter.flush(app.store);
  }
  io.out(`${cardId}: ${queued} executions queued, ${total} items sent`);
  return queued > 0 ? 0 : 1;
}

async function retry(app: App, name: string): Promise<number> {
  const cardId = await keyOf(app.store, name);
  const item = await app.store.getCard(cardId);
  const phase = item?.accepted_stage ?? "";
  if (
    !item ||
    (item.state !== "blocked" && item.state !== "cancelled") ||
    !(PHASES as readonly string[]).includes(phase)
  ) {
    io.out(`${cardId}: nothing to retry (${item?.state ?? "unknown"})`);
    return 1;
  }
  if (!app.reconciler) {
    io.err("read mode: no reconciler is mounted (no GitHub App, cards off)");
    return 1;
  }
  const outcome = await app.reconciler.retry(cardId);
  io.out(`${cardId}: ${outcome}`);
  return outcome === "retried" ? 0 : 1;
}

async function status(store: Store): Promise<number> {
  for (const item of await store.cards()) {
    const issue =
      item.issue_source === "native" ? (await nativeIssue(store, item.card_id))?.remote_number : item.issue_number;
    const target = issue == null ? item.repo : `${item.repo}#${issue}`;
    const where = `${item.cursor.stage} a${item.cursor.attempt} g${item.generation}`;
    io.out(`${item.card_id}  ${target}  ${item.accepted_stage}  ${item.state}  ${where}  ${item.reason}`.trimEnd());
    for (const execution of await store.activeFor(item.card_id)) {
      io.out(
        `    ${execution.stage} ${execution.slot} r${execution.infra_retry} ${execution.state} ${execution.harness}/${execution.model} sandbox=${execution.sandbox} events=${execution.events_offset}B`,
      );
    }
  }
  return 0;
}

function parseArgs(argv: string[]): Args {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help")
    throw new Error(
      "usage: patrol once|run|doctor|board|create|add|start|stop|approve|revise|allow-path|restart|review|fix|improve|deploy|show|status|stats|problems|retry|resend|orphans",
    );
  const args: Args = {
    cmd,
    config: configPath(),
    cardId: "",
    title: "",
    bodyFile: "",
    textFile: "",
    value: "",
    dest: "",
    release: false,
    probe: false,
    stage: null,
    since: null,
    rubric: null,
    json: false,
    issues: false,
    confirm: false,
    skills: false,
    memory: false,
    repo: null,
    focus: "",
    proposals: false,
  };
  const positionals: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index] ?? "";
    const next = () => {
      index += 1;
      const value = rest[index];
      if (!value) throw new Error(`missing value for ${token}`);
      return value;
    };
    if (token === "--config") args.config = next();
    else if (token === "--title") args.title = next();
    else if (token === "--body-file") args.bodyFile = next();
    else if (token === "--text-file") args.textFile = next();
    else if (token === "--release") args.release = true;
    else if (token === "--probe") args.probe = true;
    else if (token === "--json") args.json = true;
    else if (token === "--issues") args.issues = true;
    else if (token === "--confirm") args.confirm = true;
    else if (token === "--skills") args.skills = true;
    else if (token === "--memory") args.memory = true;
    else if (token === "--repo") args.repo = next();
    else if (token === "--focus") args.focus = next();
    else if (token === "--proposals") args.proposals = true;
    else if (token === "--stage") args.stage = next();
    else if (token === "--since") args.since = next();
    else if (token === "--rubric") args.rubric = next();
    else if (token.startsWith("-")) throw new Error(`unknown option ${token}`);
    else positionals.push(token);
  }
  if (["retry", "resend", "add", "start", "stop", "approve", "deploy", "show", ...CARD_COMMANDS].includes(cmd)) {
    args.cardId = positionals[0] ?? "";
    args.value = positionals[1] ?? "";
  }
  if (cmd === "create") {
    args.cardId = positionals[0] ?? "";
    if (positionals.length !== 1 || !args.title.trim() || !args.bodyFile)
      throw new Error("usage: patrol create <repo> --title <title> --body-file <path>");
  }
  if (cmd === "show" && args.cardId === "") throw new Error("usage: patrol show <P-n> [--json]");
  if (cmd === "improve") {
    args.repo = positionals[0] ?? "";
    if (!args.repo) throw new Error("usage: patrol improve <repo> [--focus <text>]");
  }
  return args;
}
