/** CLI verbs on the fake world. `hooks.assemble` keeps the tick off the network. */

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Config, ConfigError, loadVersions } from "@omnipatrol/config";
import {
  type App,
  type Check,
  doctor,
  EventReader,
  ForgeDenied,
  ForgeError,
  findOrphans,
  hooks,
  io,
  keyOf,
  main,
  newCard,
  type Publisher,
  Reconciler,
  RunStop,
  readPrivate,
  redact,
  runLoop,
  SECRETS,
  type Store,
} from "@omnipatrol/host";
import { ask } from "../../host/src/cli-board.ts";
import { mirrorPath } from "../../host/src/contextpatrol/contract/protocol.ts";
import { openStoreAt, withTestStore } from "./db.ts";
import { FakeMemory } from "./fakes/memory.ts";
import { FAKE_HARNESSES, step } from "./fakes/runtime.ts";
import { C, K, removeWorld, tempWorld, type World, type WorldInit } from "./world.ts";

const ROOT = join(import.meta.dir, "../../..");
const VERSIONS = loadVersions(join(ROOT, "deployment/versions.lock.yaml"));
const realAssemble = hooks.assemble;

async function openWorld(init: WorldInit = {}): Promise<World> {
  const world = await tempWorld(init);
  world.config.openshell.image = VERSIONS.image;
  // A world is a running bridge: its heartbeat is fresh unless a test ages it on purpose.
  writeFileSync(join(world.config.runtime.state_dir, "bridge.alive"), `full ${new Date().toISOString()}\n`, {
    mode: 0o600,
  });
  return world;
}

async function done(world: World): Promise<void> {
  await removeWorld(world);
}

function wire(world: World, config: Config, store: Store): App {
  const reader = new EventReader(
    store,
    world.rt,
    (name) => {
      const harness = FAKE_HARNESSES[name];
      if (!harness) throw new Error(`unknown harness ${name}`);
      return harness;
    },
    false,
  );
  world.store = store;
  world.rec = new Reconciler(
    config,
    store,
    { issues: world.forge, code: world.forge, mirror: world.forge },
    world.rt,
    world.pub,
    reader,
    FAKE_HARNESSES,
    world.memory,
  );
  return {
    config,
    store,
    reconciler: world.rec,
    code: world.forge,
    issues: world.forge,
    mirror: world.forge,
    runtime: world.rt,
    versions: VERSIONS,
    exporter: null,
    memory: null,
    publisher: world.pub,
    mode: "full",
    close: async () => {
      await reader.close();
    },
  };
}

async function install(world: World): Promise<void> {
  await world.store.close();
  hooks.assemble = async (config, store) => wire(world, config, store);
}

function app(world: World, memory: App["memory"] = null): App {
  return {
    config: world.config,
    store: world.store,
    reconciler: world.rec,
    code: world.forge,
    issues: world.forge,
    mirror: world.forge,
    runtime: world.rt,
    versions: VERSIONS,
    exporter: null,
    memory,
    publisher: world.pub,
    mode: "full",
    close: null,
  };
}

function capture(): { out: () => string; err: () => string; restore: () => void } {
  let out = "";
  let err = "";
  const prevOut = io.out;
  const prevErr = io.err;
  io.out = (text) => {
    out += `${text}\n`;
  };
  io.err = (text) => {
    err += `${text}\n`;
  };
  return {
    out: () => out,
    err: () => err,
    restore: () => {
      io.out = prevOut;
      io.err = prevErr;
    },
  };
}

function names(checks: Check[], level: Check["level"]): Set<string> {
  return new Set(checks.filter((check) => check.level === level).map((check) => check.name));
}

