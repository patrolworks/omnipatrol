/**
 * What the bridge asks of the outside, in three parts: the issues where work is asked for, the code where it is
 * delivered, and an optional mirror of the board.
 */
import type { Comment } from "@omnipatrol/kernel";

export type { Comment };

export type IssueState = {
  title: string;
  body: string;
  open: boolean;
  labels: string[];
  updated_at: string;
};

/** One card as the mirror shows it. `column` is null when it was given none. */
export type MirrorItem = {
  item_id: string;
  repo: string;
  issue_number: number;
  column: string | null;
  open: boolean;
};

export function issueRef(item: { repo: string; issue_number: number }): string {
  return `${item.repo}#${item.issue_number}`;
}

export type PullRequest = {
  repo: string;
  number: number;
  node_id: string;
  draft: boolean;
  state: string;
  merged: boolean;
  head_sha: string;
  base_sha: string;
  merge_commit_sha: string | null;
  url: string;
};

export type CheckState = "success" | "failure" | "pending" | "infra";
export type CheckSummary = {
  state: CheckState;
  ids: string[];
  failed: string[];
  /** The state of each required check that has reported, by name. */
  states?: Record<string, CheckState>;
  /** The run behind each required check that has reported, by name. */
  runIds?: Record<string, string>;
};

/** `column` is `""` when the item was given none, and then so is `revision`. */
export type MirrorColumn = { column: string; revision: string };

export interface Mirror {
  listItems(): Promise<MirrorItem[]>;
  /** Show an issue on the mirror, or answer the item that already does. */
  addItem(repo: string, number: number): Promise<string>;
  /** Where an item is. `revision` is another each time the column is set, even to what it was before. */
  column(itemId: string): Promise<MirrorColumn>;
  setColumn(itemId: string, target: string): Promise<void>;
}

export interface Issues {
  /** The login the Patrol writes with in a repository. */
  botLogin(repo: string): string;
  ensureIssue?:
    | ((repo: string, title: string, body: string, marker: string) => Promise<{ number: number; url: string }>)
    | undefined;
  /** Null when there is no such issue: gone, or a pull request. */
  get(repo: string, number: number): Promise<IssueState | null>;
  listComments(repo: string, number: number): Promise<Comment[]>;
  /** Numbers whose comments changed since the instant, ISO 8601. */
  commentedSince(repo: string, since: string): Promise<number[]>;
  permission(repo: string, login: string): Promise<string>;
  upsertComment(repo: string, number: number, marker: string, body: string): Promise<number>;
  setOperationalLabel(repo: string, number: number, label: string | null): Promise<void>;
  /** Adds a label of its own, keeping every other label. Idempotent. */
  addLabel?(repo: string, number: number, label: string): Promise<void>;
  close(repo: string, number: number, reason?: "completed" | "not_planned"): Promise<void>;
}

/** One inline review comment on a pull request. `line` is null when the forge has no line. */
export type ReviewComment = {
  id: number;
  body: string;
  path: string;
  line: number | null;
  author: string;
  /** The commit the comment was made on, or null when the forge does not say. */
  commit_sha: string | null;
  /** Epoch seconds. */
  created_at: number;
};

/** One submitted review of a pull request: the body that comes with its inline comments. */
export type PullReview = {
  author: string;
  commit_sha: string | null;
  /** Epoch seconds. */
  submitted_at: number;
  body: string;
};

/** One inline comment to publish. `start_line` is set when the note covers more than one line. */
export type ReviewPost = {
  path: string;
  line: number;
  start_line: number | null;
  body: string;
};

export interface Code {
  defaultBranch(repo: string): Promise<[string, string]>;
  branchSha(repo: string, branch: string): Promise<string | null>;
  findPr(repo: string, branch: string): Promise<PullRequest | null>;
  getPr(repo: string, number: number): Promise<PullRequest>;
  listReviewComments(repo: string, number: number): Promise<ReviewComment[]>;
  /** Submitted reviews, oldest first. The `local` backend has none. */
  listReviews(repo: string, number: number): Promise<PullReview[]>;
  /** Publish inline comments on the head commit. An empty list does nothing. */
  postReview(repo: string, number: number, headSha: string, comments: readonly ReviewPost[]): Promise<void>;
  ensureDraftPr(repo: string, branch: string, base: string, title: string, body: string): Promise<PullRequest>;
  setReady(pr: PullRequest): Promise<void>;
  setDraft(pr: PullRequest): Promise<void>;
  checks(repo: string, sha: string, required: readonly string[]): Promise<CheckSummary>;
  diff(repo: string, base: string, head: string): Promise<Uint8Array>;
  /**
   * Bring exactly these commits into `dir`, with the credential of the backend and never in argv. A repository on this
   * machine is read from its own path.
   */
  fetchCommits(repo: string, shas: readonly string[], dir: string): Promise<void>;
}
