import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { loadConfig } from "./load.ts";

const ROOT = join(import.meta.dir, "../../..");

/** The example configuration with a `repos` section replaced or patched. */
function load(repos?: Record<string, Record<string, unknown>>) {
  const raw = parse(readFileSync(join(ROOT, "omnipatrol.example.yaml"), "utf8")) as {
    repos: Record<string, Record<string, unknown>>;
  };
  if (repos) {
    for (const [name, settings] of Object.entries(repos)) raw.repos[name] = { ...(raw.repos[name] ?? {}), ...settings };
  }
  const dir = mkdtempSync(join(tmpdir(), "patrol-config-"));
  for (const named of ["deployment/host-image/policy.yaml", "rubrics", "plugins"])
    cpSync(join(ROOT, named), join(dir, named), { recursive: true });
  cpSync(join(dir, "deployment/host-image/policy.yaml"), join(dir, "other-policy.yaml"));
  writeFileSync(join(dir, "omnipatrol.yaml"), stringify(raw));
  return { dir, config: loadConfig(join(dir, "omnipatrol.yaml")) };
}

test("a repository without its own settings uses the default sandbox and has no deploy", async () => {
  const { dir, config } = load();
  expect(config.sandbox("acme/web")).toEqual({
    image: config.openshell.image,
    policy: join(dir, "deployment/host-image/policy.yaml"),
  });
  expect(config.deploy("acme/web")).toBeNull();
});

test("a repository can have its own image, policy and deploy command", async () => {
  const { dir, config } = load({
    "acme/web": { image: "img-r", policy: "other-policy.yaml", deploy: ["/opt/d", "r"] },
  });
  expect(config.sandbox("acme/web")).toEqual({ image: "img-r", policy: join(dir, "other-policy.yaml") });
  expect(config.deploy("acme/web")).toEqual(["/opt/d", "r"]);
  expect(config.sandbox("acme/api").image).toBe(config.openshell.image);
  expect(config.deploy("acme/api")).toBeNull();
});

test("a repository without a backend, an empty command or a missing policy are refused", async () => {
  expect(() => load({ "acme/other": { image: "x" } })).toThrow();
  expect(() => load({ "acme/web": { deploy: [] } })).toThrow();
  expect(() => load({ "acme/web": { policy: "nope.yaml" } })).toThrow("nope.yaml");
});
