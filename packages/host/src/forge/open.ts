import { join } from "node:path";
import { type Config, ConfigError } from "@omnipatrol/config";
import { GitPublisher } from "../git/publisher.ts";
import { isoUtc } from "../reconcile/context.ts";
import type { AgentRuntime } from "../runtime/types.ts";
import { destination, nativeIssue, remoteNumber } from "../store/native-issues.ts";
import type { Store } from "../store/store.ts";
import { ForgejoClient } from "./forgejo/client.ts";
import { GitHubClient } from "./github/client.ts";
import { ForgeError } from "./github/errors.ts";
import { AppAuth } from "./github/http.ts";
import { GitHubProject } from "./github/project.ts";
import { LocalCode } from "./local/code.ts";
import type { Code, Issues, Mirror } from "./ports.ts";

export const SECRETS = [
  "PATROL_OMNIPATROL_APP_ID",
  "PATROL_OMNIPATROL_APP_KEY_FILE",
  "PATROL_OMNIPATROL_APP_INSTALLATION",
  "PATROL_OMNIPATROL_APP_LOGIN",
] as const;
export const PROJECT_SECRET = "PATROL_OMNIPATROL_PROJECT_TOKEN";

/** The `kind === "github"` comparison lives only in this assembly file. */
export function isGithubRepo(config: Config, repo: string): boolean {
  return config.backend(repo).kind === "github";
}

export function githubRepositories(config: Config): string[] {
  return config.repositories.filter((repo) => isGithubRepo(config, repo));
}

