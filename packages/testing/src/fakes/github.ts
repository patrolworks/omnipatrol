/** In-memory GitHub: the issues, the code and the Project that mirrors the board. */

import type {
  CheckSummary,
  IssueState,
  MirrorColumn,
  MirrorItem,
  PullRequest,
  PullReview,
  ReviewComment,
  ReviewPost,
} from "@omnipatrol/host";
import { ForgeConflict, ForgeError } from "@omnipatrol/host";
import type { Comment } from "@omnipatrol/kernel";

export const BASE = "b".repeat(40);
export const NEWBASE = "d".repeat(40);

export type Issue = {
  number: number;
  repo: string;
  title: string;
  body: string;
  status: string | null;
  state: string;
  labels: string[];
  comments: Comment[];
  on_board: boolean;
  updated_at: string;
  closeReason?: "completed" | "not_planned" | undefined;
};

export class FakeForge {
  readonly enabled = true;
  private readonly login = "patrol[bot]";
  botLogin(_repo?: string): string {
    return this.login;
  }
  readonly issues = new Map<string, Issue>();
  prs: PullRequest[] = [];
  readonly branches = new Map<string, string>();
  defaultBranchSha = BASE;
  check: CheckSummary = { state: "success", ids: ["check:1"], failed: [] };
  readonly perms = new Map<string, string>([["alice", "write"]]);
  readonly calls: string[] = [];
  private readonly reviews = new Map<string, ReviewComment[]>();
  readonly checkedShas: string[] = [];
  /** When on, a commit nobody called `knowCommit` on has no checks yet: pending, as on a real forge. */
  strictChecks = false;
  private readonly knownCommits = new Set<string>();

  knowCommit(sha: string): void {
    this.knownCommits.add(sha);
  }
  readonly status_log: [number, string][] = [];
  diffBytes = new TextEncoder().encode("diff --git a/src/x b/src/x\n");
  private fails: [string, Error, boolean][] = [];
  private cid = 100;
  private readonly revisions = new WeakMap<Issue, number>();
  private revision = 0;
  /** The seconds a new comment is stamped with. */
  clock: () => number = () => 1;

  add(n: number, fields: Partial<Issue> = {}): Issue {
    const issue: Issue = {
      repo: "o/r",
      title: "Title",
      body: "Body",
      status: "Backlog",
      state: "OPEN",
      labels: [],
      comments: [],
      on_board: true,
      updated_at: "",
      ...fields,
      number: n,
    };
    this.stamp(issue);
    this.issues.set(`${issue.repo}#${n}`, issue);
    return issue;
  }

  /** As GitHub does, each time the column is set it has another revision, whoever sets it. */
  private stamp(issue: Issue): void {
    let status = issue.status;
    Object.defineProperty(issue, "status", {
      enumerable: true,
      get: () => status,
      set: (next: string | null) => {
        status = next;
        this.revision += 1;
        this.revisions.set(issue, this.revision);
      },
    });
  }

  review(
    repo: string,
    number: number,
    body: string,
    path: string,
    line: number | null = null,
    author = "github-actions[bot]",
    commitSha: string | null = null,
  ): void {
    this.cid += 1;
    const key = `${repo}#${number}`;
    const notes = this.reviews.get(key) ?? [];
    notes.push({ id: this.cid, body, path, line, author, commit_sha: commitSha, created_at: this.clock() });
    this.reviews.set(key, notes);
  }

  private readonly submitted = new Map<string, PullReview[]>();

  /** A submitted review of a pull request, as `listReviews` returns it. */
  submitReview(repo: string, number: number, author: string, commitSha: string | null, body = ""): void {
    this.cid += 1;
    const key = `${repo}#${number}`;
    const rows = this.submitted.get(key) ?? [];
    rows.push({ author, commit_sha: commitSha, submitted_at: this.clock(), body });
    this.submitted.set(key, rows);
  }

  async listReviews(repo: string, number: number): Promise<PullReview[]> {
    this.maybe("list_reviews");
    return [...(this.submitted.get(`${repo}#${number}`) ?? [])];
  }

  say(key: string, body: string, author = "alice", edited = false, bot = false): number {
    this.cid += 1;
    const issue = this.conversation(key);
    const at = this.clock();
    const updated_at = edited ? at + 1 : at;
    issue.comments.push({ id: this.cid, author, author_is_bot: bot, body, created_at: at, updated_at });
    return this.cid;
  }

