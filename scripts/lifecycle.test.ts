import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testDatabase } from "../contract/database/testing.ts";
import {
  applySchema,
  drainOff,
  drainOn,
  listenPort,
  schemaVersion,
  verifyBridgeHeartbeat,
  verifyHealth,
} from "./lifecycle.ts";

describe("the schema", () => {
  test("install applies the migrations once, and the next upgrade finds them applied", async () => {
    const database = await testDatabase();
    try {
      expect(await schemaVersion(database.url)).toBe(0);
      expect(await applySchema(database.url, "patrol-mac")).toBeGreaterThan(0);
      const version = await schemaVersion(database.url);
      expect(version).toBeGreaterThan(0);
      expect(await applySchema(database.url, "patrol-mac")).toBe(0);
      expect(await schemaVersion(database.url)).toBe(version);
    } finally {
      await database.drop();
    }
  });
});

describe("verify", () => {
  const answers = (status: number, body = '{"status":"ok"}') => {
    const asked: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      return new Response(body, { status });
    }) as unknown as typeof fetch;
    return { asked, fetchImpl };
  };

  test("asks the ready route the manifest declares, on the port of the module", async () => {
    const http = answers(200);
    await verifyHealth({ port: 3204, route: "/health", fetchImpl: http.fetchImpl, attempts: 1, sleep: async () => {} });
    expect(http.asked).toEqual(["http://127.0.0.1:3204/health"]);
  });

  test("waits for a service that is still starting, and fails with what the API answered", async () => {
    let calls = 0;
    const failing = (async () => {
      calls += 1;
      return calls === 1 ? new Response("down", { status: 503 }) : new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await verifyHealth({ port: 3204, route: "/health", fetchImpl: failing, attempts: 3, sleep: async () => {} });
    expect(calls).toBe(2);
    const dead = answers(500, "the database is down");
    await expect(
      verifyHealth({ port: 3204, route: "/health", fetchImpl: dead.fetchImpl, attempts: 2, sleep: async () => {} }),
    ).rejects.toThrow("the database is down");
  });

  test("a service that never answers is a failure, not a hang", async () => {
    const unreachable = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(
      verifyHealth({ port: 3204, route: "/health", fetchImpl: unreachable, attempts: 2, sleep: async () => {} }),
    ).rejects.toThrow("http://127.0.0.1:3204/health did not answer");
  });
});

