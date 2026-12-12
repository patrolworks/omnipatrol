import { expect, test } from "bun:test";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

import { configPath, moduleRoot } from "./config-path.ts";
import { loadConfig } from "./load.ts";

test("the configuration is named by the deploy, in the private folder by default", () => {
  expect(configPath({ PATROL_OMNIPATROL_CONFIG: "/srv/one.yaml", HOME: "/home/operator" })).toBe("/srv/one.yaml");
  expect(configPath({ HOME: "/home/operator" })).toBe(join("/home/operator", ".config/patrol/omnipatrol.yaml"));
});

test("a relative path is resolved from the working directory, and a missing HOME is refused", () => {
  expect(configPath({ PATROL_OMNIPATROL_CONFIG: "omnipatrol.yaml", HOME: "/home/operator" })).toBe(
    join(process.cwd(), "omnipatrol.yaml"),
  );
  expect(() => configPath({})).toThrow("HOME");
});

test("relative paths of the configuration resolve from the module root, wherever the file is", () => {
  const root = mkdtempSync(join(tmpdir(), "omnipatrol-root-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "omnipatrol-config-"));
  try {
    cpSync(join(ROOT, "rubrics"), join(root, "rubrics"), { recursive: true });
    cpSync(join(ROOT, "plugins"), join(root, "plugins"), { recursive: true });
    cpSync(join(ROOT, "deployment/host-image"), join(root, "deployment/host-image"), { recursive: true });
    writeFileSync(join(root, "patrol.module.json"), "{}");
    const file = join(elsewhere, "omnipatrol.yaml");
    writeFileSync(file, readFileSync(join(ROOT, "omnipatrol.example.yaml")));
    // The rubrics, the plugins and the policy belong to the release, not to the folder the config lives in.
    expect(() => loadConfig(file)).toThrow("does not exist");
    const config = loadConfig(file, {}, root);
    expect(config.root).toBe(root);
    expect(config.path("deployment/host-image/policy.yaml")).toBe(join(root, "deployment/host-image/policy.yaml"));
    // The module finds its own root from any folder inside it.
    expect(moduleRoot(join(root, "deployment/host-image"))).toBe(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});
