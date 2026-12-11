/** Rules of the family that the repository holds as tests: each with a case that breaks it. */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findSecrets } from "../../../scripts/check-secrets.ts";

const ROOT = join(import.meta.dir, "../../..");
const LIMIT = 600;

type File = { path: string; source: string };

const tracked = (): File[] =>
  Bun.spawnSync(["git", "-C", ROOT, "ls-files"])
    .stdout.toString()
    .split("\n")
    .filter((path) => path && existsSync(join(ROOT, path)))
    .map((path) => ({ path, source: readFileSync(join(ROOT, path), "utf8") }));

const production = ({ path }: File) =>
  /^(packages|apps|scripts)\/.*\.(ts|tsx|css)$/.test(path) &&
  !path.endsWith(".test.ts") &&
  !path.endsWith(".test.tsx") &&
  !path.endsWith(".d.ts");

const tooLong = (files: File[]): string[] =>
  files
    .filter(production)
    .map(({ path, source }) => ({ path, lines: source.trimEnd().split("\n").length }))
    .filter(({ lines }) => lines > LIMIT)
    .map(({ path, lines }) => `${path} has ${lines} lines`);

/** What the pure package imports besides its own files and zod. The list may shrink, never grow. */
const KERNEL_EXCEPTIONS: Record<string, string[]> = {
  "packages/kernel/src/contracts.ts": ["node:crypto"],
  "packages/kernel/src/rubrics.ts": ["node:fs", "yaml"],
  "packages/kernel/src/schemas-cli.ts": ["node:fs", "node:path"],
};

const impure = (files: File[]): string[] =>
  files
    .filter((f) => f.path.startsWith("packages/kernel/src/") && production(f))
    .flatMap(({ path, source }) =>
      [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)]
        .map((m) => m[1] as string)
        .filter((spec) => !spec.startsWith("./") && spec !== "zod" && !KERNEL_EXCEPTIONS[path]?.includes(spec))
        .map((spec) => `${path} imports ${spec}`),
    );

describe("line limit", () => {
  test("no production file is over 600 lines", () => {
    expect(tracked().filter(production).length).toBeGreaterThan(40);
    expect(tooLong(tracked())).toEqual([]);
  });

  test("a longer one is named", () => {
    expect(tooLong([{ path: "packages/host/src/big.ts", source: "x\n".repeat(601) }])).toEqual([
      "packages/host/src/big.ts has 601 lines",
    ]);
  });
});

describe("the kernel", () => {
  test("imports only its own files and zod, besides what is listed", () => {
    expect(impure(tracked())).toEqual([]);
  });

  test("a new outside import is named", () => {
    expect(impure([{ path: "packages/kernel/src/gates.ts", source: 'import { x } from "node:fs";' }])).toEqual([
      "packages/kernel/src/gates.ts imports node:fs",
    ]);
  });
});

describe("secret scan", () => {
  test("a planted secret is found by file, and never shown", () => {
    const planted = `ghp_${"Z9".repeat(18)}`;
    const found = findSecrets([
      { path: "a.ts", source: `const t = "${planted}";` },
      { path: "b.pem", source: `-----BEGIN ${"RSA"} PRIVATE KEY-----` },
      { path: "c.ts", source: "nothing here" },
    ]);
    expect(found).toEqual(["a.ts: github token", "b.pem: private key"]);
    expect(found.join()).not.toContain(planted);
  });

  test("the repository has none", () => {
    expect(findSecrets(tracked())).toEqual([]);
  });
});
