/** `patrol doctor`: whether everything the bridge needs answers. */

import { spawnSync } from "node:child_process";
import { existsSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "@omnipatrol/config";
import { hasWritePermission, loadRubric, RubricError } from "@omnipatrol/kernel";
import type { App, Check } from "./cli.ts";
import { minuteStamp } from "./cli-board.ts";
import { ContextClient } from "./contextpatrol/client.ts";
import { mirrorPath } from "./contextpatrol/contract/protocol.ts";
import { ForgeError } from "./forge/github/errors.ts";
import { githubRepositories } from "./forge/open.ts";
import { bridgeHeartbeatMtime, bridgeHeartbeatPath } from "./heartbeat.ts";
import { addresses } from "./observe.ts";
import { checkPersonas } from "./plugin/index.ts";
import { openCodeReviewProblem } from "./review/open-code-review.ts";
import { RuntimeProblem, type SandboxSpec } from "./runtime/types.ts";
import { redact } from "./tracepatrol/redact.ts";

export async function doctor(
  app: App,
  probe = false,
  freeGib: number | null = null,
  options: { now?: () => number } = {},
): Promise<Check[]> {
  const out: Check[] = [];
  const add = (ok: boolean, name: string, detail = "") => {
    out.push({ level: ok ? "PASS" : "FAIL", name, detail });
  };
  const config = app.config;
  const githubRepos = githubRepositories(config);
  try {
    const seen = await app.runtime.version();
    add(seen === app.versions.openshell, "openshell", `${seen}, locked ${app.versions.openshell}`);
    const have = new Set(await app.runtime.providers());
    const harnesses = new Set(
      Object.values(config.workflows).flatMap((wf) =>
        Object.values(wf.stages).flatMap((stage) =>
          [stage.reviewer, ...stage.candidates].map((agent) => agent.harness),
        ),
      ),
    );
    // In read mode there is no App and no sandbox runs, so the GitHub read providers are not required.
    const need = new Set<string>(
      app.mode === "read" ? [] : githubRepos.map((repo) => config.account(repo).sandbox_provider),
    );
    for (const name of harnesses)
      for (const provider of app.reconciler?.harnesses[name]?.providers ?? []) need.add(provider);
    const missing = [...need].filter((provider) => !have.has(provider)).sort();
    add(missing.length === 0, "openshell providers", missing.join(", ") || [...need].sort().join(", "));
  } catch (exc) {
    if (exc instanceof RuntimeProblem) add(false, "openshell", redact(exc.message));
    else throw exc;
  }
  add(
    config.openshell.image === app.versions.image,
    "sandbox image",
    `${config.openshell.image}, locked ${app.versions.image}`,
  );
  const hbMtime = bridgeHeartbeatMtime(config.runtime.state_dir);
  const hbAgeMs = hbMtime === null ? null : (options.now ?? Date.now)() - hbMtime;
  const hbLimitMs = 3 * config.runtime.poll_seconds * 1000;
  add(
    hbAgeMs !== null && hbAgeMs <= hbLimitMs,
    "bridge heartbeat",
    hbAgeMs === null
      ? `no heartbeat at ${bridgeHeartbeatPath(config.runtime.state_dir)}`
      : `${Math.round(hbAgeMs / 1000)}s old (limit ${Math.round(hbLimitMs / 1000)}s = 3 × poll_seconds), mode ${app.mode}`,
  );
  if (probe && app.mode !== "read") {
    // One probe for each account: the sandbox clones with the token of the repository's owner.
    const first = new Map<string, string>();
    for (const repo of githubRepos) {
      const provider = config.account(repo).sandbox_provider;
      if (!first.has(provider)) first.set(provider, repo);
    }
    for (const [provider, repo] of first) await probeSandbox(app, add, provider, repo);
  }
  if (app.mirror) {
    try {
      add(
        true,
        "github project",
        `${(await app.mirror.listItems()).filter((item) => item.repo).length} cards readable`,
      );
    } catch (exc) {
      if (exc instanceof ForgeError)
        add(false, "github project", `${redact(exc.message)} (the project token needs the \`project\` scope)`);
      else throw exc;
    }
  }
  for (const repo of config.repositories) {
    if (app.mode === "read") {
      // Read mode mounts nothing that needs the App: the mirror on disk is the proof.
      const mirror = mirrorPath(join(config.runtime.state_dir, "mirrors"), repo);
      const head = mirrorHead(mirror);
      add(
        head !== null,
        `repository ${repo}`,
        head ? `mirror HEAD ${head.slice(0, 12)}` : `no mirror HEAD at ${mirror}`,
      );
      continue;
    }
    try {
      const [branch, sha] = await app.code.defaultBranch(repo);
      add(true, `repository ${repo}`, `${branch} ${sha.slice(0, 12)}`);
    } catch (exc) {
      if (exc instanceof ForgeError) add(false, `repository ${repo}`, redact(exc.message));
      else throw exc;
    }
    if (config.backend(repo).kind === "local") continue;
    let hasWriter = false;
    for (const operator of config.operators(repo)) {
      const name = `operator ${operator} on ${repo}`;
      try {
        const permission = await app.issues.permission(repo, operator);
        const canWrite = hasWritePermission(permission);
        if (canWrite) hasWriter = true;
        out.push({ level: canWrite ? "PASS" : "WARN", name, detail: permission });
      } catch (exc) {
        if (exc instanceof ForgeError) out.push({ level: "WARN", name, detail: redact(exc.message) });
        else throw exc;
      }
    }
    if (!hasWriter) add(false, `operators on ${repo}`, "no configured operator has verified write access");
  }
  try {
    const { personas, warnings } = checkPersonas(config);
    add(
      true,
      "personas",
      [
        ...new Set(
          personas.map((persona) => `${persona.id} (${persona.skills.length} skills, ${persona.sha256.slice(0, 8)})`),
        ),
      ].join(", "),
    );
    for (const warning of warnings) add(true, "plugin warning", warning);
    const harnesses = new Set(
      Object.values(config.workflows).flatMap((wf) =>
        Object.values(wf.stages).flatMap((stage) =>
          [...stage.candidates, stage.reviewer, ...(stage.reviewer_fallback ? [stage.reviewer_fallback] : [])].map(
            (agent) => agent.harness,
          ),
        ),
      ),
    );
    for (const name of [...harnesses].sort()) {
      const isolation = app.reconciler?.harnesses[name]?.isolation;
      if (isolation)
        add(
          true,
          `isolation ${name}`,
          `project instructions ${isolation.projectInstructions}, project skills ${isolation.projectSkills}`,
        );
    }

    for (const [wfName, wf] of Object.entries(config.workflows)) {
      for (const [phase, stage] of Object.entries(wf.stages)) {
        loadRubric(config.path(stage.rubric));
        const fallback = stage.reviewer_fallback ? `, fallback ${stage.reviewer_fallback.label}` : "";
        add(
          true,
          `${wfName === config.defaultWorkflow ? phase : `${wfName} ${phase}`} candidates`,
          `${stage.candidates.map((agent) => agent.label).join(", ")}; reviewer ${stage.reviewer.label}${fallback}`,
        );
      }
    }
  } catch (exc) {
    if (exc instanceof ConfigError || exc instanceof RubricError) add(false, "personas and rubrics", exc.message);
    else throw exc;
  }
  const trace = config.tracepatrol;
  if (app.exporter && trace) {
    const problem = await app.exporter.check();
    const own = Object.fromEntries(
      Object.entries(trace.repositories ?? {}).map(([repo, entry]) => [
        repo,
        entry.endpoint !== undefined ? { endpoint: entry.endpoint } : {},
      ]),
    );
    add(problem == null, "telemetry", problem || addresses(trace.endpoint, own));
  }
  if (app.memory && trace) {
    const problem = await app.memory.check();
    const own = Object.fromEntries(
      Object.entries(trace.repositories ?? {}).map(([repo, entry]) => [
        repo,
        entry.query_url !== undefined ? { url: entry.query_url } : {},
      ]),
    );
    add(problem == null, "memory", problem || addresses(trace.query_url, own));
  }
  if (config.repositories.some((repo) => config.contextEnabled(repo))) {
    // In read mode no reconciler is mounted, so mount the client from config and environment here: the context
    // service is a separate process and its secret says nothing about the GitHub App.
    const mounted = app.reconciler?.codeContext;
    const context = config.contextpatrol;
    const token = context ? process.env[context.secret_env] : undefined;
    const client = mounted ?? (context && token ? new ContextClient(context, token) : null);
    const problem = client ? await client.check() : "configure contextpatrol.url and the context secret";
    add(problem === null, "contextpatrol", problem ?? "get_codebase and get_documentation available");
  }
  if (config.openCodeReview) {
    const problem = openCodeReviewProblem(config.openCodeReview, process.env);
    add(problem == null, "open code review", problem ?? config.openCodeReview.command);
  }
  const codex = app.mode === "read" ? undefined : app.reconciler?.reviewers["codex-github"];
  for (const repo of app.mode === "read"
    ? []
    : config.repositories.filter((name) => config.reviewProviders(name).includes("codex-github"))) {
    const problem = codex ? codex.problem(repo) : "codex-github is not configured";
    add(problem == null, `codex-github ${repo}`, problem ?? "github backend");
  }
  for (const quota of Object.values(await app.store.activeQuotas())) {
    out.push({
      level: "WARN",
      name: `quota ${quota.harness}`,
      detail: `out of quota until ${minuteStamp(quota.until)}: ${redact(quota.reason).slice(0, 160)}`,
    });
  }
  add((await app.store.isMigrated()) && (await app.store.meta()).instance !== "", "database schema");
  const free = freeGib ?? freeGibOf(config.runtime.state_dir);
  out.push({ level: free < 20 ? "WARN" : "PASS", name: "disk space", detail: `${Math.trunc(free)} GiB free` });
  return out;
}

/** The commit the mirror's HEAD resolves to, or null when the mirror or its HEAD is absent. */
function mirrorHead(mirror: string): string | null {
  if (!existsSync(mirror)) return null;
  const result = spawnSync("git", ["--git-dir", mirror, "rev-parse", "--verify", "HEAD^{commit}"], {
    encoding: "utf8",
  });
  const sha = result.stdout?.trim() ?? "";
  return result.status === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

function freeGibOf(dir: string): number {
  const stats = statfsSync(dir);
  return (Number(stats.bavail) * Number(stats.bsize)) / 2 ** 30;
}

async function probeSandbox(
  app: App,
  add: (ok: boolean, name: string, detail?: string) => void,
  provider: string,
  repo: string,
): Promise<void> {
  // The one account keeps the plain names.
  const other = provider === "patrol-github" ? "" : ` ${provider}`;
  const name = "pdoctor-probe";
  const spec: SandboxSpec = { name, providers: [provider], labels: { "patrol.doctor": "probe" } };
  let failure: unknown = null;
  try {
    await app.runtime.create(spec);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if ((await app.runtime.status(name)) === "ready") break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    const [, sha] = await app.code.defaultBranch(repo);
    const head = await app.runtime.checkout(name, repo, sha);
    add(true, `sandbox probe${other}`, `clone at ${head.slice(0, 12)}`);
  } catch (exc) {
    if (exc instanceof RuntimeProblem || exc instanceof ForgeError)
      add(false, `sandbox probe${other}`, redact(exc.message));
    else failure = exc;
  }
  try {
    await app.runtime.delete(name);
  } catch (exc) {
    if (!(exc instanceof RuntimeProblem)) failure = failure ?? exc;
  }
  if (failure) throw failure;
}