  /** A pull request has its own conversation; GitHub shares the issue endpoint, so the fake keeps an entry per PR. */
  private conversation(key: string): Issue {
    const found = this.issues.get(key);
    if (found) return found;
    const [repo = "o/r", raw = "0"] = key.split("#");
    const number = Number(raw);
    const pr = this.prs.find((row) => row.repo === repo && row.number === number);
    if (!pr) throw new ForgeError(`missing issue ${key}`);
    const issue: Issue = {
      repo,
      title: `PR ${number}`,
      body: "",
      status: "Backlog",
      state: "OPEN",
      labels: [],
      comments: [],
      on_board: false,
      updated_at: "",
      number,
    };
    this.issues.set(key, issue);
    return issue;
  }

  botComments(key: string): string[] {
    return this.issue(key)
      .comments.filter((comment) => comment.author === this.login)
      .map((comment) => comment.body);
  }

  failNext(op: string, exc: Error, afterEffect = false): void {
    this.fails.push([op, exc, afterEffect]);
  }

  setPr(n: number, fields: Partial<PullRequest>): void {
    this.prs = this.prs.map((pr) => (pr.number === n ? { ...pr, ...fields } : pr));
  }

  async listItems(): Promise<MirrorItem[]> {
    this.maybe("list_items");
    return [...this.issues.entries()]
      .filter(([, issue]) => issue.on_board)
      .map(([key, issue]) => ({
        item_id: `item-${key}`,
        repo: issue.repo,
        issue_number: issue.number,
        column: issue.status,
        open: issue.state === "OPEN",
      }));
  }

  /** As GitHub does: adding an issue that is already there answers its item. */
  async addItem(repo: string, number: number): Promise<string> {
    this.maybe("add_item");
    const issue = this.issue(`${repo}#${number}`);
    if (!issue.on_board) {
      issue.on_board = true;
      issue.status = null;
    }
    return `item-${repo}#${number}`;
  }

  async get(repo: string, number: number): Promise<IssueState | null> {
    this.maybe("get_issue");
    // GitHub's issue endpoint answers for pull requests too, but the bridge treats them apart.
    if (this.prs.some((pr) => pr.repo === repo && pr.number === number)) return null;
    const issue = this.issues.get(`${repo}#${number}`);
    if (!issue) return null;
    return {
      title: issue.title,
      body: issue.body,
      open: issue.state === "OPEN",
      labels: [...issue.labels],
      updated_at: issue.updated_at,
    };
  }

  async commentedSince(repo: string, since: string): Promise<number[]> {
    this.maybe("commented_since");
    const from = Date.parse(since) / 1000;
    return [...this.issues.values()]
      .filter((issue) => issue.repo === repo && issue.comments.some((comment) => comment.updated_at >= from))
      .map((issue) => issue.number);
  }

  async column(itemId: string): Promise<MirrorColumn> {
    const issue = this.issue(itemId.slice("item-".length));
    return {
      column: issue.status ?? "",
      revision: issue.status === null ? "" : String(this.revisions.get(issue) ?? 0),
    };
  }

  async setColumn(itemId: string, target: string): Promise<void> {
    this.maybe("set_status");
    const issue = this.issue(itemId.slice("item-".length));
    issue.status = target;
    this.status_log.push([issue.number, target]);
    this.maybe("set_status", true);
  }

  async listComments(repo: string, n: number): Promise<Comment[]> {
    this.maybe("list_comments");
    return [...this.conversation(`${repo}#${n}`).comments];
  }

  async permission(_repo: string, login: string): Promise<string> {
    return this.perms.get(login.toLowerCase()) ?? "none";
  }

  async upsertComment(repo: string, n: number, marker: string, body: string): Promise<number> {
    this.maybe("upsert_comment");
    const comments = this.issue(`${repo}#${n}`).comments;
    const index = comments.findIndex((comment) => comment.author === this.login && comment.body.includes(marker));
    if (index >= 0) {
      const current = comments[index];
      if (current) comments[index] = { ...current, body };
      this.maybe("upsert_comment", true);
      return currentId(comments[index]);
    }
    this.cid += 1;
    comments.push({ id: this.cid, author: this.login, author_is_bot: true, body, created_at: 1, updated_at: 1 });
    this.maybe("upsert_comment", true);
    return this.cid;
  }

  readonly addedLabels: [string, number, string][] = [];

  async addLabel(repo: string, n: number, label: string): Promise<void> {
    this.maybe("add_label");
    const issue = this.issue(`${repo}#${n}`);
    if (!issue.labels.includes(label)) issue.labels.push(label);
    this.addedLabels.push([repo, n, label]);
  }

  async setOperationalLabel(repo: string, n: number, label: string | null): Promise<void> {
    this.maybe("set_operational_label");
    const issue = this.issue(`${repo}#${n}`);
    issue.labels = issue.labels.filter((name) => !name.startsWith("patrol:"));
    if (label) issue.labels.push(label);
  }

