/**
 * The lifecycle commands the deploy runs in the installed module, from `patrol.module.json`:
 *
 *   bun scripts/lifecycle.ts install | upgrade | rollback | verify | drain on | drain off
 *
 * Each one runs at the release root, without arguments of its own beyond the drain mode, and answers with the exit code.
 * Nothing here installs a service: the deploy does that from the manifest, and this is the work only the module can do.
 */

import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configPath, loadConfig, loadDatabaseUrl, moduleRoot } from "@omnipatrol/config";
import { migrateStore, Store } from "@omnipatrol/host";
import { type ModuleManifest, readManifest } from "../contract/module/manifest.ts";
import { bridgeHeartbeatMtime, bridgeHeartbeatPath } from "../packages/host/src/heartbeat.ts";

/** The schema of this release, applied; the number of migrations that were missing. */
export async function applySchema(url: string, instance: string): Promise<number> {
  return migrateStore(url, instance);
}

/** The schema version the database holds; zero when it was never migrated. */
export async function schemaVersion(url: string): Promise<number> {
  let store: Store;
  try {
    store = await Store.openReadonly(url);
  } catch {
    // A database that was never migrated has no version, and saying so is the answer this asks for.
    return 0;
  }
  try {
    const row = await store.q.get<{ version: number | null }>("SELECT MAX(version) AS version FROM schema_migrations");
    return Number(row?.version ?? 0);
  } finally {
    await store.close();
  }
}

export type HealthDeps = {
  port: number;
  route: string;
  fetchImpl?: typeof fetch;
  /** How many times the route is asked before the answer is a failure. A service that just started needs a moment. */
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

/** The ready route the manifest declares, on the address the deploy gave this module. */
export async function verifyHealth(deps: HealthDeps): Promise<void> {
  const url = `http://127.0.0.1:${deps.port}${deps.route}`;
  const attempts = deps.attempts ?? 30;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const ask = deps.fetchImpl ?? fetch;
  let answered: string | null = null;
  let unreachable = "";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await ask(url);
      const body = (await response.text()).slice(0, 300);
      if (response.ok) {
        deps.log?.(`${url} answers ${response.status}`);
        return;
      }
      answered = `${response.status} ${body}`.trim();
    } catch (error) {
      unreachable = error instanceof Error ? error.message : String(error);
    }
    deps.log?.(`${url} not ready yet (${answered ?? unreachable})`);
    if (attempt < attempts) await sleep(2_000);
  }
  if (answered !== null) throw new Error(`${url} is not ready: ${answered}`);
  throw new Error(`${url} did not answer: ${unreachable}`);
}

export type BridgeHeartbeatDeps = {
  stateDir: string;
  pollSeconds: number;
  /** The verify start in epoch ms, captured by the caller before it spawns or waits on anything. */
  startedAt?: number;
  /** Clock in epoch ms; injected in tests so the window needs no real waiting. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Interval between heartbeat checks, inside the window. */
  pollMs?: number;
  log?: (line: string) => void;
};

/**
 * The bridge heartbeat proves activity, not existence: a file left by an earlier instance does not count.
 * Waits until a heartbeat newer than the verify start appears, up to `max(60s, 2 × poll_seconds)` — a healthy
 * bridge that was already up only rewrites it after sleeping one poll interval.
 */
export async function verifyBridgeHeartbeat(deps: BridgeHeartbeatDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const step = deps.pollMs ?? 1_000;
  const started = deps.startedAt ?? now();
  const windowMs = Math.max(60_000, 2 * deps.pollSeconds * 1000);
  const path = bridgeHeartbeatPath(deps.stateDir);
  for (;;) {
    const mtime = bridgeHeartbeatMtime(deps.stateDir);
    if (mtime !== null && mtime > started) {
      deps.log?.(`bridge heartbeat ${path} is newer than the verify start`);
      return;
    }
    const remaining = started + windowMs - now();
    if (remaining <= 0)
      throw new Error(
        `bridge heartbeat at ${path} did not become newer than the verify start within ${Math.round(windowMs / 1000)}s (bridge stopped or restarting; see the bridge log)`,
      );
    await sleep(Math.min(step, remaining));
  }
}

/**
 * The port a lifecycle command asks: the one the deploy gave this module, then the manifest's own. The deploy hands it to
 * every command it runs (`PATROL_LISTEN_PORT`, and the module-prefixed address the API itself binds), and the manifest's
 * `listen.port` is only the default of an installation that chose no port of its own — which is why asking the manifest
 * first pointed a verify at 3204 while the API listened somewhere else.
 */
