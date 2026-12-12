/** `install patrol`: the GitHub App and the Project token of the bridge, and the first configuration. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Installer } from "./exec.ts";

const SECRETS = "omnipatrol-secrets.env";
const CONFIG = "omnipatrol.yaml";
const EXAMPLE = "omnipatrol.example.yaml";

export async function patrol(at: Installer): Promise<void> {
  const secrets = join(at.configDir, SECRETS);
  await appStep(at, secrets);
  await tokenStep(at, secrets);
  await configStep(at);
}

/** The App is created from the machine's browser by `packages/host/src/setup`, which writes the key and the secrets. */
async function appStep(at: Installer, secrets: string): Promise<void> {
  at.say("\n== GitHub App");
  at.say("  The App is created from this machine's browser; the key and the secrets are written by the setup command.");
  const owner = at.ask("Owner of the App and of the repositories", {
    fallback: process.env.PATROL_OWNER ?? "YOUR-OWNER",
  });
  if (!/^[A-Za-z0-9-]+$/.test(owner)) at.fail("an owner takes letters, digits and -");
  await at.must(["bun", "install", "--frozen-lockfile"], "the dependencies were not installed");
  await at.must([join(at.root, "packages/host/src/setup/github-app.ts"), owner], "the App was not created");
  if (!existsSync(secrets)) at.say(`  ${secrets} is written by the deploy's first install`);
}

/** The Project token is optional: only a configuration with `github.project` reads it. */
async function tokenStep(at: Installer, secrets: string): Promise<void> {
  at.say("\n== Project token (only with `github.project` in the configuration)");
  const token = at.ask("classic token with only the project scope (Enter to skip)", { secret: true });
  if (token === "") {
    at.say("  skipped: no GitHub Project");
    return;
  }
  at.putSecret(secrets, "PATROL_OMNIPATROL_PROJECT_TOKEN", token);
}

async function configStep(at: Installer): Promise<void> {
  at.say("\n== Configuration");
  const path = join(at.root, CONFIG);
  if (!existsSync(path)) {
    if (at.dryRun) at.say(`  [dry-run] install -m 600 ${join(at.root, EXAMPLE)} ${path}`);
    else {
      await at.must(["install", "-m", "600", join(at.root, EXAMPLE), path], "the configuration was not written");
      at.fail(`created ${path} from the example: edit it and run the doctor`);
    }
  }
  await at.must(["bun", "install", "--frozen-lockfile"], "the dependencies were not installed");
  await at.must([join(at.root, "deployment/service/run.sh"), "doctor"], "the doctor failed");
  at.say(`\nSecrets: ${join(homedir(), ".config/patrol")}/${SECRETS}`);
}