async function run(world: World, ...args: string[]): Promise<number> {
  const prev = process.env.PATROL_OMNIPATROL_DATABASE_URL;
  process.env.PATROL_OMNIPATROL_DATABASE_URL = world.url;
  // The operator shell has the App secrets loaded, as the deploy wrapper provides them: beside commands are full mode.
  const appEnv = [
    "PATROL_OMNIPATROL_APP_ID",
    "PATROL_OMNIPATROL_APP_KEY_FILE",
    "PATROL_OMNIPATROL_APP_LOGIN",
    "PATROL_OMNIPATROL_APP_INSTALLATION",
    "PATROL_OMNIPATROL_PROJECT_TOKEN",
  ];
  const prevApp = appEnv.map((name) => process.env[name]);
  for (const name of appEnv) if (!process.env[name]) process.env[name] = "x";
  try {
    return await main([...args, "--config", join(world.tmp, "omnipatrol.yaml")]);
  } finally {
    if (prev === undefined) delete process.env.PATROL_OMNIPATROL_DATABASE_URL;
    else process.env.PATROL_OMNIPATROL_DATABASE_URL = prev;
    appEnv.forEach((name, index) => {
      if (prevApp[index] === undefined) delete process.env[name];
      else process.env[name] = prevApp[index];
    });
  }
}

test("once waits until a running review has finished", async () => {
  const world = await openWorld();
  await install(world);
  const wired = hooks.assemble;
  let started = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lane = {
    name: "open-code-review" as const,
    problem: () => null,
    request: async () => "ref",
    collect: async () => null,
    async settled() {
      started += 1;
      await gate;
    },
  };
  hooks.assemble = async (config, store) => {
    const app = await wired(config, store);
    world.rec.reviewers["open-code-review"] = lane;
    return app;
  };
  const cap = capture();
  try {
    world.clock.t = Math.floor(Date.now() / 1000);
    let returned = false;
    const pending = run(world, "once").then((code) => {
      returned = true;
      return code;
    });
    for (let i = 0; i < 50 && started === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toBe(1);
    expect(returned).toBe(false);
    release();
    expect(await pending).toBe(0);
    expect(await run(world, "once")).toBe(0);
  } finally {
    release();
    cap.restore();
    hooks.assemble = realAssemble;
    await done(world);
  }
});

test("once dispatches spec", async () => {
  const world = await openWorld();
  await install(world);
  const cap = capture();
  try {
    world.forge.add(1, { status: "Spec" });
    expect(await run(world, "once")).toBe(0);
    expect(world.rt.stages()).toEqual(["spec"]);
  } finally {
    cap.restore();
    hooks.assemble = realAssemble;
    await done(world);
  }
});

test("bad config exits 2", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "patrol-cli-"));
  const cap = capture();
  try {
    writeFileSync(join(tmp, "omnipatrol.yaml"), "version: 2\n");
    expect(await main(["once", "--config", join(tmp, "omnipatrol.yaml")])).toBe(2);
    expect(cap.err()).toContain("configuration");
  } finally {
    cap.restore();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a second lock exits 3", async () => {
  const world = await openWorld();
  await install(world);
  const other = openStoreAt(world.url);
  const unlock = await other.acquire("x");
  const cap = capture();
  try {
    expect(await run(world, "once")).toBe(3);
  } finally {
    cap.restore();
    await unlock();
    await other.close();
    hooks.assemble = realAssemble;
    await done(world);
  }
});

test("once reports tick errors", async () => {
  const world = await openWorld();
  await install(world);
  const cap = capture();
  try {
    world.forge.failNext("list_items", new ForgeDenied("no access"));
    expect(await run(world, "once")).toBe(1);
    expect(cap.out()).toContain("no access");
  } finally {
    cap.restore();
    hooks.assemble = realAssemble;
    await done(world);
  }
});

test("status lists the item and the active slot", async () => {
  const world = await openWorld();
  await install(world);
  const cap = capture();
  try {
    world.rt.setScript("spec", [{ polls: 5 }]);
    world.forge.add(1, { status: "Spec" });
    expect(await run(world, "once")).toBe(0);
    cap.restore();
    const again = capture();
    try {
      expect(await run(world, "status")).toBe(0);
      const out = again.out();
      expect(out).toContain(`${C}  ${K}  `);
      expect(out).toContain("running");
      expect(out).toContain("spec A r0");
      expect(out).toContain("claude/model-claude");
    } finally {
      again.restore();
    }
  } finally {
    cap.restore();
    hooks.assemble = realAssemble;
    await done(world);
  }
});

