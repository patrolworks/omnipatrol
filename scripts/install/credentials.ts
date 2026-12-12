/** `install credentials`: one OpenShell provider per harness; credentials go to the gateway only. */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig, loadVersions } from "@omnipatrol/config";
import { type PendingItem, parsePendingItem } from "../../contract/config/config.ts";
import { parseSecrets } from "../secrets.ts";
import { architectureOf, type Installer, imageOf, installer } from "./exec.ts";
import { architectureItem } from "./pending-arch.ts";
import { githubCredentialPlan, githubSuffixFor, secretItems } from "./pending-secrets.ts";
import { loginSecret } from "./platform/index.ts";

const CODEX_LOGIN = ".config/patrol/codex";
/** Public clients: the OAuth app of the CLI, not a secret. */
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const GROK_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const AGY_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";

export const HARNESS_PROVIDER = {
  agy: "patrol-agy",
  claude: "patrol-claude",
  codex: "patrol-codex",
  grok: "patrol-grok",
  opencode: "patrol-opencode-go",
  pi: "patrol-ollama",
} as const;

const HARNESS_STEP: Record<keyof typeof HARNESS_PROVIDER, string> = {
  agy: "agy",
  claude: "claude",
  codex: "codex",
  grok: "grok",
  opencode: "opencode-go",
  pi: "ollama",
};

const STEP_PROVIDER: Record<string, string> = {
  claude: HARNESS_PROVIDER.claude,
  codex: HARNESS_PROVIDER.codex,
  ollama: HARNESS_PROVIDER.pi,
  "opencode-go": HARNESS_PROVIDER.opencode,
  grok: HARNESS_PROVIDER.grok,
  agy: HARNESS_PROVIDER.agy,
};

export type RequiredRequirements = {
  harnesses: (keyof typeof HARNESS_PROVIDER)[];
  githubProviders: string[];
  /** The secret-name suffix of each GitHub account in the config ("" for the plain account). */
  githubSuffixes: string[];
  /** A GitHub Project is configured: its token is the operator's, and the module runs without it. */
  project: boolean;
  ocr: { command: string; secrets: string[] } | null;
  stateDir: string;
};

type Step = (at: Installer, argument: string) => Promise<void>;

export type CredentialsOptions = {
  home?: string | undefined;
  configPath?: string | undefined;
  secretsPath?: string | undefined;
  force?: boolean | undefined;
};

export type PendingOptions = {
  /** The machine's architecture, `process.arch` when not given. */
  arch?: string | undefined;
  home?: string | undefined;
  configPath?: string | undefined;
  secretsPath?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
};

export async function providerValid(at: Installer, provider: string): Promise<boolean> {
  return (await at.run(["openshell", "provider", "get", provider])).code === 0;
}

/** Derives required providers, secrets, and state directory from omnipatrol.yaml. */
export function requiredRequirements(configPath: string, root: string): RequiredRequirements {
  const config = loadConfig(configPath, {}, root);
  const harnesses = new Set<keyof typeof HARNESS_PROVIDER>();
  for (const wf of Object.values(config.workflows)) {
    for (const stage of Object.values(wf.stages)) {
      for (const candidate of stage.candidates) harnesses.add(candidate.harness);
      harnesses.add(stage.reviewer.harness);
      if (stage.reviewer_fallback) harnesses.add(stage.reviewer_fallback.harness);
    }
  }
  const githubProviders = new Set<string>();
  const githubSuffixes = new Set<string>();
  let usesOcr = false;
  for (const repo of config.repositories) {
    const improve = config.improve(repo);
    if (improve) harnesses.add(improve.harness);
    if (config.backend(repo).kind === "github") {
      githubProviders.add(config.account(repo).sandbox_provider);
      githubSuffixes.add(config.account(repo).suffix);
    }
    if (config.reviewProviders(repo).includes("open-code-review")) usesOcr = true;
  }
  const ocr =
    usesOcr && config.openCodeReview
      ? {
          command: config.openCodeReview.command,
          secrets: [config.openCodeReview.url_env, config.openCodeReview.token_env, config.openCodeReview.model_env],
        }
      : null;
  return {
    harnesses: [...harnesses].sort(),
    githubProviders: [...githubProviders].sort(),
    githubSuffixes: [...githubSuffixes].sort(),
    project: config.github.project !== undefined,
    ocr,
    stateDir: config.runtime.state_dir,
  };
}

