/**
 * The GitHub client against the real API, on the disposable repository and Project only. PATROL_LIVE=1 plus
 * PATROL_OMNIPATROL_APP_ID, PATROL_OMNIPATROL_APP_KEY_FILE, PATROL_OMNIPATROL_APP_INSTALLATION, PATROL_OMNIPATROL_APP_LOGIN, PATROL_OMNIPATROL_PROJECT_TOKEN,
 * PATROL_LIVE_REPO, PATROL_LIVE_PROJECT (owner/number), PATROL_LIVE_OPERATOR and PATROL_LIVE_CHECKS (comma list).
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPrivate } from "../cli.ts";
import { GitHubClient } from "../forge/github/client.ts";
import { ForgeDenied } from "../forge/github/errors.ts";
import { AppAuth } from "../forge/github/http.ts";
import { GitHubProject } from "../forge/github/project.ts";
import { GitPublisher, gitRun } from "../git/publisher.ts";
import { PublishConflict } from "../reconcile/ports.ts";
import { LIVE, need } from "./support.ts";

describe.skipIf(!LIVE)("GitHub (disposable repository and Project)", () => {
  function client(): { gh: GitHubClient; project: GitHubProject; auth: AppAuth; repo: string } {
    const repo = need("PATROL_LIVE_REPO");
    const auth = new AppAuth(
      need("PATROL_OMNIPATROL_APP_ID"),
      readPrivate(need("PATROL_OMNIPATROL_APP_KEY_FILE")),
      need("PATROL_OMNIPATROL_APP_INSTALLATION"),
      (url, init) => fetch(url, init),
    );
    const gh = new GitHubClient(auth, { botLogin: need("PATROL_OMNIPATROL_APP_LOGIN") });
    const [owner, number] = need("PATROL_LIVE_PROJECT").split("/");
    const project = new GitHubProject(need("PATROL_OMNIPATROL_PROJECT_TOKEN"), gh, {
      owner: owner ?? "",
      number: Number(number),
      stageField: "Status",
      repositories: [repo],
    });
    return { gh, project, auth, repo };
  }

  async function firstItem(project: GitHubProject) {
    const items = await project.listItems();
    if (items.length === 0) throw new Error("add at least one disposable issue in Backlog");
    return items;
  }

  test("a column set back has another revision", async () => {
    const { project } = client();
    const item = (await firstItem(project)).find((candidate) => candidate.column === "Backlog");
    if (!item) throw new Error("no Backlog item");
    const before = await project.column(item.item_id);
    await project.setColumn(item.item_id, "Spec");
    await project.setColumn(item.item_id, "Backlog");
    // Back where it was, and not the same: this is what tells a return from a move that never happened.
    const after = await project.column(item.item_id);
    expect(after.column).toBe("Backlog");
    expect(after.revision).not.toBe(before.revision);
  }, 120_000);

  test("a comment is the bot's and is recovered by its marker", async () => {
    const { gh, project } = client();
    const item = (await firstItem(project))[0];
    if (!item) throw new Error("no item");
    const marker = `<!-- patrol-live ${crypto.randomUUID().replaceAll("-", "")} -->`;
    const a = await gh.upsertComment(item.repo, item.issue_number, marker, `live ${marker}`);
    const b = await gh.upsertComment(item.repo, item.issue_number, marker, `live edited ${marker}`);
    const mine = (await gh.listComments(item.repo, item.issue_number)).filter((comment) => comment.id === a);
    expect(a).toBe(b);
    expect(mine[0]?.author_is_bot).toBe(true);
    expect(mine[0]?.author).toBe(gh.botLogin(item.repo));
  }, 120_000);

  test("operational label round trip", async () => {
    const { gh, project } = client();
    const item = (await firstItem(project))[0];
    if (!item) throw new Error("no item");
    await gh.setOperationalLabel(item.repo, item.issue_number, "patrol:running");
    await gh.setOperationalLabel(item.repo, item.issue_number, null);
  }, 120_000);

  test("the operator has write permission", async () => {
    const { gh, repo } = client();
    expect(["admin", "maintain", "write"]).toContain(await gh.permission(repo, need("PATROL_LIVE_OPERATOR")));
  });

  test("checks of the default branch resolve to a known state", async () => {
    const { gh, repo } = client();
    const [, sha] = await gh.defaultBranch(repo);
    const summary = await gh.checks(repo, sha, need("PATROL_LIVE_CHECKS").split(","));
    expect(["success", "failure", "pending", "infra"]).toContain(summary.state);
  });

  test("the App cannot push to the default branch", async () => {
    const { gh, auth, repo } = client();
    const [branch, sha] = await gh.defaultBranch(repo);
    const publisher = new GitPublisher(gh, mkdtempSync(join(tmpdir(), "patrol-live-")), () => auth.token(), {
      name: "t",
      email: "t@t",
    });
    const internals = publisher as unknown as {
      sync(repo: string, token: string): Promise<string>;
      push(mirror: string, repo: string, source: string, branch: string, token: string): Promise<void>;
    };
    const mirror = await internals.sync(repo, await auth.token());
    const commit = gitRun.exec(
      ["git", "--git-dir", mirror, "commit-tree", `${sha}^{tree}`, "-p", sha, "-m", "live"],
      null,
      {
        PATH: "/usr/bin:/bin",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    );
    expect(commit.code).toBe(0);
    await expect(
      internals.push(mirror, repo, commit.stdout.toString().trim(), branch, await auth.token()),
    ).rejects.toBeInstanceOf(PublishConflict);
  }, 120_000);

  test("a repository outside the installation is denied", async () => {
    const { gh } = client();
    await expect(gh.defaultBranch("github/does-not-exist-patrol")).rejects.toBeInstanceOf(ForgeDenied);
  });
});