test("stats after a full run", async () => {
  const world = await openWorld();
  await install(world);
  const cap = capture();
  try {
    world.forge.add(1, { status: "Spec" });
    for (let i = 0; i < 30; i += 1) expect(await run(world, "once")).toBe(0);
    cap.restore();
    const again = capture();
    try {
      expect(await run(world, "stats", "--json")).toBe(0);
      const rows = JSON.parse(again.out()) as { phase: string; win_rate: number }[];
      expect(new Set(rows.map((row) => row.phase))).toEqual(new Set(["Spec", "Plan", "Build"]));
      expect(rows.every((row) => row.win_rate === 1)).toBe(true);
    } finally {
      again.restore();
    }
  } finally {
    cap.restore();
    hooks.assemble = realAssemble;
    await done(world);
  }
}, 60_000);

test("stats --skills counts usage per persona and among winners", async () => {
  const world = await openWorld({
    script: {
      spec: [step({ skills: ["patrol-workflow:specification"] })],
      build: [step({ skills: ["implementation", "invented"] })],
    },
  });
  await install(world);
  const cap = capture();
  try {
    world.forge.add(1, { status: "Spec" });
    for (let i = 0; i < 30; i += 1) expect(await run(world, "once")).toBe(0);
    cap.restore();
    const again = capture();
    try {
      expect(await run(world, "stats", "--skills", "--json")).toBe(0);
      const rows = JSON.parse(again.out()) as Record<string, string | number>[];
      const find = (persona: string, skill: string) =>
        rows.find((row) => row.persona === persona && row.skill === skill);
      expect(find("patrol-workflow:analyst", "patrol-workflow:specification")).toMatchObject({
        used: 1,
        executions: 1,
        winners_used: 1,
        winners: 1,
      });
      expect(find("patrol-workflow:developer", "patrol-workflow:implementation")).toMatchObject({
        used: 1,
        winners_used: 1,
      });
      expect(find("patrol-workflow:architect", "patrol-workflow:planning")).toMatchObject({
        used: 0,
        executions: 1,
        winners_used: 0,
        winners: 1,
      });
      expect(rows.some((row) => row.skill === "invented")).toBe(false);
    } finally {
      again.restore();
    }
  } finally {
    cap.restore();
    hooks.assemble = realAssemble;
    await done(world);
  }
}, 60_000);

test("doctor passes when the world matches the lock", async () => {
  const world = await openWorld();
  try {
    const checks = await doctor(app(world), false, 100);
    expect(checks.filter((check) => check.level === "FAIL")).toEqual([]);
    expect(names(checks, "PASS").has("Spec candidates")).toBe(true);
    expect(checks.some((check) => check.name === "open code review")).toBe(false);
  } finally {
    await removeWorld(world);
  }
});

test("doctor reports nothing about integrations that are off", async () => {
  const world = await openWorld();
  try {
    const checks = await doctor(app(world), false, 100);
    const integrations = ["telemetry", "memory", "contextpatrol", "open code review"];
    expect(
      checks.filter((check) => integrations.includes(check.name) || check.name.startsWith("codex-github")),
    ).toEqual([]);
  } finally {
    await removeWorld(world);
  }
});

test("doctor fails open code review only after it is turned on", async () => {
  const world = await openWorld();
  try {
    world.config.openCodeReview = {
      command: "patrol-ocr-missing",
      url_env: "PATROL_OCR_TEST_URL",
      token_env: "PATROL_OCR_TEST_TOKEN",
      model_env: "PATROL_OCR_TEST_MODEL",
      use_anthropic: false,
      language: "Portuguese",
    };
    const checks = await doctor(app(world), false, 100);
    const failed = checks.find((check) => check.name === "open code review");
    expect(failed?.level).toBe("FAIL");
    expect(failed?.detail ?? "").toContain("PATROL_OCR_TEST_URL");
    expect(failed?.detail ?? "").not.toContain("sk-");
  } finally {
    await removeWorld(world);
  }
});

test("doctor fails a missing provider", async () => {
  const world = await openWorld();
  try {
    world.rt.providers = async () => ["patrol-github"];
    const checks = await doctor(app(world), false, 100);
    expect(names(checks, "FAIL").has("openshell providers")).toBe(true);
  } finally {
    await removeWorld(world);
  }
});

