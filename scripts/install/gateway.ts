/**
 * `install gateway`: the shared OpenShell gateway as a service of the machine, described as one unit and installed by the
 * platform's own manager. The unit runs as the account that owns the state, and `--dry-run` prints the plan only.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { Installer } from "./exec.ts";
import { renderForMachine } from "./exec.ts";
import { engineEnv, serviceManager, type Unit } from "./platform/index.ts";

const NAME = "com.openshell.gateway";

/** The gateway's binary as this machine installs it, so no unit carries a package manager's prefix. */
export async function gatewayProgram(at: Installer): Promise<string> {
  const found = await at.run(["sh", "-c", "command -v openshell-gateway"]);
  const path = found.out.trim();
  // A dry run asks nothing of the machine: the plan says the name, and the install finds the absolute path.
  if (at.dryRun && path === "") return "openshell-gateway";
  if (found.code !== 0 || path === "") at.fail("openshell-gateway is not on the PATH of this machine");
  return path;
}

/** The daemon this installation runs: its own configuration, its own state and logs, as the account that owns them. */
export function gatewayUnit(program: string, home = homedir(), user = userInfo().username): Unit {
  const state = join(home, ".local/state/openshell");
  return {
    name: NAME,
    description: "the OpenShell gateway the Patrol runs its sandboxes in",
    program,
    args: ["--config", gatewayConfig(home)],
    env: {
      HOME: home,
      USER: user,
      PATH: [...new Set([dirname(program), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":"),
      OPENSHELL_LOCAL_TLS_DIR: join(state, "tls"),
      ...engineEnv(),
    },
    user,
    workdir: home,
    logs: { out: join(state, "gateway.log"), err: join(state, "gateway.err") },
    runAtLoad: true,
    keepAlive: true,
  };
}

export async function gateway(at: Installer): Promise<void> {
  const manager = serviceManager();
  const rendered = manager.render(gatewayUnit(await gatewayProgram(at)));
  at.say(`\n== ${NAME}`);

  if (at.dryRun) {
    at.say(`  plan: the unit goes to ${rendered.path}`);
    for (const line of rendered.content.split("\n")) at.say(`    ${line}`);
    at.say(`  plan: validate it, then install and start it as the administrator`);
    at.say(`  plan: the configuration is ${gatewayConfig()}`);
    return;
  }

  // A gateway restarted while a sandbox runs would cut that turn: the installer refuses instead.
  const live = await at.run(["pgrep", "-f", "--", "--internal-run-vm"]);
  if (live.code === 0) at.fail("a sandbox is running; stop it before restarting the gateway");
  await manager.validate(at, rendered);
  at.say("  this needs the administrator password; answer the prompt from your terminal");
  await at.must(["sudo", "-v"], "the administrator did not authenticate");
  await manager.install(at, rendered);
  at.say(`  ${NAME} is up`);
}

/**
 * The gateway's configuration, which `install server` writes from the repository's template. Both steps agree on where
 * it lives, and the unit points at it.
 */
export const gatewayConfig = (home = homedir()): string => join(home, ".config/openshell/gateway-server.toml");

/** The template rendered for this account: the file in the repository carries placeholders, never a home. */
export function renderedConfig(root: string, home = homedir(), user = userInfo().username): string {
  return renderForMachine(readFileSync(join(root, "deployment/openshell/gateway-server.toml"), "utf8"), home, user);
}

/** Where a rendered file waits for the gateway CLI's preflight, which reads a path. */
export async function withStagedConfig<T>(text: string, run: (path: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "omnipatrol-config-"));
  const file = join(dir, "gateway-server.toml");
  try {
    writeFileSync(file, text);
    return await run(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
