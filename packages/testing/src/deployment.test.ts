/** Deployment artifacts: the sandbox image, its policy, `patrol-run` and the launchd wrapper. */

import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

const ROOT = join(import.meta.dir, "../../..");
const IMAGE = join(ROOT, "deployment/host-image");
const lock = parse(readFileSync(join(ROOT, "deployment/versions.lock.yaml"), "utf8")) as {
  image_base: string;
  harness: Record<string, string>;
  toolchain: Record<string, string>;
};
const dockerfile = readFileSync(join(IMAGE, "Dockerfile"), "utf8");

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function run(argv: string[], env: Record<string, string | undefined>) {
  const result = Bun.spawnSync(argv, { env: env as Record<string, string>, stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

describe("sandbox image", () => {
  test("is built from the locked base and pins the locked harness versions", () => {
    expect(dockerfile).toContain(`FROM ${lock.image_base}`);
    const argLine = dockerfile.split("\n").find((line) => line.startsWith("ARG ")) ?? "";
    const args = Object.fromEntries([...argLine.matchAll(/(\w+)=([\d.]+)/g)].map((m) => [m[1]?.toLowerCase(), m[2]]));
    expect(args).toEqual(lock.harness);
  });

  test("pins the locked toolchain", () => {
    expect(dockerfile).toContain(`oven/bun:${lock.toolchain.bun}-slim`);
    expect(dockerfile).toContain(`astral-sh/uv:${lock.toolchain.uv} `);
    expect(dockerfile.split(lock.toolchain.python ?? "-").length - 1).toBe(2);
  });

  test("the locked lint tool is already in the sandbox user's uv cache", () => {
    // OpenShell does not pass the image's ENV into the sandbox, and `uvx` writes where it finds a tool: only the
    // cache in the user's writable home works with no registry and no variables.
    expect(dockerfile).toContain(`su sandbox -c 'HOME=/sandbox uvx ruff@${lock.toolchain.ruff} --version'`);
    expect(dockerfile).not.toContain("UV_TOOL_DIR");
  });

  test("the policy lets the sandbox read where the image installs Python", () => {
    // `python3` is a link into this directory: unreadable, every run of it is "Permission denied".
    const installed = dockerfile.match(/UV_PYTHON_INSTALL_DIR=(\S+)/)?.[1] ?? "";
    expect(installed).not.toBe("");
    const policy = parse(readFileSync(join(IMAGE, "policy.yaml"), "utf8")) as {
      filesystem_policy: { read_only: string[]; read_write: string[] };
    };
    const covers = (dir: string) => installed === dir || installed.startsWith(`${dir}/`);
    expect(policy.filesystem_policy.read_only.some(covers)).toBe(true);
    expect(policy.filesystem_policy.read_write.some(covers)).toBe(false);
  });

  test("the policy opens no host port and only read-only registries for bun and uv", () => {
    const policy = parse(readFileSync(join(IMAGE, "policy.yaml"), "utf8")) as {
      network_policies: Record<
        string,
        { endpoints: { host: string; access?: string }[]; binaries?: { path: string }[] }
      >;
    };
    const hosts = new Set(Object.values(policy.network_policies).flatMap((p) => p.endpoints.map((e) => e.host)));
    expect(hosts.has("host.openshell.internal")).toBe(false);
    expect(hosts).toEqual(
      new Set([
        "api.github.com",
        "github.com",
        "models.opencode.ai",
        "registry.npmjs.org",
        "pypi.org",
        "files.pythonhosted.org",
      ]),
    );
    const registries = policy.network_policies.package_registries;
    expect(registries?.endpoints.every((e) => e.access === "read-only")).toBe(true);
    expect(new Set(registries?.binaries?.map((b) => b.path))).toEqual(
      new Set(["/usr/local/bin/bun", "/usr/local/bin/uv"]),
    );
  });

  test("the Codex auth file carries placeholders and no account id", () => {
    const home = tmp("patrol-codex-");
    const result = run(["bash", join(IMAGE, "codex-auth.sh")], {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_AUTH_ACCESS_TOKEN: "openshell:resolve:env:CODEX_AUTH_ACCESS_TOKEN",
      CODEX_AUTH_ACCOUNT_ID: "openshell:resolve:env:CODEX_AUTH_ACCOUNT_ID",
    });
    expect(result.code).toBe(0);
    const auth = JSON.parse(readFileSync(join(home, ".codex/auth.json"), "utf8")) as {
      tokens: { account_id: unknown; access_token: string };
    };
    expect(auth.tokens.account_id).toBeNull();
    expect(auth.tokens.access_token).toBe("openshell:resolve:env:CODEX_AUTH_ACCESS_TOKEN");
  });

  test("the Grok auth file carries the session marker and no refresh token", () => {
    const home = tmp("patrol-grok-");
    const marker = "openshell:resolve:env:GROK_AUTH_ACCESS_TOKEN";
    const result = run(["sh", join(IMAGE, "grok-auth.sh")], {
      PATH: process.env.PATH,
      HOME: home,
      GROK_AUTH_ACCESS_TOKEN: marker,
    });
    expect(result.code).toBe(0);
    const auth = JSON.parse(readFileSync(join(home, ".grok/auth.json"), "utf8")) as Record<
      string,
      { key: string; auth_mode: string; create_time?: string; user_id?: string; refresh_token?: string }
    >;
    const entry = auth["https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828"];
    expect(entry?.auth_mode).toBe("oidc");
    expect(entry?.key).toBe(marker);
    expect(entry?.create_time).toBe("2026-12-03T00:00:00.000000Z");
    expect(entry?.user_id).toBe("00000000-0000-0000-0000-000000000000");
    expect(entry?.refresh_token).toBeUndefined();
    expect(JSON.stringify(auth)).not.toContain("refresh_token");
    const empty = tmp("patrol-grok-empty-");
    expect(run(["sh", join(IMAGE, "grok-auth.sh")], { PATH: process.env.PATH, HOME: empty }).code).toBe(0);
    expect(() => readFileSync(join(empty, ".grok/auth.json"))).toThrow();
  });

  test("sourcing the Grok auth script does not end the login shell", () => {
    const script = join(IMAGE, "grok-auth.sh");
    const source = ["bash", "-c", '. "$1"; echo CONTINUED', "bash", script] as const;
    const absent = run([...source], { PATH: process.env.PATH, HOME: tmp("patrol-grok-src-") });
    expect(absent.code).toBe(0);
    expect(absent.stdout).toContain("CONTINUED");
    const home = tmp("patrol-grok-src-");
    mkdirSync(join(home, ".grok"));
    writeFileSync(join(home, ".grok/auth.json"), "keep\n");
    const kept = run([...source], {
      PATH: process.env.PATH,
      HOME: home,
      GROK_AUTH_ACCESS_TOKEN: "openshell:resolve:env:GROK_AUTH_ACCESS_TOKEN",
    });
    expect(kept.code).toBe(0);
    expect(kept.stdout).toContain("CONTINUED");
    expect(readFileSync(join(home, ".grok/auth.json"), "utf8")).toBe("keep\n");
  });

  test("the image wrapper is the grok on PATH and the ELF is in libexec", () => {
    expect(dockerfile).toContain("mv /usr/local/bin/grok /usr/local/libexec/grok");
    expect(dockerfile).toContain("COPY grok-auth.sh /usr/local/bin/grok-auth");
    expect(readFileSync(join(IMAGE, "grok-wrap.sh"), "utf8")).toContain("unset XAI_API_KEY");
  });

  test("the Antigravity auth file carries the session marker and no refresh token", () => {
    const home = tmp("patrol-agy-");
    const marker = "openshell:resolve:env:AGY_AUTH_ACCESS_TOKEN";
    const result = run(["sh", join(IMAGE, "agy-auth.sh")], {
      PATH: process.env.PATH,
      HOME: home,
      AGY_AUTH_ACCESS_TOKEN: marker,
    });
    expect(result.code).toBe(0);
    const auth = JSON.parse(readFileSync(join(home, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")) as {
      auth_method: string;
      id_token_email?: string;
      token: { access_token: string; token_type: string; expiry: string; refresh_token?: string };
    };
    expect(auth.auth_method).toBe("consumer");
    expect(auth.id_token_email).toBeUndefined();
    expect(auth.token.access_token).toBe(marker);
    expect(auth.token.token_type).toBe("Bearer");
    expect(auth.token.expiry).toBe("2099-01-01T00:00:00.000Z");
    expect(auth.token.refresh_token).toBeUndefined();
    expect(JSON.stringify(auth)).not.toContain("refresh_token");
    const empty = tmp("patrol-agy-empty-");
    expect(run(["sh", join(IMAGE, "agy-auth.sh")], { PATH: process.env.PATH, HOME: empty }).code).toBe(0);
    expect(() => readFileSync(join(empty, ".gemini/antigravity-cli/antigravity-oauth-token"))).toThrow();
  });

  test("sourcing the Antigravity auth script does not end the login shell", () => {
    const script = join(IMAGE, "agy-auth.sh");
    const source = ["bash", "-c", '. "$1"; echo CONTINUED', "bash", script] as const;
    const absent = run([...source], { PATH: process.env.PATH, HOME: tmp("patrol-agy-src-") });
    expect(absent.code).toBe(0);
    expect(absent.stdout).toContain("CONTINUED");
    const home = tmp("patrol-agy-src-");
    mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true });
    writeFileSync(join(home, ".gemini/antigravity-cli/antigravity-oauth-token"), "keep\n");
    const kept = run([...source], {
      PATH: process.env.PATH,
      HOME: home,
      AGY_AUTH_ACCESS_TOKEN: "openshell:resolve:env:AGY_AUTH_ACCESS_TOKEN",
    });
    expect(kept.code).toBe(0);
    expect(kept.stdout).toContain("CONTINUED");
    expect(readFileSync(join(home, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")).toBe("keep\n");
  });

  test("the image wrapper is the agy on PATH and the ELF is in libexec", () => {
    expect(dockerfile).toContain("mv /usr/local/bin/agy /usr/local/libexec/agy");
    expect(dockerfile).toContain("COPY agy-auth.sh /usr/local/bin/agy-auth");
    expect(dockerfile).toContain(`antigravity-cli/\${AGY}-4790387785728000`);
    expect(lock.harness.agy).toBe("1.5.23");
    expect(readFileSync(join(IMAGE, "agy-wrap.sh"), "utf8")).toContain("unset GEMINI_API_KEY");
  });

  test("agy setup reads the client secret from the local binary and does not store it", () => {
    const script = readFileSync(join(ROOT, "scripts/install/credentials.ts"), "utf8");
    const profile = readFileSync(join(ROOT, "deployment/openshell/profiles/patrol-agy.yaml"), "utf8");
    expect(script).toContain("1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com");
    expect(script).toContain('"client_secret=AGY_CLIENT_SECRET"');
    expect(script).not.toContain("antigravity.google/oauth/client-metadata.json");
    expect(profile).toContain("name: client_secret");
    expect(profile).not.toContain("GOCSPX-");
    expect(script).not.toMatch(/GOCSPX-[A-Za-z0-9_-]{28}/);
  });
});

describe("patrol-run", () => {
  const patrolRun = join(IMAGE, "patrol-run");
  const gnu = Bun.which("setsid") !== null && Bun.which("timeout") !== null;

  test.skipIf(!gnu)("records the exit code and the timeout (runs in the image)", () => {
    const dir = tmp("patrol-run-");
    const env = { ...process.env, PATROL_RUN_DIR: dir };
    expect(run([patrolRun, "t1", "--", "sh", "-c", "echo '{}'; exit 3"], env).code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "t1/state.json"), "utf8")).exit_code).toBe(3);
    expect(run([patrolRun, "t2", "--", "sleep", "5"], { ...env, PATROL_DEADLINE_SECONDS: "1" }).code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "t2/state.json"), "utf8")).timed_out).toBe(true);
  });

  test("refuses bad turn ids and a turn that already started", () => {
    const dir = tmp("patrol-run-");
    const env = { ...process.env, PATROL_RUN_DIR: dir };
    expect(run([patrolRun, "a;b", "--", "true"], env).code).toBe(2);
    mkdirSync(join(dir, "t1"));
    writeFileSync(join(dir, "t1/state.json"), "{}");
    expect(run([patrolRun, "t1", "--", "true"], env).code).toBe(3);
  });
});

