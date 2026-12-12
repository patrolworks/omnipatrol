import type { RepositoryBackend } from "@omnipatrol/config";
import type { Comment } from "@omnipatrol/kernel";
import { fetchCommits } from "../../git/fetch-commits.ts";
import { ForgeConflict, LABELS } from "../github/errors.ts";
import { asList, asRecord } from "../github/graphql.ts";
import { type FetchLike, jsonBody, jsonValue, send } from "../github/http.ts";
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

type Forgejo = Extract<RepositoryBackend, { kind: "forgejo" }>;

export class ForgejoClient implements Issues, Code {
  private readonly root: string;

  constructor(
    private readonly options: Forgejo,
    private readonly token: string,
    private readonly gitDiff: Code["diff"],
    private readonly fetchImpl: FetchLike = fetch,
  ) {
    this.root = `${options.url.replace(/\/$/, "")}/api/v1`;
  }

  private path(repo: string, suffix = ""): string {
    return `/repos/${this.options.repository ?? repo}${suffix}`;
  }

  private rest(method: string, path: string, options: Parameters<typeof send>[4] = {}): Promise<Response> {
    return send(
      (url, init) => this.fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20000) }),
      method,
      this.root + path,
      this.token,
      { ...options, headers: { Authorization: `token ${this.token}`, Accept: "application/json" } },
    );
  }

  private async pages(path: string, params: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
    const result: Record<string, unknown>[] = [];
    for (let page = 1; ; page += 1) {
      const response = await this.rest("GET", path, { params: { ...params, page: String(page), limit: "50" } });
      const rows = asList(await jsonValue(response));
      result.push(...rows);
      const links = response.headers.get("link");
      if (rows.length === 0 || (links ? !links.includes('rel="next"') : rows.length < 50)) return result;
    }
  }

  botLogin(): string {
    return this.options.username;
  }

  async get(repo: string, number: number): Promise<IssueState | null> {
    const result = await this.rest("GET", this.path(repo, `/issues/${number}`), { ok404: true });
    if (result.status === 404) return null;
    const row = await jsonBody(result);
    if (row.pull_request != null) return null;
    return {
      title: String(row.title ?? ""),
      body: String(row.body ?? ""),
      open: row.state === "open",
      labels: asList(row.labels).map((label) => String(label.name)),
      updated_at: String(row.updated_at ?? ""),
    };
  }

  async ensureIssue(
    repo: string,
    title: string,
    body: string,
    marker: string,
  ): Promise<{ number: number; url: string }> {
    const path = this.path(repo, "/issues");
    const found = (await this.pages(path, { state: "all", type: "issues", created_by: this.options.username })).find(
      (row) =>
        row.pull_request == null &&
        asRecord(row.user).login === this.options.username &&
        String(row.body ?? "").includes(marker),
    );
    const issue =
      found ?? (await jsonBody(await this.rest("POST", path, { json: { title, body: `${body}\n\n${marker}` } })));
    return { number: Number(issue.number), url: String(issue.html_url ?? "") };
  }

  async listComments(repo: string, number: number): Promise<Comment[]> {
    const rows = await this.pages(this.path(repo, `/issues/${number}/comments`));
    return rows
      .filter((row) => asRecord(row.user).login)
      .map((row) => ({
        id: Number(row.id),
        author: String(asRecord(row.user).login),
        author_is_bot: false,
        body: String(row.body ?? ""),
        created_at: Date.parse(String(row.created_at)) / 1000,
        updated_at: Date.parse(String(row.updated_at)) / 1000,
      }));
  }

  async commentedSince(repo: string, since: string): Promise<number[]> {
    const rows = await this.pages(this.path(repo, "/issues/comments"), { since });
    return [
      ...new Set(
        rows
          .filter((row) => !row.pull_request_url)
          .map((row) =>
            Number(
              String(row.issue_url ?? "")
                .split("/")
                .at(-1),
            ),
          )
          .filter((number) => number > 0),
      ),
    ];
  }

  async permission(repo: string, login: string): Promise<string> {
    const response = await this.rest("GET", this.path(repo, `/collaborators/${encodeURIComponent(login)}/permission`), {
      ok404: true,
    });
    if (response.status === 404) return "none";
    const permission = String((await jsonBody(response)).permission ?? "none");
    return permission === "owner" ? "admin" : permission;
  }

  async upsertComment(repo: string, number: number, marker: string, body: string): Promise<number> {
    const old = (await this.listComments(repo, number)).find(
      (comment) => comment.author === this.options.username && comment.body.includes(marker),
    );
    if (old) {
      await this.rest("PATCH", this.path(repo, `/issues/comments/${old.id}`), { json: { body } });
      return old.id;
    }
    return Number(
      (await jsonBody(await this.rest("POST", this.path(repo, `/issues/${number}/comments`), { json: { body } }))).id,
    );
  }

  async setOperationalLabel(repo: string, number: number, label: string | null): Promise<void> {
    const path = this.path(repo, `/issues/${number}/labels`);
    const current = await this.pages(path);
    if (label && !current.some((row) => row.name === label)) {
      const labels = this.path(repo, "/labels");
      let entry = (await this.pages(labels)).find((row) => row.name === label);
      if (!entry) entry = await jsonBody(await this.rest("POST", labels, { json: { name: label, color: "ededed" } }));
      await this.rest("POST", path, { json: { labels: [Number(entry.id)] } });
    }
    for (const row of current) {
      if (row.name !== label && (LABELS as readonly string[]).includes(String(row.name)))
        await this.rest("DELETE", `${path}/${row.id}`, { ok404: true });
    }
  }

  async addLabel(repo: string, number: number, label: string): Promise<void> {
    const path = this.path(repo, `/issues/${number}/labels`);
    const current = await this.pages(path);
    if (current.some((row) => row.name === label)) return;
    const labels = this.path(repo, "/labels");
    let entry = (await this.pages(labels)).find((row) => row.name === label);
    if (!entry) entry = await jsonBody(await this.rest("POST", labels, { json: { name: label, color: "ededed" } }));
    await this.rest("POST", path, { json: { labels: [Number(entry.id)] } });
  }

  async close(repo: string, number: number): Promise<void> {
    await this.rest("PATCH", this.path(repo, `/issues/${number}`), { json: { state: "closed" } });
  }

  async defaultBranch(repo: string): Promise<[string, string]> {
    const row = await jsonBody(await this.rest("GET", this.path(repo)));
    const branch = String(row.default_branch ?? "");
    const sha = await this.branchSha(repo, branch);
    if (!branch || !sha) throw new ForgeConflict(`${repo} has no default branch commit`);
    return [branch, sha];
  }

  async branchSha(repo: string, branch: string): Promise<string | null> {
    const response = await this.rest("GET", this.path(repo, `/branches/${encodeURIComponent(branch)}`), {
      ok404: true,
    });
    if (response.status === 404) return null;
    const commit = asRecord((await jsonBody(response)).commit);
    return String(commit.id ?? "") || null;
  }

  async findPr(repo: string, branch: string): Promise<PullRequest | null> {
    const fullName = this.options.repository ?? repo;
    const row = (await this.pages(this.path(repo, "/pulls"), { state: "open" })).find((item) => {
      const head = asRecord(item.head);
      return head.ref === branch && asRecord(head.repo).full_name === fullName;
    });
    return row ? pull(repo, row) : null;
  }

  async getPr(repo: string, number: number): Promise<PullRequest> {
    return pull(repo, await jsonBody(await this.rest("GET", this.path(repo, `/pulls/${number}`))));
  }

  async fetchCommits(repo: string, shas: readonly string[], dir: string): Promise<void> {
    await fetchCommits({
      url: `${this.options.url.replace(/\/$/, "")}/${this.options.repository ?? repo}.git`,
      username: this.options.username,
      token: this.token,
      shas,
      dir,
    });
  }

  async postReview(repo: string, number: number, headSha: string, comments: readonly ReviewPost[]): Promise<void> {
    if (comments.length === 0) return;
    await this.rest("POST", this.path(repo, `/pulls/${number}/reviews`), {
      json: {
        commit_id: headSha,
        event: "COMMENT",
        body: "",
        comments: comments.map((comment) => ({ path: comment.path, body: comment.body, new_position: comment.line })),
      },
    });
  }

  async listReviewComments(repo: string, number: number): Promise<ReviewComment[]> {
    const rows = await this.pages(this.path(repo, `/pulls/${number}/comments`));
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
          created_at: seconds(String(row.created_at ?? "")),
        },
      ];
    });
  }

  async listReviews(repo: string, number: number): Promise<PullReview[]> {
    const rows = await this.pages(this.path(repo, `/pulls/${number}/reviews`));
    return rows.flatMap((row) => {
      const author = String(asRecord(row.user).login ?? "");
      const submitted = String(row.submitted_at ?? "");
      if (!author || !submitted || String(row.state ?? "").toUpperCase() === "PENDING") return [];
      return [
        {
          author,
          commit_sha: row.commit_id == null ? null : String(row.commit_id),
          submitted_at: seconds(submitted),
          body: String(row.body ?? ""),
        },
      ];
    });
  }

  async ensureDraftPr(repo: string, branch: string, base: string, title: string, body: string): Promise<PullRequest> {
    const existing = await this.findPr(repo, branch);
    if (existing) {
      if (!existing.draft) {
        await this.setDraft(existing);
        return this.getPr(repo, existing.number);
      }
      return existing;
    }
    const created = pull(
      repo,
      await jsonBody(
        await this.rest("POST", this.path(repo, "/pulls"), {
          json: { head: branch, base, title: `${this.options.draft_prefix} ${title}`, body },
        }),
      ),
    );
    if (!created.draft) throw new ForgeConflict("Forgejo draft prefix does not match server configuration");
    return created;
  }

  async setReady(pr: PullRequest): Promise<void> {
    await this.setDraftMode(pr, false);
  }
  async setDraft(pr: PullRequest): Promise<void> {
    await this.setDraftMode(pr, true);
  }

  private async setDraftMode(pr: PullRequest, draft: boolean): Promise<void> {
    const path = this.path(pr.repo, `/pulls/${pr.number}`);
    const row = await jsonBody(await this.rest("GET", path));
    const prefix = this.options.draft_prefix;
    const title = String(row.title ?? "");
    const unprefixed = title.toLowerCase().startsWith(prefix.toLowerCase())
      ? title.slice(prefix.length).trimStart()
      : title;
    const next = draft ? `${prefix} ${unprefixed}` : unprefixed;
    const changed = next === title ? row : await jsonBody(await this.rest("PATCH", path, { json: { title: next } }));
    if (Boolean(changed.draft) !== draft)
      throw new ForgeConflict("Forgejo draft prefix does not match server configuration");
  }

  async checks(repo: string, sha: string, required: readonly string[]): Promise<CheckSummary> {
    const rows = await this.pages(this.path(repo, `/commits/${sha}/statuses`), { sort: "recentupdate" });
    rows.sort(
      (left, right) =>
        Date.parse(String(right.updated_at)) - Date.parse(String(left.updated_at)) ||
        Number(right.id) - Number(left.id),
    );
    const latest = required.map((name) => ({ name, row: rows.find((row) => row.context === name) }));
    const failed = latest.filter(({ row }) => ["failure", "error"].includes(String(row?.status)));
    return {
      state: failed.length ? "failure" : latest.every(({ row }) => row?.status === "success") ? "success" : "pending",
      ids: latest.flatMap(({ row }) => (row ? [String(row.id)] : [])),
      failed: failed.map(({ name }) => name),
      states: Object.fromEntries(
        latest.flatMap(({ name, row }) => {
          if (!row) return [];
          const status = String(row.status);
          const state: CheckState = ["failure", "error"].includes(status)
            ? "failure"
            : status === "success"
              ? "success"
              : "pending";
          return [[name, state]];
        }),
      ),
      runIds: Object.fromEntries(latest.flatMap(({ name, row }) => (row ? [[name, String(row.id)]] : []))),
    };
  }

  diff(repo: string, base: string, head: string): Promise<Uint8Array> {
    return this.gitDiff(repo, base, head);
  }
}

function lineOf(row: Record<string, unknown>): number | null {
  for (const key of ["line", "line_num", "original_line"] as const) {
    const value = row[key];
    if (typeof value === "number" && value > 0) return value;
  }
  return null;
}

function pull(repo: string, row: Record<string, unknown>): PullRequest {
  return {
    repo,
    number: Number(row.number),
    node_id: String(row.id),
    draft: Boolean(row.draft),
    state: String(row.state),
    merged: Boolean(row.merged),
    head_sha: String(asRecord(row.head).sha ?? ""),
    base_sha: String(asRecord(row.base).sha ?? ""),
    merge_commit_sha: row.merge_commit_sha == null ? null : String(row.merge_commit_sha),
    url: String(row.html_url ?? ""),
  };
}

function seconds(text: string): number {
  return Math.floor(Date.parse(text) / 1000);
}