export async function credentials(
  at: Installer,
  image: string,
  argument: string,
  options: CredentialsOptions = {},
): Promise<void> {
  const home = options.home ?? homedir();
  const steps: Record<string, Step> = {
    claude: claudeStep,
    codex: (it) => codexStep(it, home),
    ollama: (it) => key(it, "Ollama Cloud", "patrol-ollama", "OLLAMA_API_KEY", "Ollama Cloud API key"),
    "opencode-go": (it) => key(it, "OpenCode Go", "patrol-opencode-go", "OPENCODE_API_KEY", "OpenCode Go API key"),
    grok: (it) => grokStep(it, true, home),
    agy: (it) => agyStep(it, true),
    github: githubStep,
    test: (it) => testStep(it, image),
  };
  const all = ["claude", "codex", "ollama", "opencode-go", "grok", "agy", "github", "test"];
  const [chosen = "", suffix = ""] = argument.split(" ").filter((item) => item !== "");
  const configPath =
    options.configPath ?? process.env.PATROL_OMNIPATROL_CONFIG ?? join(home, ".config/patrol/omnipatrol.yaml");

  const targets: { step: string; arg: string }[] = [];
  if (chosen !== "") {
    targets.push({ step: chosen, arg: suffix });
  } else if (existsSync(configPath)) {
    const reqs = requiredRequirements(configPath, at.root);
    for (const harness of reqs.harnesses) targets.push({ step: HARNESS_STEP[harness], arg: "" });
    // A read-mode setup (public repositories, no App secrets) syncs anonymously: never ask for a read token.
    const secretsPath =
      options.secretsPath ??
      process.env.PATROL_OMNIPATROL_SECRETS ??
      join(home, ".config/patrol/omnipatrol-secrets.env");
    const plan = githubCredentialPlan(reqs, presentSecrets(secretsPath, process.env));
    if (plan.readMode) at.say("  GitHub: read mode (public repositories, no App) — read-only token skipped");
    for (const provider of plan.skipped) at.say(`  ${provider}: skipped (full mode: every account needs its App)`);
    for (const provider of plan.ask) targets.push({ step: "github", arg: githubSuffixFor(provider) });
  } else {
    for (const step of all) targets.push({ step, arg: "" });
  }

  for (const target of targets) {
    const run = steps[target.step];
    if (!run) at.fail(`unknown credential ${target.step}: choose from ${Object.keys(steps).join(", ")}`);
    const provider =
      target.step === "github"
        ? target.arg === ""
          ? "patrol-github"
          : `patrol-github-${target.arg.toLowerCase().replaceAll("_", "-")}`
        : STEP_PROVIDER[target.step];
    if (provider && !options.force && (await providerValid(at, provider))) {
      at.say(`  ${provider}: valid (skipped)`);
      continue;
    }
    await run(at, target.arg);
  }
  if (chosen === "") at.say("\nDone. Next: `bun scripts/install.ts install patrol`.");
}

/** Asks for a secret and stores it in a provider, importing or updating the profile first. */
async function key(at: Installer, title: string, provider: string, variable: string, label: string): Promise<void> {
  at.say(`\n== ${title}`);
  const secret = at.ask(`${label} (Enter to skip)`, { secret: true });
  if (secret === "") {
    at.say(`  ${provider}: unchanged`);
    return;
  }
  await store(at, provider, variable, secret);
}

