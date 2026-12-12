/**
 * The installation is generic: Linux and macOS. Everything that names one platform lives under `platform/`; a step of
 * `install` describes what it wants and lets the adapter say how the platform does it.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");

/** The words of one platform: an operator command, a file format or a package manager. */
const PLATFORM =
  /launchctl|launchd|systemctl|plist|plutil|security find-|\/Library\/|darwin|stat -f|\bbrew\b|\bdocker\b|\bpodman\b|--platform linux/;

/** Where they belong: the adapters, and their own tests. */
const ADAPTERS = "scripts/install/platform/";

test("platform names live in the adapters and nowhere else of the installation", () => {
  const files = [...new Bun.Glob("scripts/**/*.ts").scanSync({ cwd: ROOT }), "deployment/service/run.sh"]
    .filter((path) => !path.includes("/platform/"))
    .filter((path) => !path.endsWith(".test.ts"));
  expect(files).toContain("scripts/install/server.ts");
  expect(files).toContain("deployment/service/run.sh");
  const found = files.flatMap((path) => {
    const text = readFileSync(join(ROOT, path), "utf8");
    return PLATFORM.test(text) ? [path] : [];
  });
  expect(found).toEqual([]);
});

test("the adapters are what the steps import, not the commands they wrap", () => {
  const steps = readFileSync(join(ROOT, "scripts/install/server.ts"), "utf8");
  expect(steps).toContain('from "./platform/index.ts"');
  const gatewayStep = readFileSync(join(ROOT, "scripts/install/gateway.ts"), "utf8");
  expect(gatewayStep).toContain('from "./platform/index.ts"');
  // The directory exists and holds the two ports.
  for (const file of ["runtime.ts", "manager.ts", "launchd.ts", "systemd.ts", "images.ts", "keychain.ts", "agent.ts"])
    expect([file, Bun.file(join(ROOT, ADAPTERS, file)).size > 0]).toEqual([file, true]);
});