  async defaultBranch(_repo: string): Promise<[string, string]> {
    await sleep(0.01);
    this.maybe("default_branch");
    return ["main", this.defaultBranchSha];
  }

  async branchSha(repo: string, branch: string): Promise<string | null> {
    return this.branches.get(`${repo}\0${branch}`) ?? null;
  }

  async findPr(repo: string, branch: string): Promise<PullRequest | null> {
    const found = this.prs.filter((pr) => pr.repo === repo && pr.state === "open" && pr.node_id.endsWith(branch));
    if (found.length > 1) throw new ForgeConflict("two");
    return found[0] ?? null;
  }

  async listReviewComments(repo: string, number: number): Promise<ReviewComment[]> {
    this.maybe("list_review_comments");
    return [...(this.reviews.get(`${repo}#${number}`) ?? [])];
  }

  readonly postedReviews: { repo: string; number: number; headSha: string; comments: ReviewPost[] }[] = [];

  async postReview(repo: string, number: number, headSha: string, comments: readonly ReviewPost[]): Promise<void> {
    this.maybe("post_review");
    this.postedReviews.push({ repo, number, headSha, comments: comments.map((comment) => ({ ...comment })) });
    for (const comment of comments) this.review(repo, number, comment.body, comment.path, comment.line, this.login);
  }

  async getPr(repo: string, number: number): Promise<PullRequest> {
    this.maybe("get_pr");
    const found = this.prs.find((pr) => pr.repo === repo && pr.number === number);
    if (!found) throw new ForgeError(`missing pull request ${number}`);
    return found;
  }

  async ensureDraftPr(
    repo: string,
    branch: string,
    _base: string,
    _title: string,
    _body: string,
  ): Promise<PullRequest> {
    this.maybe("ensure_draft_pr");
    const existing = await this.findPr(repo, branch);
    if (existing) return existing;
    const pr: PullRequest = {
      repo,
      // Pull requests share the issue sequence on GitHub; the fake keeps them apart so a PR comment
      // never maps to the card issue with the same number.
      number: 1000 + this.prs.length,
      node_id: `${repo}:${branch}`,
      draft: true,
      state: "open",
      merged: false,
      head_sha: this.branches.get(`${repo}\0${branch}`) ?? "c".repeat(40),
      base_sha: this.defaultBranchSha,
      merge_commit_sha: null,
      url: "https://pr",
    };
    this.prs.push(pr);
    this.maybe("ensure_draft_pr", true);
    return pr;
  }

  async setReady(pr: PullRequest): Promise<void> {
    this.maybe("set_ready");
    this.setPr(pr.number, { draft: false });
  }

  async setDraft(pr: PullRequest): Promise<void> {
    this.maybe("set_draft");
    this.setPr(pr.number, { draft: true });
  }

  async checks(_repo: string, sha: string, _required: readonly string[]): Promise<CheckSummary> {
    this.checkedShas.push(sha);
    this.maybe("checks");
    if (this.strictChecks && !this.knownCommits.has(sha)) return { state: "pending", ids: [], failed: [] };
    return this.check;
  }

  readonly fetched: { repo: string; shas: string[]; dir: string }[] = [];
  /** What `fetchCommits` does, so a test can make the fetch fail. */
  fetchHook: ((repo: string, shas: readonly string[], dir: string) => Promise<void>) | null = null;

  async fetchCommits(repo: string, shas: readonly string[], dir: string): Promise<void> {
    this.fetched.push({ repo, shas: [...shas], dir });
    await this.fetchHook?.(repo, shas, dir);
  }

  async diff(_repo: string, _base: string, _head: string): Promise<Uint8Array> {
    this.maybe("diff");
    return this.diffBytes;
  }

  async close(repo: string, n: number, reason?: "completed" | "not_planned"): Promise<void> {
    this.maybe("close_issue");
    const issue = this.issue(`${repo}#${n}`);
    issue.state = "CLOSED";
    issue.closeReason = reason;
  }

  private issue(key: string): Issue {
    const found = this.issues.get(key);
    if (!found) throw new ForgeError(`missing issue ${key}`);
    return found;
  }

  private maybe(op: string, after = false): void {
    if (!after) this.calls.push(op);
    const index = this.fails.findIndex(([name, , later]) => name === op && later === after);
    if (index < 0) return;
    const row = this.fails[index];
    this.fails.splice(index, 1);
    if (row) throw row[1];
  }
}

function currentId(comment: Comment | undefined): number {
  return comment?.id ?? 0;
}

function sleep(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}
