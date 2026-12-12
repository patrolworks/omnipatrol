import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { loadVersions, VersionsError } from "./versions.ts";

const REPO = join(import.meta.dir, "../../..");
const GOOD = {
  openshell: "0.1.9",
  image: "openshell/sandbox-from:patrol-direct-1",
  image_base: `node:22@sha256:${"a".repeat(64)}`,
  architecture: "arm64",
  harness: { claude: "2.1.327", codex: "0.170.0" },
};

function writeLock(override: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "patrol-versions-"));
  const path = join(dir, "lock.yaml");
  writeFileSync(path, stringify({ ...GOOD, ...override }));
  return path;
}

test("a pinned lock loads, and says which architecture its binaries need", async () => {
  expect(loadVersions(writeLock({})).openshell).toBe("0.1.9");
  expect(loadVersions(writeLock({})).architecture).toBe("arm64");
  expect(() => loadVersions(writeLock({ architecture: "sparc" }))).toThrow(VersionsError);
});

for (const override of [
  { image_base: "node:22" },
  { openshell: "latest" },
  { harness: { claude: "^2" } },
  { toolchain: { bun: "latest" } },
  { ocr: "^1.14.9" },
  { surprise: "1" },
  { architecture: "" },
]) {
  test(`rejects ${JSON.stringify(override)}`, async () => {
    expect(() => loadVersions(writeLock(override))).toThrow(VersionsError);
  });
}

test("the repository lock names every harness", async () => {
  const versions = loadVersions(join(REPO, "deployment/versions.lock.yaml"));
  expect(new Set(Object.keys(versions.harness))).toEqual(new Set(["agy", "claude", "codex", "grok", "opencode", "pi"]));
  expect(new Set(Object.keys(versions.toolchain))).toEqual(new Set(["bun", "python", "ruff", "uv"]));
  expect(versions.ocr).toBe("1.14.9");
});
