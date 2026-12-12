import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_WORKFLOWS, loadVersions, stringifyConfig } from "@omnipatrol/config";
import { parsePendingItem } from "../../contract/config/config.ts";
import {
  credentials,
  ensureOcr,
  HARNESS_PROVIDER,
  isOcrInstalled,
  pendingItems,
  requiredRequirements,
  setup,
} from "./credentials.ts";
import { doctor } from "./doctor.ts";
import { type Installer, installer, type Result } from "./exec.ts";
import { architectureItem } from "./pending-arch.ts";

const ROOT = resolve(import.meta.dir, "../..");
const IMAGE = loadVersions(join(ROOT, "deployment/versions.lock.yaml")).image;

type RecordedCall = { argv: string[]; options?: { env?: Record<string, string>; stdin?: string; inherit?: boolean } };

function makeTempConfig(
  home: string,
  options: { harnesses?: string[]; githubRepo?: boolean; openCodeReview?: boolean; project?: boolean } = {},
): { configPath: string; secretsPath: string } {
  const configDir = join(home, ".config/patrol");
  const stateDir = join(home, "state");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const chosen = options.harnesses ?? ["claude", "codex"];
  const first = chosen[0] ?? "claude";
  const second = chosen[1] ?? first;
  const workflows = {
    minimal: {
      default: true,
      stages: {
        Spec: {
          candidates: [{ agent: "patrol-workflow:analyst", harness: first, model: "m-1" }],
          reviewer: {
            agent: "patrol-workflow:spec-reviewer",
            harness: second === first ? "codex" : second,
            model: "m-r",
          },
          rubric: "rubrics/spec.yaml",
        },
        Plan: {
          candidates: [{ agent: "patrol-workflow:architect", harness: first, model: "m-1" }],
          reviewer: {
            agent: "patrol-workflow:architecture-reviewer",
            harness: second === first ? "codex" : second,
            model: "m-r",
          },
          rubric: "rubrics/plan.yaml",
        },
        Build: {
          candidates: [{ agent: "patrol-workflow:developer", harness: first, model: "m-1" }],
          reviewer: {
            agent: "patrol-workflow:code-reviewer",
            harness: second === first ? "codex" : second,
            model: "m-r",
          },
          rubric: "rubrics/build.yaml",
        },
      },
    },
  };

  const doc: Record<string, unknown> = {
    version: 1,
    openshell: { gateway: null, image: IMAGE, policy: "deployment/host-image/policy.yaml" },
    workflows: options.harnesses ? workflows : DEFAULT_WORKFLOWS,
    runtime: { instance: "example-host", state_dir: stateDir },
    repos: {
      "acme/web": {
        backend: options.githubRepo
          ? { kind: "github", operators: ["alice"], required_checks: ["test"] }
          : { kind: "local", path: "./plugins/patrol-workflow", branch: "main", checks: { ok: ["true"] } },
        ...(options.openCodeReview ? { review: ["open-code-review"] } : {}),
      },
    },
    ...(options.openCodeReview ? { open_code_review: { command: "ocr" } } : {}),
    ...(options.project ? { github: { project: { owner: "acme", number: 1 } } } : {}),
  };

  const configPath = join(configDir, "omnipatrol.yaml");
  const secretsPath = join(configDir, "omnipatrol-secrets.env");
  writeFileSync(configPath, stringifyConfig(doc), { mode: 0o600 });
  return { configPath, secretsPath };
}

function fakeInstaller(
  root: string,
  home: string,
  handler: (argv: readonly string[], options?: RecordedCall["options"]) => Partial<Result> | undefined,
  askValues: Record<string, string> = {},
) {
  const calls: RecordedCall[] = [];
  const said: string[] = [];
  const configDir = join(home, ".config/patrol");
  const at: Installer = {
    root,
    configDir,
    dryRun: false,
    async run(argv, options) {
      calls.push({ argv: [...argv], ...(options ? { options } : {}) });
      const given = handler(argv, options) ?? {};
      return { code: given.code ?? 0, out: given.out ?? "", err: given.err ?? "" };
    },
    async must(argv, what, options) {
      const result = await this.run(argv, options);
      if (result.code !== 0) throw new Error(`${what}: exit ${result.code}`);
      return result.out;
    },
    say(line) {
      said.push(line);
    },
    fail(message) {
      throw new Error(message);
    },
    ask(label) {
      for (const [needle, value] of Object.entries(askValues)) {
        if (label.includes(needle)) return value;
      }
      return "";
    },
    putSecret() {},
    putFile() {},
  };
  return { at, calls, said };
}