test("doctor requires a verified writer for each repository", async () => {
  const world = await openWorld();
  try {
    for (const repo of world.config.repositories) {
      const backend = world.config.backend(repo);
      if (backend.kind === "github") backend.operators.push("bob");
    }
    world.forge.permission = async (repo, login) => {
      if (repo === "o/r" && login === "alice") return "write";
      if (repo === "o/s" && login === "alice") throw new ForgeError("permission lookup unavailable");
      return "none";
    };
    const checks = await doctor(app(world), false, 100);
    expect(names(checks, "PASS").has("operator alice on o/r")).toBe(true);
    expect(names(checks, "WARN").has("operator bob on o/r")).toBe(true);
    expect(names(checks, "FAIL")).toEqual(new Set(["operators on o/s"]));
  } finally {
    await removeWorld(world);
  }
});

test("doctor reports a project scope failure", async () => {
  const world = await openWorld();
  try {
    world.forge.listItems = async () => {
      throw new ForgeError("Resource not accessible");
    };
    const checks = await doctor(app(world), false, 100);
    expect(names(checks, "FAIL").has("github project")).toBe(true);
    expect(checks.find((check) => check.name === "github project")?.detail ?? "").toContain("project");
  } finally {
    await removeWorld(world);
  }
});

test("doctor warns when disk is low", async () => {
  const world = await openWorld();
  try {
    expect(names(await doctor(app(world), false, 5), "WARN").has("disk space")).toBe(true);
  } finally {
    await removeWorld(world);
  }
});

test("doctor probe creates and deletes a sandbox", async () => {
  const world = await openWorld();
  try {
    const checks = await doctor(app(world), true, 100);
    expect(names(checks, "PASS").has("sandbox probe")).toBe(true);
    expect(world.rt.created.every((sandbox) => sandbox.deleted)).toBe(true);
  } finally {
    await removeWorld(world);
  }
});

test("doctor asks for, and probes with, the sandbox provider of each account", async () => {
  const world = await openWorld({ apps: { o: { suffix: "OTHER" } } });
  try {
    const checks = await doctor(app(world), true, 100);
    expect(checks.find((check) => check.name === "openshell providers")?.detail).toContain("patrol-github-other");
    expect(world.rt.created.map((sandbox) => sandbox.providers)).toEqual([["patrol-github-other"]]);
    expect(names(checks, "PASS").has("sandbox probe patrol-github-other")).toBe(true);
  } finally {
    await removeWorld(world);
  }
});

test("run survives a tick exception", async () => {
  const world = await openWorld();
  const cap = capture();
  try {
    let n = 0;
    const stop = new RunStop();
    world.rec.tick = async () => {
      n += 1;
      if (n === 1) throw new Error("boom");
      if (n === 3) stop.set();
      return { dispatched: 0, accepted: 0, errors: [] };
    };
    await runLoop(app(world), stop, 0);
    expect(n).toBe(3);
  } finally {
    cap.restore();
    await removeWorld(world);
  }
});

test("run loop starts the next tick at once after a tick that accepted a result", async () => {
  const world = await openWorld();
  try {
    const reports = [
      { dispatched: 0, accepted: 1, errors: [] },
      { dispatched: 2, accepted: 0, errors: [] },
      { dispatched: 0, accepted: 0, errors: [] },
    ];
    let ticks = 0;
    const waitedAfter: number[] = [];
    const stop = new RunStop();
    world.rec.tick = async () => {
      const report = reports[ticks] ?? { dispatched: 0, accepted: 0, errors: [] };
      ticks += 1;
      if (ticks === 3) stop.set();
      return report;
    };
    stop.wait = async () => {
      waitedAfter.push(ticks);
    };
    await runLoop(app(world), stop, 30);
    expect(waitedAfter).toEqual([2, 3]);
  } finally {
    await removeWorld(world);
  }
});

test("run loop honours an existing drain file", async () => {
  const world = await openWorld();
  try {
    writeFileSync(join(world.config.runtime.state_dir, "drain"), "");
    const seen: boolean[] = [];
    const stop = new RunStop();
    world.rec.tick = async () => {
      seen.push(world.rec.draining);
      stop.set();
      return { dispatched: 0, accepted: 0, errors: [] };
    };
    await runLoop(app(world), stop, 0);
    expect(seen).toEqual([true]);
  } finally {
    await removeWorld(world);
  }
});

