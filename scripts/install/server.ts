/**
 * `install server`: the sandbox image and the gateway configuration, as the account that runs the bridge. It also keeps
 * the prepared rootfs of past image versions down to the newest ones, and only while no sandbox is running.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { architectureOf, type Installer } from "./exec.ts";
import { gatewayConfig, renderedConfig, withStagedConfig } from "./gateway.ts";
import { bytesOf, keepNewestPrepared, sandboxState } from "./platform/images.ts";
import { containerRuntime, engineAnswers, retirePackageGateway } from "./platform/index.ts";

export async function server(at: Installer, image: string): Promise<void> {
  at.say("\n== The package manager's gateway service");
  const retired = await retirePackageGateway(at);
  at.say(retired === "retired" ? "  retired" : retired === "absent" ? "  already unloaded" : "  none on this platform");

  at.say(`\n== Image ${image}`);
  // The image pins arm64 binaries (Grok and Antigravity ship as ELFs): a machine of another architecture fails here,
  // with a sentence, instead of at the first turn inside a sandbox.
  const architecture = architectureOf(at.root);
  if (architecture !== process.arch)
    at.fail(`the image pins ${architecture} binaries and this machine is ${process.arch}`);
  const runtime = containerRuntime(at);
  if ((await engineAnswers(at, runtime)).code !== 0) at.fail("the container runtime is not running");
  await runtime.build(image, join(at.root, "deployment/host-image"));

  at.say("\n== Gateway configuration");
  const rendered = renderedConfig(at.root);
  const preflight = await withStagedConfig(rendered, (path) =>
    at.run(["openshell-gateway", "config", "preflight", "--path", path]),
  );
  if (preflight.code !== 0) at.fail("the gateway configuration does not pass preflight");
  if (at.dryRun) at.say(`  [dry-run] would write ${gatewayConfig()}`);
  else await withStagedConfig(rendered, async (path) => at.putFile(path, gatewayConfig()));

  at.say("\n== Sandboxes in use");
  // In a dry run nothing runs, so nothing can be in the way: the plan says what it would check.
  if (at.dryRun) at.say("  plan: check that no sandbox is running before touching the images");
  else if ((await at.run(["pgrep", "-f", "--", "--internal-run-vm"])).code === 0)
    at.say("  WARNING: a sandbox is running; `install gateway` refuses while it is");
  else at.say("  none");

  const state = sandboxState();
  at.say(`\n== Prepared sandbox images (${state.prepared ?? "none on this platform"})`);
  const { removed, kept } = await keepNewestPrepared(at, state);
  at.say(`  kept ${kept.length}, removed ${removed.length}`);
  if (state.driver !== null) at.say(`  the folder holds ${Math.round(bytesOf(state.driver) / 1024 ** 2)} MiB`);

  if (!existsSync(gatewayConfig()) && !at.dryRun) return;
  at.say(
    "\nNext: `bun scripts/install.ts install gateway` as the administrator, then `bun scripts/install.ts doctor`.",
  );
}
