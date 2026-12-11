/**
 * `doctor`: a read-only check of the installation, one line per item, `PASS`, `WARN` or `FAIL`. It answers 1 when
 * something fails and never changes the machine.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { secretsFor } from "../secrets.ts";
import { HARNESS_PROVIDER, requiredRequirements } from "./credentials.ts";
import { type Installer, imageOf } from "./exec.ts";
import { gatewayConfig } from "./gateway.ts";
import { bytesOf, KEEP_PREPARED, STATE_LIMIT_BYTES, sandboxState } from "./platform/images.ts";
import { containerRuntime, engineAnswers, imagePresent, serviceManager } from "./platform/index.ts";

const PROVIDERS = ["patrol-claude", "patrol-codex", "patrol-ollama", "patrol-opencode-go", "patrol-github"];

export type DoctorOptions = {
  configPath?: string;
  secretsPath?: string;
};

export async function doctor(at: Installer, probe = false, options: DoctorOptions = {}): Promise<number> {
  let failures = 0;
  const pass = (what: string) => at.say(`PASS  ${what}`);
  const bad = (what: string) => {
    failures += 1;
    at.say(`FAIL  ${what}`);
  };
  const warn = (what: string) => at.say(`WARN  ${what}`);
  const check = async (what: string, argv: readonly string[], pattern?: RegExp): Promise<void> => {
    const result = await at.run(argv);
    if (result.code !== 0) return bad(what);
    if (pattern && !pattern.test(result.out)) return bad(what);
    pass(what);
  };

  const manager = serviceManager();
  const runtime = containerRuntime(at);
  const image = imageOf(at.root);

  await check("the gateway answers", ["openshell", "status"], /Connected/);
  await check("the gateway speaks mTLS", ["openshell", "status"], /mTLS/);
  await check(
    "the gateway listens on the loopback",
    ["lsof", "-nP", "-iTCP:17670", "-sTCP:LISTEN"],
    /127\.0\.0\.1:17670/,
  );
  if ((await engineAnswers(at, runtime)).code === 0) pass("the container runtime answers");
  else bad("the container runtime answers");
  if (await imagePresent(at, runtime, image)) pass("the image is here");
  else bad("the image is here");
  const service = await manager.status(at, "com.openshell.gateway");
  if (service === "running") pass("the gateway service runs");
  else if (service === "installed") warn("the gateway service is installed but not running");
  else bad("the gateway service is not installed");
  if (existsSync(gatewayConfig())) pass("the gateway configuration is here");
  else bad("the gateway configuration is here");

  const config = options.configPath ?? process.env.PATROL_OMNIPATROL_CONFIG ?? join(at.configDir, "omnipatrol.yaml");
  const secrets =
    options.secretsPath ?? process.env.PATROL_OMNIPATROL_SECRETS ?? join(at.configDir, "omnipatrol-secrets.env");
  let providers: readonly string[] = PROVIDERS;
  if (existsSync(config)) {
    const reqs = requiredRequirements(config, at.root);
    providers = [...reqs.harnesses.map((harness) => HARNESS_PROVIDER[harness]), ...reqs.githubProviders];
  }

  for (const provider of providers) {
    const found = await at.run(["openshell", "provider", "get", provider]);
    if (found.code === 0) pass(`provider ${provider}`);
    else warn(`provider ${provider} is missing (install credentials)`);
  }
  const sandboxes = await at.run(["openshell", "sandbox", "list"]);
  const broken = sandboxes.out
    .split("\n")
    .filter((line) => line.trimEnd().endsWith("Error"))
    .map((line) => line.trim().split(/\s+/)[0] ?? "");
  if (broken.length === 0) pass("no sandbox is in Error");
  else warn(`sandboxes in Error: ${broken.join(" ")}`);

  await check("the configuration is there", ["test", "-f", config]);
  await check("the secrets are there", ["test", "-f", secrets]);
  if (existsSync(secrets)) {
    // The deploy pairs the two credentials the shell presents; a value is never printed, only whether the name is there.
    try {
      const paired = secretsFor(secrets, {
        names: ["PATROL_OMNIPATROL_READ_TOKEN", "PATROL_OMNIPATROL_OPERATOR_TOKEN"],
      }).length;
      if (paired === 2) pass("the credentials the shell presents are paired");
      else warn("the credentials the shell presents are not paired (run `deploy.sh install omnipatrol`)");
    } catch (error) {
      bad(`the secrets file is refused: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const state = sandboxState();
  if (state.driver !== null) {
    const bytes = bytesOf(state.driver);
    const gib = (bytes / 1024 ** 3).toFixed(1);
    if (bytes > STATE_LIMIT_BYTES)
      warn(
        `the sandbox state holds ${gib} GiB (over ${STATE_LIMIT_BYTES / 1024 ** 3} GiB): ` +
          "`bun scripts/install.ts install server` keeps the newest " +
          `${KEEP_PREPARED} prepared images`,
      );
    else pass(`the sandbox state holds ${gib} GiB`);
  }

  if (probe) {
    at.say("  the probe creates one sandbox, runs one turn and deletes it: it spends a few tokens");
    await check(
      "a sandbox boots and answers",
      [
        "openshell",
        "sandbox",
        "create",
        "--name",
        `patrol-doctor-${process.pid}`,
        "--no-keep",
        "--no-tty",
        "--no-auto-providers",
        "--from",
        image,
        "--",
        "bash",
        "-lc",
        "echo ok",
      ],
      /ok/,
    );
  }
  at.say(`FAILs: ${failures}`);
  return failures === 0 ? 0 : 1;
}