test("runLoop syncs configured repository mirrors once at startup before the first tick and redacts errors", async () => {
  const world = await openWorld();
  const cap = capture();
  try {
    const events: string[] = [];
    const stop = new RunStop();
    (world.pub as Publisher).syncAll = async (repos, onError) => {
      events.push(`sync:${repos.join(",")}`);
      onError?.("o/r", `failed with ghp_${"a".repeat(36)}`);
    };
    world.rec.tick = async () => {
      events.push("tick");
      stop.set();
      return { dispatched: 0, accepted: 0, errors: [] };
    };
    await runLoop(app(world), stop, 0);
    expect(events).toEqual([`sync:${world.config.repositories.join(",")}`, "tick"]);
    expect(cap.err()).toContain("mirror sync o/r:");
    expect(cap.err()).not.toContain("ghp_");
  } finally {
    cap.restore();
    await removeWorld(world);
  }
});

test("runLoop in read mode syncs mirrors at startup and after a poll, writes heartbeat, and never ticks", async () => {
  const world = await openWorld();
  const cap = capture();
  try {
    let syncs = 0;
    const stop = new RunStop();
    (world.pub as Publisher).syncAll = async (_repos, _onError, _signal, onSynced) => {
      syncs += 1;
      onSynced?.("o/r");
      if (syncs >= 2) stop.set();
    };
    world.rec.tick = async () => {
      throw new Error("tick must not run in read mode");
    };
    const a = app(world);
    a.mode = "read";
    a.reconciler = null;
    a.publisher = world.pub;
    await runLoop(a, stop, 0);
    expect(syncs).toBe(2);
    expect(cap.err()).toContain("read mode: no GitHub App, cards off, mirrors only");
    const alive = join(world.config.runtime.state_dir, "bridge.alive");
    expect(statSync(alive).mode & 0o777).toBe(0o600);
    // The mode word is stamped for beside commands and the API, which never see the bridge's secrets.
    expect(readFileSync(alive, "utf8").startsWith("read ")).toBe(true);
  } finally {
    cap.restore();
    await removeWorld(world);
  }
});

test("ask in read mode refuses cards and records no request", async () => {
  const world = await openWorld();
  try {
    const before = (await world.store.recentRequests(10)).length;
    await expect(ask(world.store, "start", "o/r#1", null, "read")).rejects.toThrow("cards need a GitHub App");
    expect((await world.store.recentRequests(10)).length).toBe(before);
  } finally {
    await removeWorld(world);
  }
});

test("beside writes refuse unless the bridge heartbeat proves full mode, whatever the env says", async () => {
  const world = await openWorld();
  const cap = capture();
  try {
    const alive = join(world.config.runtime.state_dir, "bridge.alive");
    // `run` loads the App secrets into this process's env: that must not matter beside the bridge.
    writeFileSync(alive, `read ${new Date().toISOString()}\n`, { mode: 0o600 });
    expect(await run(world, "improve", "o/r")).toBe(2);
    expect(cap.err()).toContain("refusing improve in read mode");
    rmSync(alive);
    expect(await run(world, "improve", "o/r")).toBe(2);
    expect(cap.err()).toContain("no bridge heartbeat proves full mode");
  } finally {
    cap.restore();
    await removeWorld(world);
  }
});

test("doctor in read mode proves mirrors from disk without any App secret", async () => {
  const world = await openWorld({ mirror: false });
  try {
    const stateDir = world.config.runtime.state_dir;
    for (const repo of world.config.repositories) {
      const work = mkdtempSync(join(tmpdir(), "patrol-doctor-mirror-"));
      const env = {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      };
      spawnSync("git", ["init", "-q", "-b", "main", work], { env });
      writeFileSync(join(work, "a.txt"), "a\n");
      spawnSync("git", ["-C", work, "add", "."], { env });
      spawnSync("git", ["-C", work, "commit", "-qm", "one"], { env });
      const mirror = mirrorPath(join(stateDir, "mirrors"), repo);
      spawnSync("git", ["clone", "-q", "--bare", work, mirror], { env });
      rmSync(work, { recursive: true, force: true });
    }
    writeFileSync(join(stateDir, "bridge.alive"), `${new Date().toISOString()}\n`, { mode: 0o600 });
    const a = app(world);
    a.mode = "read";
    a.reconciler = null;
    a.publisher = world.pub;
    const checks = await doctor(a, false, 100);
    for (const repo of world.config.repositories)
      expect(checks.find((c) => c.name === `repository ${repo}`)?.level).toBe("PASS");
    expect(checks.filter((c) => c.level === "FAIL")).toEqual([]);
  } finally {
    await removeWorld(world);
  }
});

