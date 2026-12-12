import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gateway, gatewayUnit } from "./gateway.ts";
import { keepNewestPrepared, preparedRootfs, sandboxState } from "./platform/images.ts";
import { server } from "./server.ts";
import { recorder } from "./testing.ts";

test("a machine of another architecture is refused before anything is built", async () => {
  const { at, lines } = recorder((argv) => (argv[0] === "pgrep" ? { code: 1 } : undefined));
  const original = process.arch;
  Object.defineProperty(process, "arch", { value: "x64", configurable: true });
  try {
    await expect(server(at, "patrol-image")).rejects.toThrow("pins arm64 binaries");
  } finally {
    Object.defineProperty(process, "arch", { value: original, configurable: true });
  }
  expect(lines().some((line) => line.includes(" build "))).toBe(false);
});

test("the image is built through the container port, for the architecture of this machine", async () => {
  const { at, lines } = recorder((argv) => (argv[0] === "pgrep" ? { code: 1 } : undefined));
  // The image pins arm64 binaries, so the build happens on an arm64 machine; the runner of CI is not one.
  const original = process.arch;
  Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
  try {
    await server(at, "patrol-image").catch(() => undefined);
  } finally {
    Object.defineProperty(process, "arch", { value: original, configurable: true });
  }
  const build = lines().find((line) => line.includes(" build "));
  expect(build).toBeDefined();
  // No `--platform`: the engine builds for the machine, which is the architecture this installation runs on.
  expect(build).not.toContain("--platform");
  expect(build).toContain("patrol-image");
  expect(build).toContain("deployment/host-image");
});

test("the prepared images keep the newest ones, and only while nothing runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omnipatrol-images-"));
  try {
    const images = join(dir, "images");
    mkdirSync(images, { recursive: true });
    for (const [name, age] of [
      ["newest", 0],
      ["second", 1],
      ["third", 2],
      ["fourth", 3],
    ] as const) {
      const path = join(images, `sandbox-prepared-rootfs-ext4-${name}`);
      mkdirSync(path);
      writeFileSync(join(path, "rootfs"), "x".repeat(16));
      const at = new Date(Date.now() - age * 60_000);
      require("node:fs").utimesSync(path, at, at);
    }
    mkdirSync(join(images, "overlay-templates"));
    const state = { driver: dir, prepared: images, sandboxes: join(dir, "sandboxes") };
    mkdirSync(state.sandboxes);
    expect(preparedRootfs(images).map((path) => path.slice(images.length + 1))).toEqual([
      "sandbox-prepared-rootfs-ext4-newest",
      "sandbox-prepared-rootfs-ext4-second",
      "sandbox-prepared-rootfs-ext4-third",
      "sandbox-prepared-rootfs-ext4-fourth",
    ]);

    // A sandbox in flight: nothing is removed.
    mkdirSync(join(state.sandboxes, "one"));
    const busy = recorder((argv) => (argv[0] === "pgrep" ? { code: 1 } : undefined));
    expect((await keepNewestPrepared(busy.at, state)).removed).toEqual([]);
    rmSync(join(state.sandboxes, "one"), { recursive: true });

    // A sandbox process running: still nothing.
    const running = recorder((argv) => (argv[0] === "pgrep" ? { code: 0 } : undefined));
    expect((await keepNewestPrepared(running.at, state)).removed).toEqual([]);

    const idle = recorder((argv) => (argv[0] === "pgrep" ? { code: 1 } : undefined));
    const { removed, kept } = await keepNewestPrepared(idle.at, state);
    expect(kept).toHaveLength(2);
    expect(removed.map((path) => path.slice(images.length + 1))).toEqual([
      "sandbox-prepared-rootfs-ext4-third",
      "sandbox-prepared-rootfs-ext4-fourth",
    ]);
    // The driver's own folders are not an image and are never touched.
    expect(preparedRootfs(images)).toHaveLength(2);
    expect(require("node:fs").existsSync(join(images, "overlay-templates"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an installation in another state folder has no prepared images to keep", () => {
  const state = sandboxState("linux");
  expect(state.prepared).toBeNull();
  expect(preparedRootfs(state.prepared)).toEqual([]);
});

test("the gateway is a unit of the platform, and --dry-run only prints the plan", async () => {
  // A dry-run answers zero to everything, as the installer does: the plan must not read that as "a sandbox is running".
  const { at, said, lines } = recorder(() => ({ code: 0, out: "/usr/local/bin/openshell-gateway\n" }));
  at.dryRun = true;
  await gateway(at);
  const plan = said.join("\n");
  expect(plan).toContain("plan: the unit goes to");
  // The plan carries the unit itself: the path of the binary and the configuration it reads.
  expect(plan).toContain("/usr/local/bin/openshell-gateway");
  expect(plan).toContain("gateway-server.toml");
  expect(plan).toContain("plan: the configuration is");
  // Nothing was asked of the administrator and nothing was run.
  for (const line of lines()) expect(line).not.toContain("sudo");
});

test("the gateway unit runs as its own account, from the binary on this machine", () => {
  const unit = gatewayUnit("/usr/local/bin/openshell-gateway", "/home/operator", "operator");
  expect(unit.program).toBe("/usr/local/bin/openshell-gateway");
  expect(unit.user).toBe("operator");
  expect(unit.args).toEqual(["--config", "/home/operator/.config/openshell/gateway-server.toml"]);
  expect(unit.env?.OPENSHELL_LOCAL_TLS_DIR).toBe("/home/operator/.local/state/openshell/tls");
});