describe("verify bridge heartbeat", () => {
  const stateDir = () => mkdtempSync(join(tmpdir(), "omnipatrol-heartbeat-"));
  const stamp = (dir: string, atMs: number) => {
    const path = join(dir, "bridge.alive");
    writeFileSync(path, `${new Date(atMs).toISOString()}\n`);
    const at = new Date(atMs);
    utimesSync(path, at, at);
  };

  test("a stale heartbeat from a previous instance does not count", async () => {
    const dir = stateDir();
    try {
      let nowMs = 1_700_000_000_000;
      stamp(dir, nowMs - 1_000);
      await expect(
        verifyBridgeHeartbeat({
          stateDir: dir,
          pollSeconds: 10,
          now: () => nowMs,
          pollMs: 1_000,
          sleep: async (ms) => {
            nowMs += ms;
          },
        }),
      ).rejects.toThrow(/bridge heartbeat/);
      expect(nowMs - 1_700_000_000_000).toBe(60_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a heartbeat stamped after the caller's startedAt counts, even before verify itself starts", async () => {
    const dir = stateDir();
    try {
      const startedAt = 1_700_000_000_000;
      // The bridge beat at +5s, while the caller was still waiting on the health route; verify starts at +30s.
      stamp(dir, startedAt + 5_000);
      await verifyBridgeHeartbeat({
        stateDir: dir,
        pollSeconds: 10,
        startedAt,
        now: () => startedAt + 30_000,
        pollMs: 1_000,
        sleep: async () => {},
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with poll_seconds above 60 a healthy bridge passes inside max(60s, 2 x poll)", async () => {
    const dir = stateDir();
    try {
      const started = 1_700_000_000_000;
      let nowMs = started;
      stamp(dir, started - 5_000);
      await verifyBridgeHeartbeat({
        stateDir: dir,
        pollSeconds: 90,
        now: () => nowMs,
        pollMs: 1_000,
        sleep: async (ms) => {
          nowMs += ms;
          // The bridge was already up: it rewrites the heartbeat only after sleeping a poll-ish while,
          // here simulated at +70s — past a fixed 60s window, inside max(60s, 2 x 90s).
          if (nowMs - started >= 70_000) stamp(dir, nowMs);
        },
      });
      expect(nowMs - started).toBeGreaterThanOrEqual(70_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with poll_seconds above 60 a stopped bridge fails after the full window", async () => {
    const dir = stateDir();
    try {
      const started = 1_700_000_000_000;
      let nowMs = started;
      await expect(
        verifyBridgeHeartbeat({
          stateDir: dir,
          pollSeconds: 90,
          now: () => nowMs,
          pollMs: 1_000,
          sleep: async (ms) => {
            nowMs += ms;
          },
        }),
      ).rejects.toThrow(/bridge heartbeat/);
      expect(nowMs - started).toBe(180_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("drain", () => {
  const stateDir = () => mkdtempSync(join(tmpdir(), "omnipatrol-drain-"));

  test("on stops the bridge and returns only when the turns in flight are over", async () => {
    const dir = stateDir();
    try {
      const counts = [2, 1, 0];
      const log: string[] = [];
      let slept = 0;
      await drainOn({
        stateDir: dir,
        active: async () => counts.shift() ?? 0,
        pollMs: 10,
        waitMs: 10_000,
        sleep: async () => {
          slept += 1;
        },
        log: (line) => log.push(line),
      });
      const flag = join(dir, "drain");
      expect(existsSync(flag)).toBe(true);
      expect(statSync(flag).mode & 0o777).toBe(0o600);
      expect(slept).toBe(2);
      expect(log.join("\n")).toContain("0 execution(s) still active");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("on gives up when a turn never ends, and leaves the flag for the resume", async () => {
    const dir = stateDir();
    try {
      await expect(
        drainOn({
          stateDir: dir,
          active: async () => 1,
          pollMs: 5,
          waitMs: 20,
          sleep: async () => {},
          log: () => {},
        }),
      ).rejects.toThrow("1 execution(s) still active");
      expect(existsSync(join(dir, "drain"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("off resumes, and runs again without complaining", async () => {
    const dir = stateDir();
    try {
      await drainOn({
        stateDir: dir,
        active: async () => 0,
        pollMs: 1,
        waitMs: 10,
        sleep: async () => {},
        log: () => {},
      });
      drainOff(dir);
      expect(existsSync(join(dir, "drain"))).toBe(false);
      drainOff(dir);
      expect(existsSync(join(dir, "drain"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the port of the verify", () => {
  const manifest = { id: "omnipatrol", listen: { port: 3204 } };

  test("asks the port the deploy gave the module, and the manifest's own is the last resort", () => {
    // The installer gives a module a port of its own; 3204 is only the default of an installation that chose none, and
    // asking it while the API listens elsewhere is what failed the install of this module on 10/12.
    expect(listenPort(manifest, { PATROL_OMNIPATROL_PORT: "63910" })).toBe(63910);
    expect(listenPort(manifest, { PATROL_LISTEN_PORT: "63911" })).toBe(63911);
    expect(listenPort(manifest, {})).toBe(3204);
    // An empty or malformed value is no port at all, and a hyphen in the id would be an underscore in the variable.
    expect(listenPort(manifest, { PATROL_OMNIPATROL_PORT: "", PATROL_LISTEN_PORT: "" })).toBe(3204);
    expect(listenPort(manifest, { PATROL_OMNIPATROL_PORT: "not-a-port", PATROL_LISTEN_PORT: "70000" })).toBe(3204);
    expect(
      listenPort({ id: "open-code-review", listen: { port: 4000 } }, { PATROL_OPEN_CODE_REVIEW_PORT: "63912" }),
    ).toBe(63912);
  });
});