/** The provider's profile is imported once and updated after; the credential never becomes an argument. */
async function store(at: Installer, provider: string, variable: string, secret: string): Promise<void> {
  const profile = join(at.root, "deployment/openshell/profiles", `${provider.split("-").slice(0, 2).join("-")}.yaml`);
  const exported = await at.run([
    "openshell",
    "profile",
    "export",
    provider.startsWith("patrol-github") ? "patrol-github" : provider,
  ]);
  if (exported.code === 0) {
    const version = exported.out.match(/^resource_version:\s*(\S+)/m)?.[1];
    at.say(`  profile ${provider} is already there (${version ?? "?"})`);
  } else
    await at.must(["openshell", "profile", "import", "-f", profile], `the profile of ${provider} was not imported`);
  const existing = await at.run(["openshell", "provider", "get", provider]);
  if (existing.code === 0) {
    await at.must(
      ["openshell", "provider", "update", provider, "--credential", variable],
      `${provider} was not updated`,
      { env: { [variable]: secret } },
    );
  } else {
    await at.must(
      ["openshell", "provider", "create", "--name", provider, "--type", provider, "--credential", variable],
      `${provider} was not created`,
      { env: { [variable]: secret } },
    );
  }
  at.say(`  provider ${provider} saved`);
}

async function claudeStep(at: Installer): Promise<void> {
  at.say("\n== Claude");
  at.say("  In another terminal: `claude setup-token`");
  const token = at.ask("setup-token token (Enter to skip)", { secret: true });
  if (token === "") {
    at.say("  patrol-claude: unchanged");
    return;
  }
  if (!token.startsWith("sk-ant-oat")) at.fail("this does not look like a setup-token token (sk-ant-oat…)");
  await store(at, "patrol-claude", "CLAUDE_CODE_OAUTH_TOKEN", token);
}

async function codexStep(at: Installer, home = homedir()): Promise<void> {
  at.say("\n== Codex (a dedicated login of the ChatGPT account)");
  const login = join(home, CODEX_LOGIN);
  at.say("  A browser login follows; the tokens stay on this machine and go to the gateway only.");
  await at.must(["mkdir", "-p", login], "the login folder was not created");
  const done = await at.run(["codex", "-c", 'cli_auth_credentials_store="file"', "login", "--device-auth"], {
    env: { CODEX_HOME: login },
    inherit: true,
  });
  if (done.code !== 0) at.fail("the Codex login failed");
  const auth = join(login, "auth.json");
  const { access, refresh, account } = codexTokens(readFileSync(auth, "utf8"));
  if (access === "" || refresh === "" || account === "") at.fail("the login wrote no tokens");
  await store(at, "patrol-codex", "CODEX_AUTH_ACCESS_TOKEN", access);
  await at.must(
    [
      "openshell",
      "provider",
      "refresh",
      "configure",
      "patrol-codex",
      "--credential-key",
      "CODEX_AUTH_ACCESS_TOKEN",
      "--strategy",
      "oauth2-refresh-token",
      "--material",
      `client_id=${CODEX_CLIENT_ID}`,
      "--secret-material-env",
      "refresh_token=CODEX_AUTH_REFRESH_TOKEN",
    ],
    "the gateway could not be told how to renew the Codex token",
    { env: { CODEX_AUTH_REFRESH_TOKEN: refresh } },
  );
  await at.run(["rm", "-f", auth]);
  at.say("  provider patrol-codex saved; renewal by the gateway tested");
}

/** The three values the gateway renews a Codex token with, from the file the login wrote. */
export function codexTokens(text: string): { access: string; refresh: string; account: string } {
  let session: { tokens?: { access_token?: string; refresh_token?: string; account_id?: string } };
  try {
    session = JSON.parse(text) as typeof session;
  } catch {
    throw new Error("the Codex login wrote something that is not a session");
  }
  return {
    access: session.tokens?.access_token ?? "",
    refresh: session.tokens?.refresh_token ?? "",
    account: session.tokens?.account_id ?? "",
  };
}