describe("installer run stdio inheritance (#12)", () => {
  test("installer.run with inherit forwards stdio directly and prints child output cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omnipatrol-inherit-"));
    try {
      const at = installer(ROOT, dir, false);
      const result = await at.run([process.execPath, "-e", 'process.stdout.write("device-url")'], { inherit: true });
      expect(result.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("credentials and pending (#12, #13)", () => {
  test("codex device login uses inherit: true so URL and device code stay visible on TTY", async () => {
    const home = mkdtempSync(join(tmpdir(), "omnipatrol-codex-"));
    try {
      makeTempConfig(home, { harnesses: ["claude", "codex"] });
      const { at, calls } = fakeInstaller(home ? ROOT : ROOT, home, (argv) => {
        if (argv[0] === "codex") {
          const authDir = join(home, ".config/patrol/codex");
          mkdirSync(authDir, { recursive: true });
          writeFileSync(
            join(authDir, "auth.json"),
            JSON.stringify({ tokens: { access_token: "acc-1", refresh_token: "ref-1", account_id: "acct-1" } }),
          );
          return { code: 0 };
        }
        if (argv[0] === "openshell" && argv[1] === "provider" && argv[2] === "get") {
          return { code: 1, err: "not found" };
        }
        return { code: 0 };
      });

      await credentials(at, IMAGE, "codex", { home });
      const codexCall = calls.find((c) => c.argv[0] === "codex" && c.argv.includes("--device-auth"));
      expect(codexCall).toBeDefined();
      expect(codexCall?.options?.inherit).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("valid providers are skipped on rerun without calling openshell provider update", async () => {
    const home = mkdtempSync(join(tmpdir(), "omnipatrol-rerun-"));
    try {
      makeTempConfig(home, { harnesses: ["claude", "codex"], githubRepo: true });
      // A complete App set in the secrets file: full mode, so the GitHub provider is asked for like the others.
      writeFileSync(
        join(home, ".config/patrol/omnipatrol-secrets.env"),
        "PATROL_OMNIPATROL_APP_ID=1\nPATROL_OMNIPATROL_APP_KEY_FILE=/tmp/app.pem\nPATROL_OMNIPATROL_APP_INSTALLATION=2\nPATROL_OMNIPATROL_APP_LOGIN=acme-patrol[bot]\n",
        { mode: 0o600 },
      );
      const providers = new Set<string>();
      const askTokens = {
        "setup-token": ["sk", "ant", "oat01", randomBytes(8).toString("hex")].join("-"),
        "read-only token": ["github", "pat", randomBytes(10).toString("hex")].join("_"),
      };

      const handler = (argv: readonly string[]): Partial<Result> => {
        if (argv[0] === "codex") {
          const authDir = join(home, ".config/patrol/codex");
          mkdirSync(authDir, { recursive: true });
          writeFileSync(
            join(authDir, "auth.json"),
            JSON.stringify({ tokens: { access_token: "acc-1", refresh_token: "ref-1", account_id: "acct-1" } }),
          );
          return { code: 0 };
        }
        if (argv[0] === "openshell" && argv[1] === "provider" && argv[2] === "get") {
          return providers.has(argv[3] ?? "") ? { code: 0, out: "present" } : { code: 1, err: "missing" };
        }
        if (argv[0] === "openshell" && argv[1] === "provider" && argv[2] === "create") {
          const idx = argv.indexOf("--name");
          if (idx >= 0 && argv[idx + 1]) providers.add(argv[idx + 1] ?? "");
          return { code: 0 };
        }
        return { code: 0 };
      };

      // First run creates only required providers (claude, codex, github).
      const first = fakeInstaller(ROOT, home, handler, askTokens);
      await credentials(first.at, IMAGE, "", { home });
      expect(first.calls.some((c) => c.argv[2] === "create" && c.argv.includes("patrol-claude"))).toBe(true);
      expect(first.calls.some((c) => c.argv[2] === "create" && c.argv.includes("patrol-codex"))).toBe(true);
      expect(first.calls.some((c) => c.argv[2] === "create" && c.argv.includes("patrol-github"))).toBe(true);
      // Unused harnesses were NOT asked or created.
      for (const unused of ["patrol-ollama", "patrol-opencode-go", "patrol-grok", "patrol-agy"]) {
        expect(first.calls.some((c) => c.argv.includes(unused))).toBe(false);
      }

      // Second run skips every valid provider and never calls `openshell provider update` or `codex login`.
      const second = fakeInstaller(ROOT, home, handler, askTokens);
      await credentials(second.at, IMAGE, "", { home });
      expect(second.calls.some((c) => c.argv[2] === "update")).toBe(false);
      expect(second.calls.some((c) => c.argv[2] === "create")).toBe(false);
      expect(second.calls.some((c) => c.argv[0] === "codex")).toBe(false);
      expect(second.said.some((line) => line.includes("patrol-claude") && line.includes("skipped"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("requiredRequirements and pendingItems inspect only harnesses used in workflows and configured github/ocr", async () => {
    const home = mkdtempSync(join(tmpdir(), "omnipatrol-pending-"));
    try {
      const { configPath, secretsPath } = makeTempConfig(home, {
        harnesses: ["claude", "codex"],
        githubRepo: false,
        openCodeReview: true,
      });

      const reqs = requiredRequirements(configPath, ROOT);
      expect(reqs.harnesses).toEqual(["claude", "codex"]);
      expect(reqs.githubProviders).toEqual([]);
      expect(reqs.ocr).toEqual({
        command: "ocr",
        secrets: ["PATROL_OCR_LLM_URL", "PATROL_OCR_LLM_TOKEN", "PATROL_OCR_LLM_MODEL"],
      });

      const validProviders = new Set<string>([HARNESS_PROVIDER.claude]);
      const fake = fakeInstaller(ROOT, home, (argv) => {
        if (argv[0] === "openshell" && argv[1] === "provider" && argv[2] === "get") {
          return validProviders.has(argv[3] ?? "") ? { code: 0 } : { code: 1, err: "missing" };
        }
        return { code: 0 };
      });

      const items = await pendingItems(fake.at, { configPath, secretsPath, env: {} });
      for (const item of items) expect(() => parsePendingItem(JSON.stringify(item))).not.toThrow();
      const ids = items.map((item) => item.id);
      expect(ids).toContain("harness:codex");
      expect(ids).not.toContain("harness:claude");
      expect(ids).not.toContain("harness:agy");
      expect(ids).not.toContain("provider:patrol-github");
      expect(ids).toContain("secret:PATROL_OCR_LLM_URL");
      expect(ids).toContain("secret:PATROL_OCR_LLM_TOKEN");
      expect(ids).toContain("secret:PATROL_OCR_LLM_MODEL");

      // Providing valid secrets and all required providers clears those pending items.
      validProviders.add(HARNESS_PROVIDER.codex);
      writeFileSync(
        secretsPath,
        "PATROL_OCR_LLM_URL=https://api.example.com/v1\nPATROL_OCR_LLM_TOKEN=tok\nPATROL_OCR_LLM_MODEL=m\n",
        { mode: 0o600 },
      );
      chmodSync(secretsPath, 0o600);
      const after = await pendingItems(fake.at, { configPath, secretsPath, env: {} });
      expect(after.some((item) => item.id.startsWith("harness:") || item.id.startsWith("secret:"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("pendingItems asks for the secrets the operator provides, blocking only for the App", async () => {
    const home = mkdtempSync(join(tmpdir(), "omnipatrol-secret-pending-"));
    try {
      const { configPath, secretsPath } = makeTempConfig(home, {
        githubRepo: true,
        openCodeReview: true,
        project: true,
      });
      const fake = fakeInstaller(ROOT, home, (argv) =>
        argv[0] === "openshell" && argv[2] === "get" ? { code: 0 } : { code: 0 },
      );
      // No App secret at all is read mode (public repositories): pending asks for no App secret.
      const readItems = await pendingItems(fake.at, { configPath, secretsPath, env: {} });
      expect(readItems.some((item) => item.id.startsWith("secret:PATROL_OMNIPATROL_APP_"))).toBe(false);
      // One secret present is a partial set — full mode — and every missing one blocks by name.
      const items = await pendingItems(fake.at, {
        configPath,
        secretsPath,
        env: { PATROL_OMNIPATROL_APP_ID: "1" },
      });
      for (const item of items) expect(() => parsePendingItem(JSON.stringify(item))).not.toThrow();
      const byId = new Map(items.map((item) => [item.id, item]));
      // The GitHub App is the operator's: nothing generates it, and nothing runs without it.
      for (const name of ["APP_KEY_FILE", "APP_INSTALLATION", "APP_LOGIN"]) {
        const item = byId.get(`secret:PATROL_OMNIPATROL_${name}`);
        expect([name, item?.blocking, item?.how]).toEqual([name, true, "patrol setup"]);
      }
      expect(byId.get("secret:PATROL_OMNIPATROL_APP_ID")).toBeUndefined();
      // A Project token and the review model are optional: the module runs without them.
      const project = byId.get("secret:PATROL_OMNIPATROL_PROJECT_TOKEN");
      expect([project?.blocking, project?.how]).toEqual([false, "patrol setup"]);
      expect(byId.get("secret:PATROL_OCR_LLM_TOKEN")?.blocking).toBe(false);

      // With the App written by its own flow, those items are gone and the optional ones remain.
      writeFileSync(
        secretsPath,
        "PATROL_OMNIPATROL_APP_ID=1\nPATROL_OMNIPATROL_APP_KEY_FILE=/tmp/app.pem\nPATROL_OMNIPATROL_APP_INSTALLATION=2\nPATROL_OMNIPATROL_APP_LOGIN=acme-patrol[bot]\n",
        { mode: 0o600 },
      );
      chmodSync(secretsPath, 0o600);
      const after = await pendingItems(fake.at, { configPath, secretsPath, env: {} });
      expect(after.filter((item) => item.blocking && item.id.startsWith("secret:"))).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("setup delegates only missing required providers", async () => {
    const home = mkdtempSync(join(tmpdir(), "omnipatrol-setup-"));
    try {
      const { configPath } = makeTempConfig(home, { harnesses: ["claude"], githubRepo: false });
      // Ensure reviewer is also claude? No, reviewer is codex in makeTempConfig, so claude + codex are used.
      const fake = fakeInstaller(
        ROOT,
        home,
        (argv) => {
          if (argv[0] === "openshell" && argv[1] === "provider" && argv[2] === "get") {
            return argv[3] === "patrol-claude" ? { code: 0 } : { code: 1 };
          }
          if (argv[0] === "codex") {
            const authDir = join(home, ".config/patrol/codex");
            mkdirSync(authDir, { recursive: true });
            writeFileSync(
              join(authDir, "auth.json"),
              JSON.stringify({ tokens: { access_token: "acc-1", refresh_token: "ref-1", account_id: "acct-1" } }),
            );
            return { code: 0 };
          }
          return { code: 0 };
        },
        { "setup-token": ["sk", "ant", "oat01", "unused"].join("-") },
      );

      await setup(fake.at, { home, configPath, env: {} });
      expect(fake.calls.some((c) => c.argv[0] === "codex")).toBe(true);
      expect(fake.calls.some((c) => c.argv.includes("patrol-claude") && c.argv.includes("update"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("doctor checks only providers required by omnipatrol.yaml when present", async () => {
    const home = mkdtempSync(join(tmpdir(), "omnipatrol-doctor-"));
    try {
      const { configPath, secretsPath } = makeTempConfig(home, { harnesses: ["claude"], githubRepo: false });
      writeFileSync(secretsPath, "PATROL_OMNIPATROL_READ_TOKEN=r\nPATROL_OMNIPATROL_OPERATOR_TOKEN=o\n", {
        mode: 0o600,
      });
      const fake = fakeInstaller(ROOT, home, (argv) => {
        if (argv[0] === "openshell" && argv[1] === "status") return { code: 0, out: "Connected mTLS" };
        if (argv[0] === "lsof") return { code: 0, out: "127.0.0.1:17670" };
        if (argv[0] === "openshell" && argv[1] === "provider" && argv[2] === "get") {
          return { code: 0, out: "ok" };
        }
        return { code: 0, out: "" };
      });
      await doctor(fake.at, false, { configPath, secretsPath });
      const checkedProviders = fake.calls
        .filter((c) => c.argv[0] === "openshell" && c.argv[1] === "provider" && c.argv[2] === "get")
        .map((c) => c.argv[3]);
      expect(checkedProviders).toEqual(["patrol-claude", "patrol-codex"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("ocr tool provisioning (#14)", () => {
  function writeInstalledOcrPkg(stateDir: string, version: string): void {
    const pkgDir = join(stateDir, "ocr/node_modules/@alibaba-group/open-code-review");
    mkdirSync(join(pkgDir, "bin"), { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@alibaba-group/open-code-review", version }));
    writeFileSync(join(pkgDir, "bin/ocr.js"), "#!/usr/bin/env node\n");
  }

  test("ensureOcr installs pinned @alibaba-group/open-code-review into state_dir/ocr and links state_dir/bin/ocr idempotently", async () => {
    const home = mkdtempSync(join(tmpdir(), "omnipatrol-ocr-"));
    try {
      const stateDir = join(home, "state");
      const fake = fakeInstaller(ROOT, home, (argv) => {
        if (argv.includes("@alibaba-group/open-code-review@1.14.9")) {
          writeInstalledOcrPkg(stateDir, "1.14.9");
        }
        return { code: 0 };
      });

      const wrapperPath = await ensureOcr(fake.at, stateDir, "1.14.9");
      expect(wrapperPath).toBe(join(stateDir, "bin/ocr"));
      expect(existsSync(wrapperPath)).toBe(true);
      expect(statSync(wrapperPath).mode & 0o111).toBeGreaterThan(0);
      expect(readFileSync(wrapperPath, "utf8")).toContain(
        "ocr/node_modules/@alibaba-group/open-code-review/bin/ocr.js",
      );
      expect(isOcrInstalled(stateDir, "1.14.9")).toBe(true);
      expect(fake.calls.some((c) => c.argv.includes("@alibaba-group/open-code-review@1.14.9"))).toBe(true);

      // Re-run does not reinstall when pinned version is already present.
      const second = fakeInstaller(ROOT, home, () => ({ code: 0 }));
      await ensureOcr(second.at, stateDir, "1.14.9");
      expect(second.calls.some((c) => c.argv.includes("add"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("pendingItems includes tool:ocr until pinned ocr is installed and setup installs it", async () => {
    const home = mkdtempSync(join(tmpdir(), "omnipatrol-ocr-setup-"));
    try {
      const stateDir = join(home, "state");
      const { configPath, secretsPath } = makeTempConfig(home, {
        harnesses: ["claude", "codex"],
        openCodeReview: true,
      });
      writeFileSync(
        secretsPath,
        "PATROL_OCR_LLM_URL=https://api.example.com/v1\nPATROL_OCR_LLM_TOKEN=tok\nPATROL_OCR_LLM_MODEL=m\n",
        { mode: 0o600 },
      );

      const fake = fakeInstaller(ROOT, home, (argv) => {
        if (argv[0] === "openshell" && argv[1] === "provider" && argv[2] === "get") {
          return { code: 0 };
        }
        if (argv.includes("@alibaba-group/open-code-review@1.14.9")) {
          writeInstalledOcrPkg(stateDir, "1.14.9");
        }
        return { code: 0 };
      });

      const before = await pendingItems(fake.at, { home, configPath, secretsPath, env: {} });
      expect(before.some((item) => item.id === "tool:ocr")).toBe(true);

      await setup(fake.at, { home, configPath, secretsPath, env: {} });
      expect(isOcrInstalled(stateDir, "1.14.9")).toBe(true);

      const after = await pendingItems(fake.at, { home, configPath, secretsPath, env: {} });
      expect(after.some((item) => item.id === "tool:ocr")).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a machine the sandbox image is not built for is reported, without blocking", async () => {
    expect(architectureItem("arm64", "arm64")).toBeNull();
    const item = architectureItem("arm64", "x64");
    expect(() => parsePendingItem(JSON.stringify(item))).not.toThrow();
    expect([item?.id, item?.blocking]).toEqual(["platform:arch", false]);
    expect(item?.title).toContain("pins arm64 binaries and this machine is x64");

    const home = mkdtempSync(join(tmpdir(), "omnipatrol-arch-"));
    try {
      const { configPath, secretsPath } = makeTempConfig(home, { harnesses: ["claude"], githubRepo: false });
      const fake = fakeInstaller(ROOT, home, () => ({ code: 0 }));
      const on = (arch: string) => pendingItems(fake.at, { arch, configPath, secretsPath, env: {} });
      expect((await on("x64")).map((entry) => entry.id)).toContain("platform:arch");
      expect((await on("arm64")).map((entry) => entry.id)).not.toContain("platform:arch");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
