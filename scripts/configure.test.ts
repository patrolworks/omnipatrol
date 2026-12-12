import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "@omnipatrol/config";
import { configure } from "./configure.ts";

const ROOT = resolve(import.meta.dir, "..");
const fixtureRaw = readFileSync(join(ROOT, "contract/config/fixtures/omnipatrol.input.json"), "utf8");
const fixtureInput = JSON.parse(fixtureRaw) as Record<string, unknown>;
const expectedYaml = readFileSync(join(import.meta.dir, "configure.expected.yaml"), "utf8");

describe("configure", () => {
  test("produces the exact expected omnipatrol.yaml for the contract fixture deterministically", () => {
    const first = configure(fixtureInput, ROOT);
    const second = configure(fixtureInput, ROOT);
    expect(first).toBe(expectedYaml);
    expect(second).toBe(first);

    const dir = mkdtempSync(join(tmpdir(), "omnipatrol-cfg-"));
    try {
      const configPath = join(dir, "omnipatrol.yaml");
      writeFileSync(configPath, first, { mode: 0o600 });
      const loaded = loadConfig(configPath, {}, ROOT);
      expect(loaded.instance).toBe("example-host");
      expect(loaded.runtime.state_dir).toBe("/home/example/.patrol");
      expect(loaded.github.project).toEqual({ owner: "acme", number: 1, stage_field: "Status" });
      expect(loaded.repositories).toEqual(["acme/api", "acme/web"]);
      expect(loaded.tracepatrol?.secret_env).toBe("PATROL_OMNIPATROL_TRACEPATROL_TOKEN");
      expect(loaded.contextpatrol?.repositories).toEqual(["acme/api", "acme/web"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("omits github, tracepatrol and contextpatrol when absent from input", () => {
    const minimal = {
      ...fixtureInput,
      github: { owner: "acme", app_login: null, project: null },
      integrations: {},
    };
    const yaml = configure(minimal, ROOT);
    const dir = mkdtempSync(join(tmpdir(), "omnipatrol-min-"));
    try {
      const configPath = join(dir, "omnipatrol.yaml");
      writeFileSync(configPath, yaml, { mode: 0o600 });
      const loaded = loadConfig(configPath, {}, ROOT);
      expect(loaded.github.project).toBeUndefined();
      expect(loaded.tracepatrol).toBeNull();
      expect(loaded.contextpatrol).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("applies valid workflows, open_code_review, codex_review and repository settings", () => {
    const input = {
      ...fixtureInput,
      settings: {
        open_code_review: { command: "ocr" },
        codex_review: { bot_login: "custom-codex[bot]" },
        repositories: {
          "acme/web": {
            review: ["open-code-review"],
            improve: {
              agent: "patrol-workflow:developer",
              harness: "claude",
              model: "claude-opus-5-5",
              effort: "high",
            },
            backend: { kind: "local", path: "./plugins/patrol-workflow", branch: "main", checks: { ok: ["true"] } },
          },
        },
        workflows: {
          solo: {
            default: true,
            stages: {
              Spec: {
                candidates: [{ agent: "patrol-workflow:analyst", harness: "claude", model: "claude-opus-5-5" }],
                reviewer: { agent: "patrol-workflow:spec-reviewer", harness: "codex", model: "gpt-6.2-sol" },
                rubric: "rubrics/spec.yaml",
              },
              Plan: {
                candidates: [{ agent: "patrol-workflow:architect", harness: "claude", model: "claude-opus-5-5" }],
                reviewer: { agent: "patrol-workflow:architecture-reviewer", harness: "codex", model: "gpt-6.2-sol" },
                rubric: "rubrics/plan.yaml",
              },
              Build: {
                candidates: [{ agent: "patrol-workflow:developer", harness: "claude", model: "claude-opus-5-5" }],
                reviewer: { agent: "patrol-workflow:code-reviewer", harness: "codex", model: "gpt-6.2-sol" },
                rubric: "rubrics/build.yaml",
              },
            },
          },
        },
      },
    };
    const yaml = configure(input, ROOT);
    const dir = mkdtempSync(join(tmpdir(), "omnipatrol-set-"));
    try {
      const configPath = join(dir, "omnipatrol.yaml");
      writeFileSync(configPath, yaml, { mode: 0o600 });
      const loaded = loadConfig(configPath, {}, ROOT);
      expect(loaded.defaultWorkflow).toBe("solo");
      expect(loaded.openCodeReview?.command).toBe("ocr");
      expect(loaded.codexReview.bot_login).toBe("custom-codex[bot]");
      expect(loaded.reviewProviders("acme/web")).toEqual(["open-code-review"]);
      expect(loaded.improve("acme/web")?.harness).toBe("claude");
      expect(loaded.backend("acme/web").kind).toBe("local");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects unknown keys and invalid settings naming modules.omnipatrol key paths", () => {
    expect(() => configure({ ...fixtureInput, settings: { bogus: 1 } }, ROOT)).toThrow(
      "modules.omnipatrol.bogus: unknown key",
    );
    expect(() =>
      configure({ ...fixtureInput, settings: { repositories: { "acme/web": { extra: true } } } }, ROOT),
    ).toThrow("modules.omnipatrol.repositories.acme/web.extra: unknown key");
    expect(() =>
      configure({ ...fixtureInput, settings: { repositories: { "acme/ghost": { review: [] } } } }, ROOT),
    ).toThrow("modules.omnipatrol.repositories.acme/ghost: repository is not configured in repositories");
    expect(() => configure({ ...fixtureInput, settings: { workflows: { x: { bogus: 1 } } } }, ROOT)).toThrow(
      /modules\.omnipatrol\.workflows\.x/,
    );
  });

  test("CLI reads stdin and prints YAML on stdout, or a single-line error on stderr", () => {
    const ok = Bun.spawnSync([process.execPath, join(ROOT, "scripts/configure.ts")], {
      stdin: Buffer.from(fixtureRaw),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString()).toBe(expectedYaml);

    const bad = Bun.spawnSync([process.execPath, join(ROOT, "scripts/configure.ts")], {
      stdin: Buffer.from(JSON.stringify({ ...fixtureInput, settings: { bogus: 1 } })),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(bad.exitCode).not.toBe(0);
    const errLines = bad.stderr.toString().trim().split("\n");
    expect(errLines).toHaveLength(1);
    expect(errLines[0]).toContain("modules.omnipatrol.bogus: unknown key");
  });
});