async function grokStep(at: Installer, required: boolean, home = homedir()): Promise<void> {
  at.say("\n== Grok (the login of this machine, renewed by the gateway)");
  const auth = join(home, ".grok/auth.json");
  const read = Bun.file(auth);
  if (!(await read.exists())) {
    if (required) at.fail("run `grok login` on this machine first");
    at.say("  patrol-grok: unchanged");
    return;
  }
  const document = (await read.json()) as Record<
    string,
    { key?: string; refresh_token?: string; oidc_client_id?: string }
  >;
  const session = Object.values(document)[0];
  const access = session?.key ?? "";
  const refresh = session?.refresh_token ?? "";
  if (access === "" || refresh === "" || session?.oidc_client_id !== GROK_CLIENT_ID)
    at.fail("the login has no OAuth session for this CLI");
  await store(at, "patrol-grok", "GROK_AUTH_ACCESS_TOKEN", access);
  await at.must(
    [
      "openshell",
      "provider",
      "refresh",
      "configure",
      "patrol-grok",
      "--credential-key",
      "GROK_AUTH_ACCESS_TOKEN",
      "--strategy",
      "oauth2-refresh-token",
      "--material",
      `client_id=${GROK_CLIENT_ID}`,
      "--secret-material-env",
      "refresh_token=GROK_AUTH_REFRESH_TOKEN",
    ],
    "the gateway could not be told how to renew the Grok session",
    { env: { GROK_AUTH_REFRESH_TOKEN: refresh } },
  );
  await at.must(
    ["openshell", "provider", "refresh", "rotate", "patrol-grok", "--credential-key", "GROK_AUTH_ACCESS_TOKEN"],
    "the gateway could not rotate the Grok session",
  );
  at.say("  provider patrol-grok saved; renewal by the gateway tested");
}

async function agyStep(at: Installer, required: boolean): Promise<void> {
  at.say("\n== Antigravity (the login of this machine, renewed by the gateway)");
  const raw = await loginSecret(at, "gemini", "antigravity");
  if (!raw.found) {
    if (required) at.fail(`log in with \`agy\` on this machine first: ${raw.why}`);
    at.say("  patrol-agy: unchanged");
    return;
  }
  const text = raw.value.startsWith("go-keyring-base64:")
    ? Buffer.from(raw.value.slice("go-keyring-base64:".length), "base64").toString("utf8")
    : raw.value;
  let session: { auth_method?: string; token?: { access_token?: string; refresh_token?: string } };
  try {
    session = JSON.parse(text) as typeof session;
  } catch {
    at.fail("the login of this machine is not a session with a refresh token");
  }
  const access = session.token?.access_token ?? "";
  const refresh = session.token?.refresh_token ?? "";
  if (session.auth_method !== "consumer" || access === "" || refresh === "")
    at.fail("the login of this machine is not a personal session with a refresh token");
  // The client secret ships inside the CLI of this machine; the gateway needs it to renew the session.
  const binary = await at.run(["bash", "-lc", "command -v agy"]);
  const path = binary.out.trim();
  if (path === "") at.fail("`agy` is not on the PATH of this machine");
  const blob = Buffer.from(await Bun.file(path).arrayBuffer()).toString("latin1");
  const secrets = [...blob.matchAll(/GOCSPX-[A-Za-z0-9_-]{28}/g)].map((match) => match[0]);
  const secret = [...new Set(secrets)][0];
  if (secret === undefined) at.fail("the `agy` binary of this machine carries no login client secret");
  await store(at, "patrol-agy", "AGY_AUTH_ACCESS_TOKEN", access);
  await at.must(
    [
      "openshell",
      "provider",
      "refresh",
      "configure",
      "patrol-agy",
      "--credential-key",
      "AGY_AUTH_ACCESS_TOKEN",
      "--strategy",
      "oauth2-refresh-token",
      "--material",
      `client_id=${AGY_CLIENT_ID}`,
      "--secret-material-env",
      "client_secret=AGY_CLIENT_SECRET",
      "--secret-material-env",
      "refresh_token=AGY_AUTH_REFRESH_TOKEN",
    ],
    "the gateway could not be told how to renew the Antigravity session",
    { env: { AGY_CLIENT_SECRET: secret, AGY_AUTH_REFRESH_TOKEN: refresh } },
  );
  at.say("  provider patrol-agy saved; renewal by the gateway tested");
}

async function githubStep(at: Installer, suffix: string): Promise<void> {
  if (suffix !== "" && !/^[A-Z_]+$/.test(suffix)) at.fail("the suffix takes only capitals and _");
  const name = suffix === "" ? "patrol-github" : `patrol-github-${suffix.toLowerCase().replaceAll("_", "-")}`;
  at.say(`\n== GitHub, read access${suffix === "" ? "" : ` for another owner (${name})`}`);
  at.say("  A fine-grained token with Contents, Metadata and Pull requests read, limited to the Patrol repositories.");
  const token = at.ask("read-only token (Enter to skip)", { secret: true });
  if (token === "") {
    at.say(`  ${name}: unchanged`);
    return;
  }
  await store(at, name, "GIT_TOKEN", token);
}