export function openRepositories(
  config: Config,
  store: Store,
  runtime: AgentRuntime,
  env: Record<string, string | undefined>,
  readKey: (path: string) => string,
  log: (message: string) => void,
) {
  const githubRepos = githubRepositories(config);
  const suffixes = [...new Set(githubRepos.map((repo) => config.account(repo).suffix))];
  const project = config.github.project;
  const required = [
    ...suffixes.flatMap((suffix) => SECRETS.map((name) => `${name}${suffix}`)),
    ...(project ? [PROJECT_SECRET] : []),
    ...config.repositories.flatMap((repo) => {
      const backend = config.backend(repo);
      return backend.kind === "forgejo" ? [backend.token_env] : [];
    }),
  ];
  const missing = [...new Set(required)].filter((name) => !env[name]);
  if (missing.length > 0) throw new ConfigError(`missing environment: ${missing.join(", ")}`);
  const credential = (name: string) => {
    const value = env[name];
    if (!value) throw new ConfigError(`missing environment: ${name}`);
    return value;
  };
  const accounts = new Map(
    suffixes.map((suffix) => [
      suffix,
      {
        botLogin: credential(`PATROL_OMNIPATROL_APP_LOGIN${suffix}`),
        auth: new AppAuth(
          credential(`PATROL_OMNIPATROL_APP_ID${suffix}`),
          readKey(credential(`PATROL_OMNIPATROL_APP_KEY_FILE${suffix}`)),
          credential(`PATROL_OMNIPATROL_APP_INSTALLATION${suffix}`),
          fetch,
        ),
      },
    ]),
  );
  const account = (repo: string) => {
    const key = /^[^/]+\/[^/]+/.exec(repo)?.[0] ?? repo;
    return accounts.get(config.account(key).suffix) ?? null;
  };
  const first = accounts.values().next().value;
  const github = first ? new GitHubClient(first.auth, { botLogin: first.botLogin, account }) : null;
  const mirror: Mirror | null =
    github && project
      ? new GitHubProject(credential(PROJECT_SECRET), github, {
          owner: project.owner,
          number: project.number,
          stageField: project.stage_field,
          repositories: githubRepos,
          log,
        })
      : null;

  const backends = new Map<string, { code: Code; issues: Issues | null }>();
  const backendFor = (repo: string) => {
    const found = backends.get(repo);
    if (!found) throw new ForgeError(`repository ${repo} is not configured`);
    return found;
  };
  const of = (repo: string) => backendFor(repo).code;
  const code: Code = {
    defaultBranch: (repo) => of(repo).defaultBranch(repo),
    branchSha: (repo, branch) => of(repo).branchSha(repo, branch),
    findPr: (repo, branch) => of(repo).findPr(repo, branch),
    getPr: (repo, number) => of(repo).getPr(repo, number),
    listReviewComments: (repo, number) => of(repo).listReviewComments(repo, number),
    listReviews: (repo, number) => of(repo).listReviews(repo, number),
    postReview: (repo, number, headSha, comments) => of(repo).postReview(repo, number, headSha, comments),
    ensureDraftPr: (repo, branch, base, title, body) => of(repo).ensureDraftPr(repo, branch, base, title, body),
    setReady: (pr) => of(pr.repo).setReady(pr),
    setDraft: (pr) => of(pr.repo).setDraft(pr),
    checks: (repo, sha, required) => of(repo).checks(repo, sha, required),
    diff: (repo, base, head) => of(repo).diff(repo, base, head),
    fetchCommits: (repo, shas, dir) => of(repo).fetchCommits(repo, shas, dir),
  };

  const publisher = new GitPublisher(
    code,
    join(config.runtime.state_dir, "mirrors"),
    async (repo) => {
      const settings = config.backend(repo);
      if (settings.kind === "forgejo") return credential(settings.token_env);
      return settings.kind === "local" ? "" : ((await account(repo)?.auth.token()) ?? "");
    },
    (repo) => {
      const login = backends.get(repo)?.issues?.botLogin(repo) ?? "Patrol";
      return { name: login, email: `${login.replace(/\[bot\]$/, "")}@users.noreply.github.com` };
    },
    (repo) => {
      const settings = config.backend(repo);
      return settings.kind === "local" ? settings.path : `${destination(config, repo)}.git`;
    },
    (repo) => {
      const settings = config.backend(repo);
      return settings.kind === "forgejo" ? settings.username : "x-access-token";
    },
  );

  for (const repo of config.repositories) {
    const settings = config.backend(repo);
    if (settings.kind === "local") {
      backends.set(repo, {
        issues: null,
        code: new LocalCode(settings, config, store, runtime, publisher.bundle.bind(publisher)),
      });
    } else if (settings.kind === "forgejo") {
      const adapter = new ForgejoClient(settings, credential(settings.token_env), publisher.diff.bind(publisher));
      backends.set(repo, { issues: adapter, code: adapter });
    } else if (github) backends.set(repo, { issues: github, code: github });
  }

  const tracker = (repo: string) => backendFor(repo).issues;
  const target = async (repo: string, number: number) => {
    const adapter = tracker(repo);
    if (number < 0) {
      const card = await store.cardByIssue(repo, number);
      const native = card && (await nativeIssue(store, card.card_id));
      if (native && native.destination !== destination(config, repo))
        throw new ForgeError("repository integration changed for a native issue");
    }
    const remote = await remoteNumber(store, repo, number);
    return adapter && remote !== null ? { adapter, number: remote } : null;
  };
  const issues: Issues = {
    botLogin: (repo) => tracker(repo)?.botLogin(repo) ?? "patrol",
    async ensureIssue(repo, title, body, marker) {
      const adapter = tracker(repo);
      if (!adapter?.ensureIssue) throw new ForgeError("repository does not publish issues");
      return adapter.ensureIssue(repo, title, body, marker);
    },
    async get(repo, number) {
      const remote = await target(repo, number);
      if (number > 0) return remote?.adapter.get(repo, number) ?? null;
      const card = await store.cardByIssue(repo, number);
      if (!card) return null;
      const meta = await nativeIssue(store, card.card_id);
      if (!meta || meta.destination !== destination(config, repo))
        throw new ForgeError("repository integration changed for a native issue");
      const upstream = remote ? await remote.adapter.get(repo, remote.number) : null;
      if (remote && !upstream) return null;
      return {
        title: card.title,
        body: card.body,
        open: upstream?.open ?? card.state !== "done",
        labels: upstream?.labels ?? [],
        updated_at: upstream?.updated_at ?? isoUtc(card.updated_at),
      };
    },
    async listComments(repo, number) {
      const remote = await target(repo, number);
      return remote ? remote.adapter.listComments(repo, remote.number) : [];
    },
    async commentedSince(repo, since) {
      return tracker(repo)?.commentedSince(repo, since) ?? [];
    },
    async permission(repo, login) {
      return tracker(repo)?.permission(repo, login) ?? "none";
    },
    async upsertComment(repo, number, marker, body) {
      const remote = await target(repo, number);
      return remote ? remote.adapter.upsertComment(repo, remote.number, marker, body) : 0;
    },
    async setOperationalLabel(repo, number, label) {
      const remote = await target(repo, number);
      if (remote) await remote.adapter.setOperationalLabel(repo, remote.number, label);
    },
    async addLabel(repo, number, label) {
      const remote = await target(repo, number);
      if (remote) await remote.adapter.addLabel?.(repo, remote.number, label);
    },
    async close(repo, number, reason) {
      const remote = await target(repo, number);
      if (remote) await remote.adapter.close(repo, remote.number, reason);
    },
  };
  return { code, issues, mirror, publisher };
}
