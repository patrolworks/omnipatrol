/** Issues and code through the GitHub App. There is no merge operation. Git data is the compare and branch API. */

import type { Comment } from "@omnipatrol/kernel";
import { fetchCommits } from "../../git/fetch-commits.ts";
import type {
  CheckState,
  CheckSummary,
  Code,
  IssueState,
  Issues,
  PullRequest,
  PullReview,
  ReviewComment,
  ReviewPost,
} from "../ports.ts";
import { API, ForgeConflict, ForgeError, LABELS } from "./errors.ts";
import { asList, asRecord, graphql } from "./graphql.ts";
import { type FetchLike, type InstallationAuth, jsonBody, jsonValue, send } from "./http.ts";

const READY =
  "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { id } } }";
const DRAFT = "mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { pullRequest { id } } }";

/** An installation of an App and the login it writes with. */
export type GitHubAccount = { auth: InstallationAuth; botLogin: string };

export class GitHubClient implements Issues, Code {
  private readonly one: GitHubAccount;
  private readonly account: (repo: string) => GitHubAccount | null;

  constructor(
    auth: InstallationAuth,
    options: {
      botLogin: string;
      fetchImpl?: FetchLike;
      /** The account of a repository whose owner has its own; null for the one given. */
      account?: (repo: string) => GitHubAccount | null;
    },
  ) {
    this.one = { auth, botLogin: options.botLogin };
    this.account = options.account ?? (() => null);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private readonly fetchImpl: FetchLike;

  private of(repo: string): GitHubAccount {
    return this.account(repo) ?? this.one;
  }

  botLogin(repo: string): string {
    return this.of(repo).botLogin;
  }

  async get(repo: string, number: number): Promise<IssueState | null> {
    const row = await this.issue(repo, number);
    if (!row) return null;
    return {
      title: String(row.title ?? ""),
      body: String(row.body ?? ""),
      open: row.state === "open",
      labels: asList(row.labels).map((label) => String(label.name)),
      updated_at: String(row.updated_at ?? ""),
    };
  }

  /** The id GraphQL knows an issue by. */
  async nodeId(repo: string, number: number): Promise<string> {
    const row = await this.issue(repo, number);
    if (!row) throw new ForgeError(`${repo}#${number} is not an issue`);
    return String(row.node_id ?? "");
  }

  async ensureIssue(
    repo: string,
    title: string,
    body: string,
    marker: string,
  ): Promise<{ number: number; url: string }> {
    const path = `/repos/${repo}/issues`;
    const issues = await this.pages(path, { state: "all", creator: this.botLogin(repo) });
    const found = issues.find(
      (row) =>
        !("pull_request" in row) &&
        String(row.body ?? "").includes(marker) &&
        asRecord(row.user).login === this.botLogin(repo),
    );
    const issue =
      found ?? (await jsonBody(await this.rest("POST", path, { json: { title, body: `${body}\n\n${marker}` } })));
    return { number: Number(issue.number), url: String(issue.html_url ?? "") };
  }

  async commentedSince(repo: string, since: string): Promise<number[]> {
    const rows = await this.pages(`/repos/${repo}/issues/comments`, { since, sort: "updated" });
    return [
      ...new Set(
        rows.map((row) =>
          Number(
            String(row.issue_url ?? "")
              .split("/")
              .at(-1),
          ),
        ),
      ),
    ].filter((number) => number > 0);
  }

  async listComments(repo: string, n: number): Promise<Comment[]> {
    const rows = await this.pages(`/repos/${repo}/issues/${n}/comments`);
    return rows
      .filter((row) => asRecord(row.user).login)
      .map((row) => {
        const user = asRecord(row.user);
        return {
          id: Number(row.id),
          author: String(user.login),
          author_is_bot: user.type === "Bot",
          body: String(row.body ?? ""),
          created_at: epoch(String(row.created_at ?? "")),
          updated_at: epoch(String(row.updated_at ?? "")),
        };
      });
  }

  async permission(repo: string, login: string): Promise<string> {
    const response = await this.rest("GET", `/repos/${repo}/collaborators/${login}/permission`, { ok404: true });
    if (response.status === 404) return "none";
    return String((await jsonBody(response)).permission ?? "none");
  }

  async upsertComment(repo: string, n: number, marker: string, body: string): Promise<number> {
    for (const comment of await this.listComments(repo, n)) {
      if (comment.author === this.botLogin(repo) && comment.body.includes(marker)) {
        await this.rest("PATCH", `/repos/${repo}/issues/comments/${comment.id}`, { json: { body } });
        return comment.id;
      }
    }
    const created = await jsonBody(await this.rest("POST", `/repos/${repo}/issues/${n}/comments`, { json: { body } }));
    return Number(created.id);
  }

  async setOperationalLabel(repo: string, n: number, label: string | null): Promise<void> {
    const names = asList(
      await jsonValue(await this.rest("GET", `/repos/${repo}/issues/${n}/labels`, { params: { per_page: "100" } })),
    ).map((row) => String(row.name));
    const kept = names.filter((name) => !LABELS.includes(name as (typeof LABELS)[number]));
    const want = label ? [...kept, label] : kept;
    if (want.slice().sort().join() !== names.slice().sort().join()) {
      await this.rest("PUT", `/repos/${repo}/issues/${n}/labels`, { json: { labels: want } });
    }
  }

  async addLabel(repo: string, n: number, label: string): Promise<void> {
    const names = asList(
      await jsonValue(await this.rest("GET", `/repos/${repo}/issues/${n}/labels`, { params: { per_page: "100" } })),
    ).map((row) => String(row.name));
    if (names.includes(label)) return;
    await this.rest("PUT", `/repos/${repo}/issues/${n}/labels`, { json: { labels: [...names, label] } });
  }

  async close(repo: string, n: number, reason: "completed" | "not_planned" = "completed"): Promise<void> {
    await this.rest("PATCH", `/repos/${repo}/issues/${n}`, { json: { state: "closed", state_reason: reason } });
  }

  async defaultBranch(repo: string): Promise<[string, string]> {
    const name = String((await jsonBody(await this.rest("GET", `/repos/${repo}`))).default_branch ?? "");
    const sha = await this.branchSha(repo, name);
    if (!sha) throw new ForgeError(`default branch ${name} of ${repo} has no commits`);
    return [name, sha];
  }

  async branchSha(repo: string, branch: string): Promise<string | null> {
    const response = await this.rest("GET", `/repos/${repo}/branches/${branch}`, { ok404: true });
    if (response.status === 404) return null;
    return String(asRecord((await jsonBody(response)).commit).sha ?? "") || null;
  }

  async findPr(repo: string, branch: string): Promise<PullRequest | null> {
    const head = `${repo.split("/")[0]}:${branch}`;
    const rows = asList(
      await jsonValue(await this.rest("GET", `/repos/${repo}/pulls`, { params: { state: "open", head } })),
    );
    if (rows.length > 1) throw new ForgeConflict(`more than one open pull request for ${branch}`);
    const first = rows[0];
    return first ? pullRequest(repo, first) : null;
  }

  async getPr(repo: string, number: number): Promise<PullRequest> {
    return pullRequest(repo, await jsonBody(await this.rest("GET", `/repos/${repo}/pulls/${number}`)));
  }

  async fetchCommits(repo: string, shas: readonly string[], dir: string): Promise<void> {
    await fetchCommits({
      url: `https://github.com/${repo}.git`,
      username: "x-access-token",
      token: await (await this.of(repo)).auth.token(),
      shas,
      dir,
    });
  }

  async postReview(repo: string, number: number, headSha: string, comments: readonly ReviewPost[]): Promise<void> {
    if (comments.length === 0) return;
    await this.rest("POST", `/repos/${repo}/pulls/${number}/reviews`, {
      json: {
        commit_id: headSha,
        event: "COMMENT",
        comments: comments.map((comment) => {
          const row: Record<string, unknown> = {
            path: comment.path,
            body: comment.body,
            side: "RIGHT",
            line: comment.line,
          };
          if (comment.start_line != null && comment.start_line < comment.line) {
            row.start_line = comment.start_line;
            row.start_side = "RIGHT";
          }
          return row;
        }),
      },
    });
  }

  async listReviewComments(repo: string, number: number): Promise<ReviewComment[]> {
    const rows = await this.pages(`/repos/${repo}/pulls/${number}/comments`);
    return rows.flatMap((row) => {
      const user = asRecord(row.user);
      const author = String(user.login ?? "");
      if (!author) return [];
      return [
        {
          id: Number(row.id),
          body: String(row.body ?? ""),
          path: String(row.path ?? ""),
          line: lineOf(row),
          author,
          commit_sha: row.commit_id == null ? null : String(row.commit_id),
          created_at: epoch(String(row.created_at ?? "")),
        },
      ];
    });
  }

  async listReviews(repo: string, number: number): Promise<PullReview[]> {
    const rows = await this.pages(`/repos/${repo}/pulls/${number}/reviews`);
    return rows.flatMap((row) => {
      const author = String(asRecord(row.user).login ?? "");
      const submitted = String(row.submitted_at ?? "");
      if (!author || !submitted || String(row.state ?? "").toUpperCase() === "PENDING") return [];
      return [
        {
          author,
          commit_sha: row.commit_id == null ? null : String(row.commit_id),
          submitted_at: epoch(submitted),
          body: String(row.body ?? ""),
        },
      ];
    });
  }

  async ensureDraftPr(repo: string, branch: string, base: string, title: string, body: string): Promise<PullRequest> {
    const existing = await this.findPr(repo, branch);
    if (existing) return existing;
    return pullRequest(
      repo,
      await jsonBody(
        await this.rest("POST", `/repos/${repo}/pulls`, { json: { title, head: branch, base, body, draft: true } }),
      ),
    );
  }

  async setReady(pr: PullRequest): Promise<void> {
    await graphql(this.fetchImpl, READY, await (await this.of(pr.repo)).auth.token(), { id: pr.node_id });
  }

  async setDraft(pr: PullRequest): Promise<void> {
    await graphql(this.fetchImpl, DRAFT, await (await this.of(pr.repo)).auth.token(), { id: pr.node_id });
  }

  async checks(repo: string, sha: string, required: readonly string[]): Promise<CheckSummary> {
    const runs: Record<string, unknown>[] = [];
    for (let page = 1; ; page += 1) {
      const data = await jsonBody(
        await this.rest("GET", `/repos/${repo}/commits/${sha}/check-runs`, {
          params: { per_page: "100", page: String(page) },
        }),
      );
      const batch = asList(data.check_runs);
      runs.push(...batch);
      if (batch.length < 100) break;
    }
    const statuses = asList(
      (await jsonBody(await this.rest("GET", `/repos/${repo}/commits/${sha}/status`, { params: { per_page: "100" } })))
        .statuses,
    );
    const latest = new Map<string, [CheckState, string]>();
    for (const status of statuses.slice().sort((a, b) => Number(a.id) - Number(b.id))) {
      const state: CheckState = status.state === "success" || status.state === "pending" ? status.state : "failure";
      latest.set(String(status.context), [state, `status:${String(status.id)}`]);
    }
    for (const run of runs.slice().sort((a, b) => Number(a.id) - Number(b.id))) {
      let state: CheckState = "failure";
      if (run.status !== "completed") state = "pending";
      else if (run.conclusion === "success") state = "success";
      else if (["cancelled", "timed_out", "stale", "startup_failure"].includes(String(run.conclusion))) state = "infra";
      latest.set(String(run.name), [state, `check:${String(run.id)}`]);
    }
    const states = new Map(required.map((name) => [name, latest.get(name)?.[0] ?? "pending"]));
    let overall: CheckState = "success";
    for (const candidate of ["failure", "infra", "pending"] as const) {
      if ([...states.values()].includes(candidate)) {
        overall = candidate;
        break;
      }
    }
    const found = required.flatMap((name) => {
      const hit = latest.get(name);
      return hit ? [hit[1]] : [];
    });
    return {
      state: overall,
      ids: found,
      runIds: Object.fromEntries(
        required.flatMap((name) => {
          const hit = latest.get(name);
          return hit ? [[name, hit[1]]] : [];
        }),
      ),
      states: Object.fromEntries(
        required.flatMap((name) => {
          const hit = latest.get(name);
          return hit ? [[name, hit[0]]] : [];
        }),
      ),
      failed: [...states.entries()].filter(([, state]) => state === "failure").map(([name]) => name),
    };
  }

  async diff(repo: string, base: string, head: string): Promise<Uint8Array> {
    const response = await this.rest("GET", `/repos/${repo}/compare/${base}...${head}`, {
      headers: { Accept: "application/vnd.github.diff" },
    });
    return new Uint8Array(await response.arrayBuffer());
  }

  private async rest(method: string, path: string, options: Parameters<typeof send>[4] = {}): Promise<Response> {
    // Every REST call of this client is under /repos/<owner>/<name>.
    const repo = path.replace(/^\/repos\//, "");
    return send(this.fetchImpl, method, path, await (await this.of(repo)).auth.token(), options);
  }

  private async pages(path: string, params: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let page = 1; ; page += 1) {
      const rows = asList(
        await jsonValue(await this.rest("GET", path, { params: { ...params, per_page: "100", page: String(page) } })),
      );
      out.push(...rows);
      if (rows.length < 100) return out;
    }
  }

  private async issue(repo: string, number: number): Promise<Record<string, unknown> | null> {
    const response = await this.rest("GET", `/repos/${repo}/issues/${number}`, { ok404: true });
    if (response.status === 404) return null;
    const row = await jsonBody(response);
    // A transferred issue answers from another repository, and a pull request is not one.
    return row.repository_url === `${API}/repos/${repo}` && !("pull_request" in row) ? row : null;
  }
}

function pullRequest(repo: string, row: Record<string, unknown>): PullRequest {
  return {
    repo,
    number: Number(row.number),
    node_id: String(row.node_id),
    draft: Boolean(row.draft),
    state: String(row.state),
    merged: Boolean(row.merged),
    head_sha: String(asRecord(row.head).sha ?? ""),
    base_sha: String(asRecord(row.base).sha ?? ""),
    merge_commit_sha: row.merge_commit_sha == null ? null : String(row.merge_commit_sha),
    url: String(row.html_url ?? ""),
  };
}

function lineOf(row: Record<string, unknown>): number | null {
  for (const key of ["line", "original_line"] as const) {
    const value = row[key];
    if (typeof value === "number" && value > 0) return value;
  }
  return null;
}

function epoch(text: string): number {
  return Math.floor(Date.parse(text) / 1000);
}