test("doctor in read mode mounts the context client from config and env: PASS with the service, FAIL without it", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          tools: [
            { name: "get_codebase", inputSchema: { properties: { profile: {} } } },
            { name: "get_documentation" },
          ],
        },
      }),
  });
  const secretName = "PATROL_TEST_CONTEXT_SECRET";
  const prevSecret = process.env[secretName];
  process.env[secretName] = "x";
  const world = await openWorld({ context: { url: `http://127.0.0.1:${server.port}/mcp`, secret_env: secretName } });
  try {
    const a = app(world);
    a.mode = "read";
    a.reconciler = null;
    a.publisher = world.pub;
    const up = await doctor(a, false, 100);
    expect(up.find((c) => c.name === "contextpatrol")?.level).toBe("PASS");
    server.stop(true);
    const down = await doctor(a, false, 100);
    expect(down.find((c) => c.name === "contextpatrol")?.level).toBe("FAIL");
  } finally {
    server.stop(true);
    if (prevSecret === undefined) delete process.env[secretName];
    else process.env[secretName] = prevSecret;
    await removeWorld(world);
  }
});

test("doctor fails when the bridge heartbeat is older than 3x poll_seconds", async () => {
  const world = await openWorld();
  try {
    const alive = join(world.config.runtime.state_dir, "bridge.alive");
    const now = Date.now();
    writeFileSync(alive, `${new Date(now - 3_600_000).toISOString()}\n`);
    const old = new Date(now - 3_600_000);
    utimesSync(alive, old, old);
    const checks = await doctor(app(world), false, 100, { now: () => now });
    expect(checks.find((c) => c.name === "bridge heartbeat")?.level).toBe("FAIL");
  } finally {
    await removeWorld(world);
  }
});

test("redact strips tokens", async () => {
  const text = redact(`tok ghp_${"a".repeat(36)}\nBearer abcdefghijklmnop`);
  expect(text).not.toContain("ghp_");
  expect(text).not.toContain("abcdefghijklmnop");
});