/** One real turn per harness, in a sandbox that is thrown away: it proves the provider, and spends a few tokens. */
async function testStep(at: Installer, image: string): Promise<void> {
  at.say("\n== A real turn of each harness (spends a few tokens)");
  const listed = await at.run(["openshell", "provider", "list"]);
  const providers = listed.out
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((name) => name.startsWith("patrol-"));
  if (providers.length === 0) at.fail("no provider was created");
  // The probe is a shell script of its own: it runs in the sandbox, where no TypeScript does.
  const script = await Bun.file(join(at.root, "deployment/host-image/credential-probe.sh")).text();
  const providers_ = providers.flatMap((provider) => ["--provider", provider]);
  const result = await at.run([
    "openshell",
    "sandbox",
    "create",
    "--name",
    `patrol-cred-${process.pid}`,
    "--no-keep",
    "--no-tty",
    "--no-auto-providers",
    ...providers_,
    "--timeout",
    "560",
    "--from",
    image,
    "--",
    "bash",
    "-lc",
    script,
  ]);
  const lines = result.out
    .split("\n")
    .filter((line) => line.includes("RESULT "))
    .map((line) => line.slice(line.indexOf("RESULT ")));
  for (const line of lines) at.say(`  ${line.replace("RESULT ", "")}`);
  if (!result.out.includes("FIM")) at.fail("the test sandbox did not finish");
}

function presentSecrets(secretsPath: string, env: Record<string, string | undefined>): Set<string> {
  const present = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("PATROL_") && value !== undefined && value !== "") present.add(name);
  }
  if (existsSync(secretsPath)) {
    for (const [name, value] of parseSecrets(readFileSync(secretsPath, "utf8"))) {
      if (value !== "") present.add(name);
    }
  }
  return present;
}

const OCR_PKG = "@alibaba-group/open-code-review";