describe("the service entry point run.sh", () => {
  function wrapper() {
    const root = tmp("patrol-svc-");
    mkdirSync(join(root, "deployment/service"), { recursive: true });
    mkdirSync(join(root, "scripts"), { recursive: true });
    // The reader is real: it is what checks the private file's mode and owner, on any platform.
    copyFileSync(join(ROOT, "scripts/secrets.ts"), join(root, "scripts/secrets.ts"));
    const script = join(root, "deployment/service/run.sh");
    writeFileSync(script, readFileSync(join(ROOT, "deployment/service/run.sh")));
    chmodSync(script, 0o755);
    // A stand-in for the service's own program: it prints what it was asked, and runs a `.ts` argument for real.
    const bun = join(root, "bun");
    writeFileSync(
      bun,
      [
        "#!/bin/sh",
        'case "$1" in',
        '  */scripts/secrets.ts) exec "$REAL_BUN" "$@" ;;',
        "esac",
        'echo BRIDGE "$1"',
        "shift",
        'echo ARGS "$@"',
        "env",
        "",
      ].join("\n"),
    );
    chmodSync(bun, 0o755);
    const secrets = join(root, "omnipatrol-secrets.env");
    return {
      root,
      go(content: string | null, mode = 0o600, args: string[] = [], env: Record<string, string> = {}) {
        if (content !== null) {
          writeFileSync(secrets, content);
          chmodSync(secrets, mode);
        }
        return run([script, ...args], {
          ...process.env,
          PATROL_OMNIPATROL_SECRETS: secrets,
          PATROL_BUN: bun,
          REAL_BUN: process.execPath,
          PATROL_OMNIPATROL_PORT: "3204",
          PATROL_OMNIPATROL_CONFIG: "",
          HOME: root,
          GH_TOKEN: "leak",
          SSH_AUTH_SOCK: "x",
          ...env,
        });
      },
    };
  }

  test("runs the TypeScript bridge with a minimal environment", () => {
    const svc = wrapper();
    const result = svc.go("# c\nPATROL_APP_ID=1\n\nPATROL_TRACEPATROL_TOKEN=a.b\n");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("/apps/bridge/src/main.ts");
    expect(result.stdout).toContain("ARGS run --config");
    expect(result.stdout).toContain("PATROL_TRACEPATROL_TOKEN=a.b");
    expect(result.stdout).not.toContain("GH_TOKEN");
    expect(result.stdout).not.toContain("SSH_AUTH_SOCK");
  });

  test("the api gets the operator token and no other secret", () => {
    const svc = wrapper();
    const result = svc.go(
      "PATROL_TRACEPATROL_TOKEN=a.b\nPATROL_CONSOLE_OPERATOR_TOKEN=ignored\nPATROL_OMNIPATROL_OPERATOR_TOKEN=op123\nPATROL_OMNIPATROL_READ_TOKEN=ro123\n",
      0o600,
      ["api"],
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("/apps/api/src/server/main.ts");
    expect(result.stdout).toContain("PATROL_OMNIPATROL_OPERATOR_TOKEN=op123");
    expect(result.stdout).toContain("PATROL_OMNIPATROL_READ_TOKEN=ro123");
    expect(result.stdout).not.toContain("PATROL_CONSOLE_OPERATOR_TOKEN");
    expect(result.stdout).not.toContain("PATROL_TRACEPATROL_TOKEN");
    expect(result.stdout).not.toContain("GH_TOKEN");
  });

  test("the api reads the address and its own database, and none of the bridge's secrets", () => {
    const svc = wrapper();
    const api = svc.go(
      "PATROL_OMNIPATROL_DATABASE_URL=postgres://u:p@127.0.0.1:5432/omnipatrol\nPATROL_TRACEPATROL_TOKEN=a.b\n",
      0o600,
      ["api"],
    );
    expect(api.code).toBe(0);
    expect(api.stdout).toContain("PATROL_OMNIPATROL_HOST=127.0.0.1");
    expect(api.stdout).toContain("PATROL_OMNIPATROL_PORT=3204");
    expect(api.stdout).toContain("PATROL_OMNIPATROL_DATABASE_URL=postgres://u:p@127.0.0.1:5432/omnipatrol");
    expect(api.stdout).not.toContain("PATROL_TRACEPATROL_TOKEN");
  });

  test("the api refuses to start without the port the deploy gives it", () => {
    const svc = wrapper();
    expect(
      svc.go("PATROL_OMNIPATROL_DATABASE_URL=postgres://u:p@127.0.0.1:5432/omnipatrol\n", 0o600, ["api"], {
        PATROL_OMNIPATROL_PORT: "",
      }).code,
    ).toBe(78);
  });

  test("the services read the configuration in the private folder, or the one named", () => {
    const svc = wrapper();
    const standard = svc.go("PATROL_OMNIPATROL_APP_ID=1\n");
    expect(standard.stdout).toContain(`ARGS run --config ${join(svc.root, ".config/patrol/omnipatrol.yaml")}`);
    const named = svc.go("PATROL_OMNIPATROL_APP_ID=1\n", 0o600, [], {
      PATROL_OMNIPATROL_CONFIG: join(svc.root, "other.yaml"),
    });
    expect(named.stdout).toContain(`ARGS run --config ${join(svc.root, "other.yaml")}`);
  });

  test("the bridge reads the secrets of the module but neither credential of the api", () => {
    const result = wrapper().go(
      "PATROL_TRACEPATROL_TOKEN=a.b\nPATROL_OMNIPATROL_OPERATOR_TOKEN=op123\nPATROL_OMNIPATROL_READ_TOKEN=ro123\n",
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("PATROL_TRACEPATROL_TOKEN=a.b");
    expect(result.stdout).not.toContain("PATROL_OMNIPATROL_OPERATOR_TOKEN");
    expect(result.stdout).not.toContain("PATROL_OMNIPATROL_READ_TOKEN");
  });

  test("the api starts without a secrets file, and then has no operator token", () => {
    const result = wrapper().go(null, 0o600, ["api"]);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("PATROL_OMNIPATROL_OPERATOR_TOKEN");
  });

  test("the api refuses a secrets file that others can read", () => {
    expect(wrapper().go("PATROL_OMNIPATROL_OPERATOR_TOKEN=op123\n", 0o644, ["api"]).code).toBe(78);
  });

  test("passes the arguments through", () => {
    expect(wrapper().go("PATROL_OMNIPATROL_APP_ID=1\n", 0o600, ["doctor"]).stdout).toContain("ARGS doctor --config");
  });

  test("prepends state_dir/bin from omnipatrol.yaml onto bridge PATH for run and doctor", () => {
    const svc = wrapper();
    const cfgPath = join(svc.root, "omnipatrol.yaml");
    writeFileSync(
      cfgPath,
      ["version: 1", "runtime:", "  instance: demo", "  state_dir: ~/custom-state", ""].join("\n"),
    );
    const runRes = svc.go("PATROL_OMNIPATROL_APP_ID=1\n", 0o600, [], { PATROL_OMNIPATROL_CONFIG: cfgPath });
    expect(runRes.code).toBe(0);
    expect(runRes.stdout).toContain(`PATH=${join(svc.root, "custom-state/bin")}:`);

    const docRes = svc.go("PATROL_OMNIPATROL_APP_ID=1\n", 0o600, ["doctor"], { PATROL_OMNIPATROL_CONFIG: cfgPath });
    expect(docRes.code).toBe(0);
    expect(docRes.stdout).toContain(`PATH=${join(svc.root, "custom-state/bin")}:`);
  });

  test("dispatches configure, pending and setup without requiring secrets.env", () => {
    const cfg = wrapper().go(null, 0o600, ["configure"]);
    expect(cfg.code).toBe(0);
    expect(cfg.stdout).toContain("/scripts/configure.ts");

    const pending = wrapper().go(null, 0o600, ["pending"]);
    expect(pending.code).toBe(0);
    expect(pending.stdout).toContain("/scripts/install/credentials.ts");
    expect(pending.stdout).toContain("ARGS --pending");

    const setup = wrapper().go(null, 0o600, ["setup"]);
    expect(setup.code).toBe(0);
    expect(setup.stdout).toContain("/scripts/install/credentials.ts");
    expect(setup.stdout).toContain("ARGS --setup");
  });

  for (const [content, mode] of [
    [null, 0],
    ["PATROL_OMNIPATROL_APP_ID=1\n", 0o644],
    ["GH_TOKEN=x\n", 0o600],
    ["PATROL_X=$(touch /tmp/pwn) y\n", 0o600],
  ] as const) {
    test(`refuses ${JSON.stringify(content)} with mode ${mode.toString(8)}`, () => {
      expect(wrapper().go(content, mode).code).toBe(78);
    });
  }
});