test("missing secrets are a configuration error", async () => {
  const world = await openWorld();
  hooks.assemble = realAssemble;
  const saved = new Map<string, string | undefined>();
  for (const key of SECRETS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  saved.set("PATROL_OMNIPATROL_DATABASE_URL", process.env.PATROL_OMNIPATROL_DATABASE_URL);
  process.env.PATROL_OMNIPATROL_DATABASE_URL = world.url;
  const cap = capture();
  try {
    expect(await main(["once", "--config", join(world.tmp, "omnipatrol.yaml")])).toBe(2);
    expect(cap.err()).toContain("PATROL_OMNIPATROL_APP_ID");
  } finally {
    cap.restore();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await removeWorld(world);
  }
});

test("the project token is asked for only when there is a project", async () => {
  for (const mirror of [true, false]) {
    const world = await openWorld({ mirror });
    try {
      let said = "";
      let threw = false;
      try {
        await realAssemble(world.config, world.store, {});
      } catch (exc) {
        threw = true;
        said = exc instanceof Error ? exc.message : "";
      }
      if (mirror) {
        // A project with no App is a configuration error naming the App secrets and the project token.
        expect(threw).toBe(true);
        expect(said).toContain("PATROL_OMNIPATROL_APP_ID");
        expect(said).toContain("PATROL_OMNIPATROL_PROJECT_TOKEN");
      } else {
        // No project and no App at all is read mode: nothing asks for a project token. (Assembly may still stop
        // later at the runtime probe on this machine; that is not what this test asks.)
        expect(said).not.toContain("PATROL_OMNIPATROL_PROJECT_TOKEN");
      }
    } finally {
      await removeWorld(world);
    }
  }
});

test("doctor says nothing of a project when there is none", async () => {
  const world = await openWorld({ mirror: false });
  try {
    const checks = await doctor({ ...app(world), mirror: null }, false, 100);
    expect(checks.some((check) => check.name === "github project")).toBe(false);
    expect(checks.some((check) => check.name === "repository o/r")).toBe(true);
  } finally {
    await removeWorld(world);
  }
});

test("the app key must be mode 0600", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "patrol-key-"));
  try {
    const key = join(tmp, "k.pem");
    writeFileSync(key, "x");
    chmodSync(key, 0o644);
    expect(() => readPrivate(key)).toThrow(ConfigError);
    try {
      readPrivate(key);
    } catch (exc) {
      expect(exc instanceof Error ? exc.message : "").toContain("0600");
    }
    chmodSync(key, 0o600);
    expect(readPrivate(key)).toBe("x");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("orphans are sandboxes no execution owns", async () => {
  const world = await openWorld({ script: { spec: [{ polls: 20 }] } });
  try {
    await world.start();
    await world.ticks(2);
    await world.rt.create({
      name: "plost123",
      providers: ["x"],
      labels: { "patrol.stage": "spec", "patrol.slot": "A" },
    });
    expect(await findOrphans(world.rt, world.store)).toEqual(["plost123"]);
  } finally {
    await removeWorld(world);
  }
});

test("retry requires a blocked item", async () => {
  const world = await openWorld();
  await install(world);
  const cap = capture();
  try {
    world.rt.setScript("spec", [{ status: "blocked", prerequisite: "x" }]);
    world.forge.add(1, { status: "Spec" });
    expect(await run(world, "once")).toBe(0);
    expect(await run(world, "retry", K)).toBe(1);
    for (let i = 0; i < 4; i += 1) await run(world, "once");
    expect(await run(world, "retry", K)).toBe(0);
  } finally {
    cap.restore();
    hooks.assemble = realAssemble;
    await done(world);
  }
});

test("a card is named by its key or by its issue", async () => {
  await withTestStore(async ({ store }) => {
    await store.upsertCard(
      newCard({ card_id: "P-4", repo: "o/r", issue_number: 8, cursor: { stage: "spec", attempt: 1 } }),
    );
    expect(await keyOf(store, "o/r#8")).toBe("P-4");
    expect(await keyOf(store, "P-4")).toBe("P-4");
    expect(await keyOf(store, "o/r#9")).toBe("o/r#9");
  });
});

test("board commands record a request beside a running bridge and list the cards", async () => {
  const world = await openWorld();
  await install(world);
  const holder = openStoreAt(world.url);
  await holder.migrate();
  const unlock = await holder.acquire("1 run");
  const cap = capture();
  try {
    expect(await run(world, "start", "o/r#7")).toBe(0);
    expect(await holder.pendingRequests()).toMatchObject([{ kind: "start", repo: "o/r", issue_number: 7 }]);
    expect(cap.out()).toContain("request 1 recorded");
    const title = { title: "Add negate", accepted_stage: "Plan", state: "running" };
    await holder.upsertCard(
      newCard({ card_id: "P-4", repo: "o/r", issue_number: 8, cursor: { stage: "plan", attempt: 1 }, ...title }),
    );
    expect(await run(world, "board")).toBe(0);
    expect(cap.out()).toContain("Plan\n  P-4  o/r#8  running  Add negate");
    expect(cap.out()).toContain("#1 start o/r#7: waiting");
    expect(await run(world, "add", "o/r")).toBe(2);
    expect(cap.err()).toContain("owner/repo#number");
  } finally {
    cap.restore();
    await unlock();
    await holder.close();
    hooks.assemble = realAssemble;
    await done(world);
  }
});

test("resend needs telemetry", async () => {
  const world = await openWorld();
  await install(world);
  const cap = capture();
  try {
    expect(await run(world, "resend", K)).toBe(1);
    expect(cap.out()).toContain("disabled");
  } finally {
    cap.restore();
    hooks.assemble = realAssemble;
    await done(world);
  }
});

test("stats issues and problems", async () => {
  const world = await openWorld();
  await install(world);
  const cap = capture();
  try {
    world.forge.add(1, { status: "Spec" });
    for (let i = 0; i < 30; i += 1) expect(await run(world, "once")).toBe(0);
    const db = openStoreAt(world.url);
    await db.addProblem(C, null, "quota", "usage limit", "quota: usage limit");
    await db.addProblem("P-2", null, "quota", "usage limit", "quota: usage limit again");
    await db.close();
    cap.restore();
    const issues = capture();
    try {
      expect(await run(world, "stats", "--issues", "--json")).toBe(0);
      const rows = JSON.parse(issues.out()) as { card_id: string; attempts: Record<string, number> }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]?.card_id).toBe(C);
      expect(rows[0]?.attempts.Spec).toBe(1);
    } finally {
      issues.restore();
    }
    const text = capture();
    try {
      expect(await run(world, "stats", "--issues")).toBe(0);
      expect(text.out()).toContain(K);
    } finally {
      text.restore();
    }
    const problems = capture();
    try {
      expect(await run(world, "problems", "--json")).toBe(0);
      const groups = JSON.parse(problems.out()) as { count: number; issues: string[]; example: string }[];
      expect(groups).toHaveLength(1);
      expect(groups[0]?.count).toBe(2);
      // A problem whose card is not there is told by its key.
      expect(groups[0]?.issues).toEqual(["P-2", K]);
      expect(groups[0]?.example).toBe("quota: usage limit again");
    } finally {
      problems.restore();
    }
    const plain = capture();
    try {
      expect(await run(world, "problems")).toBe(0);
      expect(plain.out()).toContain("2× quota");
    } finally {
      plain.restore();
    }
  } finally {
    cap.restore();
    hooks.assemble = realAssemble;
    await done(world);
  }
}, 60_000);