function installedOcrVersion(stateDir: string): string | null {
  const pkgPath = join(stateDir, "ocr/node_modules", OCR_PKG, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

/** True when pinned ocr wrapper exists cleanly under `<state_dir>/bin/ocr` at `expectedVersion`. */
export function isOcrInstalled(stateDir: string, expectedVersion: string): boolean {
  const binPath = join(stateDir, "bin/ocr");
  if (!existsSync(binPath) || (statSync(binPath).mode & 0o111) === 0) return false;
  return installedOcrVersion(stateDir) === expectedVersion;
}

/** Installs pinned `@alibaba-group/open-code-review` under `<state_dir>/ocr` and exposes `<state_dir>/bin/ocr`. */
export async function ensureOcr(at: Installer, stateDir: string, version: string): Promise<string> {
  const binDir = join(stateDir, "bin");
  const binPath = join(binDir, "ocr");
  const ocrDir = join(stateDir, "ocr");
  if (!isOcrInstalled(stateDir, version)) {
    mkdirSync(ocrDir, { recursive: true, mode: 0o700 });
    await at.must(
      ["bun", "add", `--cwd=${ocrDir}`, "--exact", `${OCR_PKG}@${version}`],
      `${OCR_PKG}@${version} failed to install`,
    );
    mkdirSync(binDir, { recursive: true, mode: 0o755 });
    const wrapper = [
      "#!/bin/sh",
      `SCRIPT=${JSON.stringify(join(ocrDir, "node_modules", OCR_PKG, "bin/ocr.js"))}`,
      'NODE=$(PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH" command -v node || true)',
      'if [ -n "$NODE" ]; then exec "$NODE" "$SCRIPT" "$@"; fi',
      'exec bun "$SCRIPT" "$@"',
      "",
    ].join("\n");
    writeFileSync(binPath, wrapper, { mode: 0o755 });
    chmodSync(binPath, 0o755);
  }
  return binPath;
}

function pinnedOcrVersion(root: string): string | null {
  return loadVersions(join(root, "deployment/versions.lock.yaml")).ocr ?? null;
}

/** Reports every provider, external secret, or tool required by omnipatrol.yaml that is still missing or invalid. */
export async function pendingItems(at: Installer, options: PendingOptions = {}): Promise<PendingItem[]> {
  const home = options.home ?? homedir();
  const configPath =
    options.configPath ?? process.env.PATROL_OMNIPATROL_CONFIG ?? join(home, ".config/patrol/omnipatrol.yaml");
  const secretsPath =
    options.secretsPath ?? process.env.PATROL_OMNIPATROL_SECRETS ?? join(home, ".config/patrol/omnipatrol-secrets.env");
  if (!existsSync(configPath)) return [];

  const reqs = requiredRequirements(configPath, at.root);
  const items: PendingItem[] = [];
  const arch = architectureItem(architectureOf(at.root), options.arch ?? process.arch);
  if (arch) items.push(arch);
  for (const harness of reqs.harnesses) {
    const provider = HARNESS_PROVIDER[harness];
    if (await providerValid(at, provider)) continue;
    const step = HARNESS_STEP[harness];
    items.push({
      id: `harness:${harness}`,
      title: `Configure ${harness} credentials (${provider})`,
      how: `bun scripts/install.ts credentials ${step}`,
      blocking: true,
    });
  }
  for (const provider of reqs.githubProviders) {
    if (await providerValid(at, provider)) continue;
    const suffix = githubSuffixFor(provider);
    items.push({
      id: `provider:${provider}`,
      title: `Configure read-only GitHub token (${provider})`,
      how:
        suffix === ""
          ? "bun scripts/install.ts credentials github"
          : `bun scripts/install.ts credentials "github ${suffix}"`,
      blocking: true,
    });
  }
  // The names the module reads from the private file, or from its own environment.
  const present = presentSecrets(secretsPath, options.env ?? process.env);
  items.push(...secretItems(reqs, present));
  if (reqs.ocr) {
    const pinned = pinnedOcrVersion(at.root);
    if (pinned && !isOcrInstalled(reqs.stateDir, pinned)) {
      items.push({
        id: "tool:ocr",
        title: `Install open-code-review ${pinned} in ${join(reqs.stateDir, "bin/ocr")}`,
        how: "deploy.sh install omnipatrol (setup) or bun scripts/install/credentials.ts --setup",
        blocking: true,
      });
    }
    for (const name of reqs.ocr.secrets) {
      if (present.has(name)) continue;
      items.push({
        id: `secret:${name}`,
        title: `Set ${name} for open-code-review`,
        how: "patrol setup",
        blocking: false,
      });
    }
  }
  return items;
}

/** Non-destructive interactive setup invoked by `deploy.sh install` / `patrol setup`. */
export async function setup(at: Installer, options: PendingOptions & { force?: boolean } = {}): Promise<void> {
  const home = options.home ?? homedir();
  const configPath =
    options.configPath ?? process.env.PATROL_OMNIPATROL_CONFIG ?? join(home, ".config/patrol/omnipatrol.yaml");
  if (existsSync(configPath)) {
    const reqs = requiredRequirements(configPath, at.root);
    const pinned = pinnedOcrVersion(at.root);
    if (reqs.ocr && pinned) await ensureOcr(at, reqs.stateDir, pinned);
  }
  await credentials(at, imageOf(at.root), "", {
    home: options.home,
    configPath: options.configPath,
    secretsPath: options.secretsPath,
    force: options.force,
  });
}

if (import.meta.main) {
  const mode = process.argv[2];
  const root = resolve(import.meta.dir, "../..");
  const at = installer(root, homedir(), false);
  const options: PendingOptions = {
    configPath: process.env.PATROL_OMNIPATROL_CONFIG,
    secretsPath: process.env.PATROL_OMNIPATROL_SECRETS,
  };
  if (mode === "--pending") {
    const items = await pendingItems(at, options);
    for (const item of items) {
      parsePendingItem(JSON.stringify(item));
      process.stdout.write(`${JSON.stringify(item)}\n`);
    }
  } else if (mode === "--setup") {
    await setup(at, options);
  } else {
    process.stderr.write("usage: credentials.ts --pending | --setup\n");
    process.exit(2);
  }
}
