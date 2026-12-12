/**
 * `scripts/install.ts <verb>`: the four steps of an installation, and the read-only check.
 *
 *   install server        the sandbox image and the gateway configuration (no sudo)
 *   install gateway       the OpenShell gateway daemon (asks for the administrator)
 *   install credentials   one provider per harness, and one real turn to prove it
 *   install patrol        the GitHub App, the Project token and the configuration of the bridge
 *   doctor                PASS, WARN or FAIL per item; exit 1 on a FAIL
 *
 * `--dry-run` prints every command instead of running it. Secrets are typed into the terminal, never passed as an
 * argument, and land only in a private file.
 */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { credentials } from "./install/credentials.ts";
import { doctor } from "./install/doctor.ts";
import { imageOf, installer } from "./install/exec.ts";
import { gateway } from "./install/gateway.ts";
import { patrol } from "./install/patrol.ts";
import { server } from "./install/server.ts";

const USAGE =
  "usage: install <server|gateway|credentials|patrol> | doctor [--dry-run] [--probe] | install credentials <name|github OWNER>";

export async function main(argv: readonly string[]): Promise<number> {
  const dryRun = argv.includes("--dry-run");
  const probe = argv.includes("--probe");
  // `install credentials github OWNER` names the step and its argument; the rest take one word.
  const [command = "", step = "", extra = ""] = argv.filter((item) => !item.startsWith("--"));
  const at = installer(resolve(import.meta.dir, ".."), homedir(), dryRun);
  try {
    if (command === "install" && step === "server") {
      await server(at, imageOf(at.root));
      return 0;
    }
    if (command === "install" && step === "gateway") {
      await gateway(at);
      return 0;
    }
    if (command === "install" && step === "credentials") {
      await credentials(at, imageOf(at.root), extra);
      return 0;
    }
    if (command === "install" && step === "patrol") {
      await patrol(at);
      return 0;
    }
    if (command === "doctor") return doctor(at, probe);
  } catch (error) {
    // The steps say what went wrong; the code only has to report the failure.
    if (error instanceof Error && error.message !== "") return 1;
    throw error;
  }
  process.stderr.write(`${USAGE}\n`);
  return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