export function listenPort(
  manifest: Pick<ModuleManifest, "id" | "listen">,
  env: Record<string, string | undefined>,
): number {
  const prefix = `PATROL_${manifest.id.toUpperCase().replaceAll("-", "_")}`;
  for (const raw of [env[`${prefix}_PORT`], env.PATROL_LISTEN_PORT]) {
    if (raw === undefined || !/^\d+$/.test(raw)) continue;
    const port = Number(raw);
    if (port >= 1 && port <= 65535) return port;
  }
  return manifest.listen.port;
}

export const DRAIN_FLAG = "drain";
export const DRAIN_POLL_MS = 10_000;
/** Under the ten minutes the deploy allows a drain, so the module answers before the deploy stops waiting. */
export const DRAIN_WAIT_MS = 9 * 60 * 1000;

export const drainFlag = (stateDir: string): string => join(stateDir, DRAIN_FLAG);

export type DrainDeps = {
  stateDir: string;
  /** The executions in flight, as the store counts them. */
  active(): Promise<number>;
  pollMs?: number;
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

/**
 * `on` stops the bridge from dispatching and answers only when nothing is running any more: a turn that is already
 * moving keeps its sandbox and is allowed to finish.
 */
export async function drainOn(deps: DrainDeps): Promise<void> {
  mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
  const flag = drainFlag(deps.stateDir);
  writeFileSync(flag, "", { mode: 0o600 });
  chmodSync(flag, 0o600);
  const poll = deps.pollMs ?? DRAIN_POLL_MS;
  const wait = deps.waitMs ?? DRAIN_WAIT_MS;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const log = deps.log ?? (() => {});
  for (let spent = 0; ; spent += poll) {
    const active = await deps.active();
    log(`draining; ${active} execution(s) still active`);
    if (active === 0) return;
    if (spent + poll > wait) throw new Error(`draining gave up with ${active} execution(s) still active`);
    await sleep(poll);
  }
}

/** `off` resumes the bridge, and does nothing when there was no drain: the deploy calls it even after a failure. */
export function drainOff(stateDir: string): void {
  const flag = drainFlag(stateDir);
  if (existsSync(flag)) unlinkSync(flag);
}

type Action = "install" | "upgrade" | "rollback" | "verify" | "drain";

/** The manifest of the release this runs in: the deploy runs each command at the installed module root. */
function releaseManifest() {
  return readManifest(process.cwd());
}

async function main(argv: string[]): Promise<number> {
  const [name = "", mode = ""] = argv;
  const action = name as Action;
  if (!["install", "upgrade", "rollback", "verify", "drain"].includes(action))
    throw new Error("usage: lifecycle.ts install|upgrade|rollback|verify|drain on|drain off");
  const config = loadConfig(configPath(), process.env, moduleRoot());
  const url = () => config.databaseUrl ?? loadDatabaseUrl();
  const stateDir = config.runtime.state_dir;
  if (action === "install" || action === "upgrade") {
    const applied = await applySchema(url(), config.instance);
    console.log(`${action}: schema ${await schemaVersion(url())} (${applied} migration(s) applied)`);
    return 0;
  }
  if (action === "rollback") {
    // A migration is never undone by going back to an older release: say what the database holds, and let the deploy
    // repoint the release.
    const version = await schemaVersion(url());
    if (version === 0) throw new Error("the database was never migrated");
    console.log(`rollback: the database keeps schema ${version}`);
    return 0;
  }
  if (action === "verify") {
    const manifest = releaseManifest();
    const port = listenPort(manifest, process.env);
    // Captured before the health wait: a heartbeat the bridge stamps while verify waits for the ready route counts.
    const startedAt = Date.now();
    await verifyHealth({ port, route: manifest.health.ready });
    await verifyBridgeHeartbeat({
      stateDir,
      pollSeconds: config.runtime.poll_seconds,
      startedAt,
      log: (line) => console.log(`verify: ${line}`),
    });
    console.log(`verify: ${manifest.health.ready} answers on ${port}`);
    return 0;
  }
  const store = await Store.openReadonly(url());
  try {
    if (mode === "on") await drainOn({ stateDir, active: async () => (await store.active()).length });
    else if (mode === "off") drainOff(stateDir);
    else throw new Error("drain takes on or off");
  } finally {
    await store.close();
  }
  console.log(`drain ${mode}`);
  return 0;
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2)).catch((error: Error) => {
    console.error(error.message);
    return 1;
  });
  process.exit(code);
}