test("doctor warns about an active quota", async () => {
  const world = await openWorld();
  try {
    await world.store.setQuota("codex", world.clock.t + 600, "usage limit");
    const warn = (await doctor(app(world), false, 100)).filter(
      (check) => check.level === "WARN" && check.name === "quota codex",
    );
    expect(warn.length).toBeGreaterThan(0);
    expect(warn[0]?.detail).toContain("usage limit");
  } finally {
    await removeWorld(world);
  }
});

test("doctor checks memory", async () => {
  const world = await openWorld({ tracepatrol: true });
  try {
    const memory = new FakeMemory();
    expect(names(await doctor(app(world, memory), false, 100), "PASS").has("memory")).toBe(true);
    memory.down = true;
    expect(names(await doctor(app(world, memory), false, 100), "FAIL").has("memory")).toBe(true);
  } finally {
    await removeWorld(world);
  }
});

test("deploy is asked for by the card's key or its issue, with or without confirm", async () => {
  const world = await openWorld();
  await install(world);
  const holder = openStoreAt(world.url);
  await holder.migrate();
  const unlock = await holder.acquire("1 run");
  const cap = capture();
  try {
    await holder.upsertCard(
      newCard({ card_id: "P-4", repo: "o/r", issue_number: 8, cursor: { stage: "build", attempt: 1 } }),
    );
    expect(await run(world, "deploy", "P-4")).toBe(0);
    expect(await run(world, "deploy", "o/r#8", "--confirm")).toBe(0);
    expect(await holder.pendingRequests()).toMatchObject([
      { kind: "deploy", repo: "o/r", issue_number: 8 },
      { kind: "deploy-confirm", repo: "o/r", issue_number: 8 },
    ]);
    expect(await run(world, "deploy", "P-9")).toBe(2);
    expect(cap.err()).toContain("owner/repo#number");
  } finally {
    cap.restore();
    await unlock();
    await holder.close();
    hooks.assemble = realAssemble;
    await done(world);
  }
});

test("an owner with an App of its own needs its own secrets", async () => {
  const world = await openWorld({ apps: { o: { suffix: "OTHER" } } });
  try {
    const one = Object.fromEntries([...SECRETS, "PATROL_OMNIPATROL_PROJECT_TOKEN"].map((key) => [key, "x"]));
    await expect((async () => realAssemble(world.config, world.store, one))()).rejects.toThrow(
      "PATROL_OMNIPATROL_APP_ID_OTHER",
    );
  } finally {
    await removeWorld(world);
  }
});

test("doctor checks ContextPatrol when a repository opts in", async () => {
  const world = await openWorld({
    context: { url: "https://example.test/mcp", repositories: ["o/r"] },
    codeContext: {
      check: async () => "get_codebase unavailable",
      query: async () => {
        throw new Error("unexpected query");
      },
    },
  });
  try {
    const checks = await doctor(app(world), false, 100);
    expect(checks).toContainEqual({ name: "contextpatrol", level: "FAIL", detail: "get_codebase unavailable" });
  } finally {
    await removeWorld(world);
  }
});
