import { expect, test } from "bun:test";
import { GitHubClient } from "./client.ts";
import { COLUMNS, ForgeConflict, ForgeDenied, ForgeUnavailable } from "./errors.ts";
import { GitHubProject } from "./project.ts";

function response(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
}

test("429 waits and 401 does not", async () => {
  const calls: string[] = [];
  const fetchImpl = async (url: string) => {
    calls.push(url);
    return url.includes("/limited") ? response(429, {}, { "retry-after": "12" }) : response(401, {});
  };
  const client = new GitHubClient({ token: async () => "tok" }, { botLogin: "bot", fetchImpl });
  await expect(client.branchSha("o/r", "limited")).rejects.toBeInstanceOf(ForgeUnavailable);
  await expect(client.permission("o/r", "someone")).rejects.toBeInstanceOf(ForgeDenied);
  expect(calls).toHaveLength(2);
});

test("409 is a conflict and the body is redacted", async () => {
  const fetchImpl = async () => response(409, "bearer sk-abcdefghijklmnopqrstuvwxyz");
  const client = new GitHubClient({ token: async () => "tok" }, { botLogin: "bot", fetchImpl });
  try {
    await client.close("o/r", 1);
    throw new Error("expected conflict");
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeConflict);
    expect(String(error)).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    expect(String(error)).toContain("[redacted]");
  }
});

test("checks prefer failure over infra and pending", async () => {
  const fetchImpl = async (url: string) => {
    if (url.includes("check-runs")) {
      return response(200, {
        check_runs: [
          { id: 1, name: "unit", status: "completed", conclusion: "success" },
          { id: 2, name: "e2e", status: "completed", conclusion: "timed_out" },
          { id: 3, name: "lint", status: "completed", conclusion: "failure" },
        ],
      });
    }
    return response(200, { statuses: [{ id: 4, context: "unit", state: "pending" }] });
  };
  const client = new GitHubClient({ token: async () => "tok" }, { botLogin: "bot", fetchImpl });
  const summary = await client.checks("o/r", "a".repeat(40), ["unit", "e2e", "lint", "missing"]);
  expect(summary.state).toBe("failure");
  expect(summary.failed).toEqual(["lint"]);
  expect(summary.ids).toContain("check:2");
});

const PROJECT_FOUND = {
  data: {
    repositoryOwner: {
      __typename: "User",
      login: "o",
      projectV2: {
        id: "p",
        field: {
          id: "f",
          options: ["Backlog", "Spec", "Plan", "Build", "Done", "Deploy"].map((name) => ({ id: name, name })),
        },
      },
    },
  },
};

test("a column is read with its revision, and set by the option of its name", async () => {
  const moved: unknown[] = [];
  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { option?: string } };
    if (query.includes("repositoryOwner")) return response(200, PROJECT_FOUND);
    if (query.startsWith("mutation")) moved.push(variables.option);
    return response(200, {
      data: { node: { fieldValueByName: { name: "Backlog", updatedAt: "2026-11-29T10:00:30Z" } } },
    });
  };
  const project = new GitHubProject("project", new GitHubClient({ token: async () => "tok" }, { botLogin: "bot" }), {
    owner: "o",
    number: 1,
    stageField: "Status",
    repositories: ["o/r"],
    fetchImpl,
  });
  expect(await project.column("item")).toEqual({ column: "Backlog", revision: "2026-11-29T10:00:30Z" });
  await project.setColumn("item", "Spec");
  expect(moved).toEqual(["Spec"]);
});

test("an issue is only what is an issue of that repository", async () => {
  const rows: Record<string, unknown> = {
    "1": { repository_url: "https://api.github.com/repos/o/r", state: "open", title: "T", body: null, labels: [] },
    "2": { repository_url: "https://api.github.com/repos/o/r", state: "open", pull_request: {} },
    "3": { repository_url: "https://api.github.com/repos/o/other", state: "open" },
  };
  const fetchImpl = async (url: string) => {
    const row = rows[url.split("/").at(-1) as string];
    return row ? response(200, row) : response(404, {});
  };
  const client = new GitHubClient({ token: async () => "tok" }, { botLogin: "bot", fetchImpl });
  expect(await client.get("o/r", 1)).toMatchObject({ title: "T", body: "", open: true });
  expect(await client.get("o/r", 2)).toBeNull();
  expect(await client.get("o/r", 3)).toBeNull();
  expect(await client.get("o/r", 4)).toBeNull();
});

test("the issues with new comments are read once each, from the comments of the repository", async () => {
  const seen: string[] = [];
  const fetchImpl = async (url: string) => {
    seen.push(url);
    const issue = (n: number) => ({ issue_url: `https://api.github.com/repos/o/r/issues/${n}` });
    return response(200, [issue(7), issue(9), issue(7)]);
  };
  const client = new GitHubClient({ token: async () => "tok" }, { botLogin: "bot", fetchImpl });
  expect(await client.commentedSince("o/r", "2026-11-28T00:00:00Z")).toEqual([7, 9]);
  expect(seen[0]).toContain("/repos/o/r/issues/comments?");
  expect(seen[0]).toContain("since=2026-11-28");
});

