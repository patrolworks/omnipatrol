import type { Config, RepositoryBackend } from "@omnipatrol/config";
import { sha256Hex } from "@omnipatrol/kernel";
import { fetchCommits } from "../../git/fetch-commits.ts";
import { GitFailed, git, gitRun } from "../../git/publisher.ts";
import type { Publisher } from "../../reconcile/ports.ts";
import { type AgentRuntime, RuntimeProblem, RuntimeRejected } from "../../runtime/types.ts";
import type { Store } from "../../store/store.ts";
import { ForgeError } from "../github/errors.ts";
import type { CheckSummary, Code, PullRequest, PullReview, ReviewComment } from "../ports.ts";

type Local = Extract<RepositoryBackend, { kind: "local" }>;

export class LocalCode implements Code {
  constructor(
    private readonly backend: Local,
    private readonly config: Config,
    private readonly store: Store,
    private readonly runtime: AgentRuntime,
    private readonly bundle: NonNullable<Publisher["bundle"]>,
  ) {}

  private dir(): string {
    const result = gitRun.exec(["git", "-C", this.backend.path, "rev-parse", "--absolute-git-dir"], null, {
      PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    });
    if (result.code !== 0) throw new ForgeError("local repository is unavailable");
    return result.stdout.toString().trim();
  }

  async branchSha(_repo: string, branch: string): Promise<string | null> {
    const dir = this.dir();
    try {
      return git(dir, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}^{commit}`])
        .toString()
        .trim();
    } catch (error) {
      if (error instanceof GitFailed) return null;
      throw error;
    }
  }

  async defaultBranch(repo: string): Promise<[string, string]> {
    const branch = this.backend.branch;
    if (branch.startsWith("patrol/")) throw new ForgeError("local delivery branch must be outside refs/heads/patrol");
    const sha = await this.branchSha(repo, branch);
    if (!sha) throw new ForgeError(`local branch ${branch} is unavailable`);
    return [branch, sha];
  }

  async findPr(repo: string, branch: string): Promise<PullRequest | null> {
    return this.delivery(repo, branch);
  }

  private async delivery(
    repo: string,
    branch: string,
    publishedHead: string | null = null,
  ): Promise<PullRequest | null> {
    const match = /^patrol\/issue-P-([1-9]\d*)$/.exec(branch);
    if (!match) return null;
    const branchHead = await this.branchSha(repo, branch);
    const head = branchHead ?? publishedHead;
    if (!head) return null;
    const card = await this.store.getCard(`P-${match[1]}`);
    const [, base] = await this.defaultBranch(repo);
    let merged = false;
    try {
      git(this.dir(), ["merge-base", "--is-ancestor", head, base]);
      merged = true;
    } catch (error) {
      if (!(error instanceof GitFailed)) throw error;
    }
    return {
      repo,
      number: -Number(match[1]),
      node_id: branch,
      draft: card?.state !== "ready",
      state: merged || !branchHead ? "closed" : "open",
      merged,
      head_sha: head,
      base_sha: base,
      merge_commit_sha: merged ? head : null,
      url: branch,
    };
  }

  async listReviewComments(): Promise<ReviewComment[]> {
    return [];
  }

  async listReviews(): Promise<PullReview[]> {
    return [];
  }

  async fetchCommits(_repo: string, shas: readonly string[], dir: string): Promise<void> {
    await fetchCommits({ url: this.backend.path, username: "", token: "", shas, dir });
  }

  async postReview(): Promise<void> {
    throw new ForgeError("pull request reviews are posted on GitHub");
  }

  async getPr(repo: string, number: number): Promise<PullRequest> {
    const id = `P-${Math.abs(number)}`;
    const branch = `patrol/issue-${id}`;
    const approved = (await this.store.getCard(id))?.candidate_sha;
    const delivery = await this.delivery(repo, branch, approved);
    if (!delivery) throw new ForgeError(`local delivery branch ${branch} is unavailable`);
    return delivery;
  }

  async ensureDraftPr(repo: string, branch: string): Promise<PullRequest> {
    const delivery = await this.findPr(repo, branch);
    if (!delivery) throw new ForgeError("local delivery branch is unavailable");
    return delivery;
  }

  async setReady(): Promise<void> {}
  async setDraft(): Promise<void> {}

  async diff(_repo: string, base: string, head: string): Promise<Uint8Array> {
    return git(this.dir(), [
      "diff",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
      "--end-of-options",
      `${base}..${head}`,
      "--",
    ]);
  }

  async checks(repo: string, sha: string, required: readonly string[]): Promise<CheckSummary> {
    const states = await Promise.all(
      required.map(async (name) => ({ name, state: await this.check(repo, sha, name) })),
    );
    const failed = states.filter(({ state }) => state === "failure" || state === "infra");
    const pending = states.some(({ state }) => state === "pending");
    return {
      state: pending
        ? "pending"
        : failed.some(({ state }) => state === "infra")
          ? "infra"
          : failed.length
            ? "failure"
            : "success",
      ids: states.map(({ name }) => name),
      failed: failed.map(({ name }) => name),
      states: Object.fromEntries(states.map(({ name, state }) => [name, state])),
    };
  }

  private async check(repo: string, sha: string, name: string): Promise<CheckSummary["state"]> {
    const argv = this.backend.checks[name];
    if (!argv || !this.runtime.checkoutBundle) return "infra";
    const key = sha256Hex(new TextEncoder().encode(JSON.stringify([repo, sha, name, this.config.configHash])));
    const now = this.store.now();
    const timeout = this.config.runtime.build_timeout_seconds;
    await this.store.q.run(
      "INSERT INTO local_checks (id, state, deadline_at) VALUES (?, 'pending', ?) ON CONFLICT (id) DO NOTHING",
      key,
      new Date((now + timeout) * 1000),
    );
    const check = await this.store.q.get<{ state: CheckSummary["state"]; deadline: Date }>(
      "SELECT state, deadline_at AS deadline FROM local_checks WHERE id = ?",
      key,
    );
    if (!check) return "infra";
    if (check.state !== "pending") return check.state;
    const finish = async (state: "success" | "failure" | "infra") => {
      await this.store.q.run("UPDATE local_checks SET state = ? WHERE id = ?", state, key);
      return state;
    };
    if (now >= check.deadline.getTime() / 1000) return await finish("infra");
    const sandbox = checkSandbox(key);
    const turn = "check";
    try {
      const phase = await this.runtime.status(sandbox);
      if (phase === "missing") {
        await this.runtime.create({ name: sandbox, providers: [], ...this.config.sandbox(repo) });
        return "pending";
      }
      if (phase === "provisioning") return "pending";
      if (phase === "failed") return await finish("infra");
      const attempt = await this.runtime.turnState(sandbox, turn);
      if (attempt.state === "missing") {
        const checkedOut = await this.runtime.checkoutBundle(sandbox, sha, await this.bundle(repo, sha));
        if (checkedOut !== sha) return await finish("infra");
        await this.runtime.startTurn(
          sandbox,
          turn,
          argv,
          Math.max(1, Math.floor(check.deadline.getTime() / 1000) - this.store.now()),
        );
        return "pending";
      }
      if (attempt.state === "running") return "pending";
      return await finish(attempt.exit_code === 0 && !attempt.timed_out ? "success" : "failure");
    } catch (error) {
      if (error instanceof RuntimeRejected) return finish("infra");
      if (error instanceof RuntimeProblem || error instanceof ForgeError) return "pending";
      throw error;
    }
  }
}

export function checkSandbox(key: string): string {
  return `pcheck-${key.slice(0, 12)}`;
}
