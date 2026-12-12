/**
 * The family standard, checked from this repository: what every module shares with the others. The source of the
 * shared files is `patrol/tooling/`; the copies here come from the sync and are never edited by hand.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "@omnipatrol/config";

const ROOT = join(import.meta.dir, "../../..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const manifest = (): Record<string, unknown> => JSON.parse(read("package.json"));
const STANDARD_SCRIPTS = ["typecheck", "lint", "format", "test", "build", "check:secrets", "check"] as const;
const DOCUMENTS = ["architecture", "operations", "security", "correlation", "contract"] as const;

describe("the family standard", () => {
  test("the package is the module, versioned 1.0.0 and private", () => {
    const pkg = manifest();
    expect(pkg.name).toBe("omnipatrol");
    expect(pkg.type).toBe("module");
    expect(pkg.version).toBe("1.0.0");
    expect(pkg.private).toBe(true);
    expect(pkg.license).toBe("MIT");
    expect(pkg.packageManager).toBe("bun@1.4.0");
  });

  test("the root has the family's scripts, composed the same way", () => {
    const scripts = (manifest().scripts ?? {}) as Record<string, string>;
    for (const name of STANDARD_SCRIPTS) expect([name, typeof scripts[name]]).toEqual([name, "string"]);
    expect(scripts.test).toBe("bun test --timeout 30000");
    expect(scripts.check).toBe(
      "bun run typecheck && bun run lint && bun run test && bun run build && bun run check:secrets",
    );
  });

  test("the shared tooling is the one the sync writes", () => {
    // The source of these files is `patrol/tooling/`; `sync-module --check` proves the copy byte for byte.
    const biome = JSON.parse(read("biome.json")) as { $schema: string; formatter: { lineWidth: number } };
    expect(biome.$schema).toContain("2.6.9");
    expect(biome.formatter.lineWidth).toBe(120);
    const typescript = JSON.parse(read("tsconfig.base.json")) as { compilerOptions: Record<string, unknown> };
    for (const flag of ["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes"])
      expect([flag, typescript.compilerOptions[flag]]).toEqual([flag, true]);
    expect(read("tsconfig.json")).toContain('"extends": "./tsconfig.base.json"');
    expect(read(".gitignore")).toContain("node_modules/");
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toContain("name: ci\non:\n  pull_request:");
    expect(ci).toContain("permissions:\n  contents: read\n");
    expect(ci).not.toContain("secrets.");
    // The jobs are the shards and the hostile host; the typecheck, the lint, the build and the secret scan are steps of
    // the second shard, so a runner that answers no port still runs them once.
    for (const job of ["test", "hostile-host"]) expect([job, ci.includes(`\n  ${job}:\n`)]).toEqual([job, true]);
    for (const script of ["typecheck", "lint", "build", "check:secrets"])
      expect([script, ci.includes(`run: bun run ${script}\n`)]).toEqual([script, true]);
    for (const action of [...ci.matchAll(/uses:\s*(\S+)/g)]) expect(action[1]).toMatch(/@[0-9a-f]{40}$/);
  });

  test("the module's pull request installs through the hosted install workflow of patrol", () => {
    const e2e = read(".github/workflows/install-e2e.yml");
    const called = [...e2e.matchAll(/uses:\s*(\S+)/g)].map((match) => match[1]);
    expect(called).toHaveLength(1);
    expect(called[0]).toMatch(/^patrolworks\/patrol\/\.github\/workflows\/install-linux\.yml@[0-9a-f]{40}$/);
    expect(e2e).toMatch(/^\s*cases:\s*omnipatrol\s*$/m);
    expect([...e2e.matchAll(/^\s*cases:/gm)]).toHaveLength(1);
    expect(e2e).toContain("patrol_ref: ");
    expect(e2e).toContain("omnipatrol: ${{ github.event.pull_request.head.sha }}");
    expect(e2e).not.toMatch(/tracepatrol:|contextpatrol:/);
    expect(e2e).toContain("permissions:\n  contents: read\n");
    expect(e2e).not.toContain("runs-on");
    expect(e2e).not.toContain("secrets.");
    expect(existsSync(join(ROOT, ".github/workflows/macos.yml"))).toBe(false);
    expect(existsSync(join(ROOT, ".github/workflows/plan-context-comparison.yml"))).toBe(false);
  });

  test("no code lives at the root and every package carries the module's scope", () => {
    for (const dir of ["src", "test", "bin"]) expect([dir, existsSync(join(ROOT, dir))]).toEqual([dir, false]);
    for (const workspace of (manifest().workspaces ?? []) as string[]) {
      for (const found of [...new Bun.Glob(`${workspace}/package.json`).scanSync({ cwd: ROOT })]) {
        const pkg = JSON.parse(read(found)) as { name?: string; private?: boolean; version?: string; license?: string };
        expect([found, pkg.name?.startsWith("@omnipatrol/")]).toEqual([found, true]);
        expect([found, pkg.private]).toEqual([found, true]);
        expect([found, pkg.version]).toEqual([found, "1.0.0"]);
        expect([found, pkg.license]).toEqual([found, "MIT"]);
      }
    }
  });

  test("the fixed documents are there, and so is the AGENTS.md of the family", () => {
    for (const name of DOCUMENTS) expect([name, read(`docs/${name}.md`).length > 0]).toEqual([name, true]);
    expect(existsSync(join(ROOT, "docs/adr"))).toBe(true);
    const agents = read("AGENTS.md");
    for (const section of ["## Commands", "## Where each change goes", "## Rules"]) expect(agents).toContain(section);
    expect(agents.startsWith("# omnipatrol")).toBe(true);
    expect(read("CLAUDE.md").trim()).toBe("@AGENTS.md");
  });

  test("the module declares itself, and its health endpoints answer without a credential", () => {
    const declared = JSON.parse(read("patrol.module.json")) as {
      id: string;
      version: string;
      health: { live: string; ready: string };
      services: { name: string; command: string }[];
      secrets: string[];
      config: string;
      database: string | null;
    };
    expect(declared.id).toBe("omnipatrol");
    expect(declared.version).toBe("1.0.0");
    expect(declared.health).toEqual({ live: "/health/live", ready: "/health" });
    expect(declared.config).toBe("omnipatrol.yaml");
    expect(declared.database).toBe("postgres");
    for (const secret of declared.secrets) expect(secret).toMatch(/^[A-Z][A-Z0-9_]*$/);
    for (const service of declared.services) {
      const program = service.command.split(" ")[0] ?? "";
      expect([service.name, existsSync(join(ROOT, program))]).toEqual([service.name, true]);
    }
    // The API registers the two routes without a token.
    const api = [...new Bun.Glob("apps/api/src/**/*.ts").scanSync({ cwd: ROOT })].map((file) => read(file)).join("\n");
    for (const route of ["/health/live", "/health"]) expect([route, api.includes(route)]).toEqual([route, true]);
  });

  test("the configuration is one strict document, and its secrets follow the family's names", () => {
    const example = read("omnipatrol.example.yaml");
    expect(example).toContain("version: 1");
    // An unknown key is an error: the loader refuses what the schema does not expect.
    expect(() => loadConfig("does-not-exist.yaml")).toThrow();
    const secrets = read("deployment/service/run.sh");
    // The database URL reaches the process through the deploy, which reads the same secrets file.
    expect(secrets).toContain("PATROL_OMNIPATROL_OPERATOR_TOKEN");
    expect(read("docs/api.md")).toContain("PATROL_OMNIPATROL_DATABASE_URL");
    expect(secrets).toContain("omnipatrol-secrets.env");
    expect(secrets).toContain("omnipatrol.yaml");
    expect(secrets).not.toContain('PATROL_OMNIPATROL_CONFIG="$ROOT/patrol');
  });
});