test("an issue the project token cannot see says what to do", async () => {
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/graphql")) {
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      if (query.includes("repositoryOwner"))
        return response(200, {
          data: {
            repositoryOwner: {
              __typename: "User",
              login: "o",
              projectV2: {
                id: "p",
                field: {
                  id: "f",
                  options: ["Backlog", "Spec", "Plan", "Build", "Done", "Deploy"].map((name) => ({ id: name, name })),
                },
              },
            },
          },
        });
      return response(200, {
        errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node with the global id of 'I_x'." }],
      });
    }
    return response(200, { repository_url: "https://api.github.com/repos/o/r", node_id: "I_x", state: "open" });
  };
  const client = new GitHubClient({ token: async () => "tok" }, { botLogin: "bot", fetchImpl });
  const project = new GitHubProject("project", client, {
    owner: "o",
    number: 3,
    stageField: "Status",
    repositories: ["o/r"],
    fetchImpl,
  });
  await expect(project.addItem("o/r", 5)).rejects.toThrow(
    "the project token cannot see o/r#5: add it to project 3 by hand, or turn on the project's Auto-add workflow",
  );
});

test("each repository is spoken to with the account of its owner", async () => {
  const seen: string[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const auth = String(((init?.headers ?? {}) as Record<string, string>).Authorization);
    seen.push(`${auth} ${init?.method} ${url.replace("https://api.github.com", "")}`);
    if (url.includes("/comments?"))
      return response(200, [
        { id: 7, user: { login: "other[bot]" }, body: "<!-- m -->", created_at: "", updated_at: "" },
      ]);
    return response(200, { data: {}, id: 7 });
  };
  const client = new GitHubClient(
    { token: async () => "mine" },
    {
      botLogin: "mine[bot]",
      fetchImpl,
      account: (repo) =>
        repo.startsWith("other/") ? { auth: { token: async () => "theirs" }, botLogin: "other[bot]" } : null,
    },
  );
  expect([client.botLogin("o/r"), client.botLogin("other/r")]).toEqual(["mine[bot]", "other[bot]"]);
  await client.close("o/r", 1);
  await client.upsertComment("other/r", 1, "<!-- m -->", "body");
  await client.setReady({ repo: "other/r", node_id: "n" } as Parameters<typeof client.setReady>[0]);
  expect(seen[0]).toStartWith("Bearer mine PATCH /repos/o/r/issues/1");
  expect(seen.slice(1).every((line) => line.startsWith("Bearer theirs "))).toBe(true);
  // Its own comment is found by the login of that account, and updated.
  expect(seen.some((line) => line.includes("PATCH /repos/other/r/issues/comments/7"))).toBe(true);
});

test("a card the project token cannot read is passed over, and still counts as listed", async () => {
  const said: string[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (!url.endsWith("/graphql")) return response(200, []);
    const { query } = JSON.parse(String(init?.body)) as { query: string };
    if (query.includes("repositoryOwner")) return response(200, PROJECT_FOUND);
    return response(200, {
      data: { node: { items: { nodes: [{ id: "x1", type: "REDACTED" }], pageInfo: { hasNextPage: false } } } },
    });
  };
  const project = new GitHubProject("project", new GitHubClient({ token: async () => "tok" }, { botLogin: "bot" }), {
    owner: "o",
    number: 1,
    stageField: "Status",
    repositories: ["o/r"],
    fetchImpl,
    log: (message) => said.push(message),
  });
  const hidden = { item_id: "x1", repo: "", issue_number: 0, column: null, open: false };
  expect(await project.listItems()).toEqual([hidden]);
  expect(await project.listItems()).toEqual([hidden]);
  expect(said).toHaveLength(1);
});

test("the columns are the five of the work, and a Project without a Deploy option is enough", async () => {
  expect([...COLUMNS]).toEqual(["Backlog", "Spec", "Plan", "Build", "Done"]);
  const moved: unknown[] = [];
  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { option?: string } };
    if (query.includes("repositoryOwner"))
      return response(200, {
        data: {
          repositoryOwner: {
            __typename: "User",
            login: "o",
            projectV2: {
              id: "p",
              field: {
                id: "f",
                options: ["Backlog", "Spec", "Plan", "Build", "Done"].map((name) => ({ id: name, name })),
              },
            },
          },
        },
      });
    if (query.startsWith("mutation")) moved.push(variables.option);
    return response(200, {
      data: { node: { fieldValueByName: { name: "Backlog", updatedAt: "2026-11-29T10:00:30Z" } } },
    });
  };
  const project = new GitHubProject("project", new GitHubClient({ token: async () => "tok" }, { botLogin: "bot" }), {
    owner: "o",
    number: 1,
    stageField: "Status",
    repositories: ["o/r"],
    fetchImpl,
  });
  await project.setColumn("item", "Spec");
  expect(moved).toEqual(["Spec"]);
});
