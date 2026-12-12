import { expect, test } from "bun:test";
import type { RepositoryBackend } from "@omnipatrol/config";
import { ForgejoClient } from "./client.ts";

const settings: Extract<RepositoryBackend, { kind: "forgejo" }> = {
  kind: "forgejo",
  url: "https://forgejo.example.test/git",
  repository: "real/app",
  username: "patrol",
  token_env: "PATROL_OMNIPATROL_FORGEJO_TOKEN",
  operators: ["alice"],
  required_checks: ["test"],
  draft_prefix: "WIP:",
};

test("Forgejo publishes a native issue once and recovers it by its marker and author", async () => {
  const marker = "<!-- patrol-native:test:P-1 -->";
  const issue = {
    number: 7,
    html_url: "https://forgejo.example.test/git/real/app/issues/7",
    user: { login: "patrol" },
  };
  let created: (typeof issue & { body: string }) | null = null;
  let posts = 0;
  const client = new ForgejoClient(
    settings,
    "test",
    async () => new Uint8Array(),
    async (url, request) => {
      const path = new URL(url);
      expect(path.pathname).toBe("/git/api/v1/repos/real/app/issues");
      expect(new Headers(request.headers).get("authorization")).toBe("token test");
      if (request.method === "POST") {
        posts += 1;
        created = { ...issue, body: JSON.parse(String(request.body)).body };
        throw new TypeError("lost response");
      }
      expect(path.searchParams.get("state")).toBe("all");
      const imposter = { ...issue, number: 8, body: marker, user: { login: "visitor" } };
      return Response.json(created ? [imposter, created] : [imposter]);
    },
  );
  await expect(client.ensureIssue("local/app", "Issue", "Body", marker)).rejects.toThrow("TypeError");
  expect(await client.ensureIssue("local/app", "Issue", "Body", marker)).toEqual({ number: 7, url: issue.html_url });
  expect(posts).toBe(1);
});

test("Forgejo runs the PR draft protocol and reads the latest status for the exact candidate SHA", async () => {
  const sha = "a".repeat(40);
  const branch = "patrol/issue-P-1";
  let row: Record<string, unknown> | null = null;
  const client = new ForgejoClient(
    settings,
    "test",
    async () => new Uint8Array(),
    async (url, request) => {
      const path = new URL(url).pathname.replace("/git/api/v1/repos/real/app", "");
      if (path === "/pulls" && request.method === "GET") return Response.json(row ? [row] : []);
      if (path === "/pulls" || request.method === "PATCH") {
        const body = JSON.parse(String(request.body));
        if (request.method === "POST")
          expect(body).toEqual({ head: branch, base: "main", title: "WIP: Issue", body: "" });
        row = {
          id: 3,
          number: 9,
          title: body.title,
          draft: body.title.startsWith("WIP:"),
          state: "open",
          head: { ref: branch, sha, repo: { full_name: "real/app" } },
          base: { sha: "b".repeat(40) },
        };
        return Response.json(row);
      }
      if (path === "/pulls/9") return Response.json(row);
      if (path.endsWith("/collaborators/alice/permission")) return Response.json({ permission: "owner" });
      expect(path).toBe(`/commits/${sha}/statuses`);
      return Response.json([
        { id: 3, context: "test", status: "failure", updated_at: "2026-12-01T13:00:00Z" },
        { id: 4, context: "test", status: "success", updated_at: "2026-12-01T13:00:01Z" },
      ]);
    },
  );
  const pr = await client.ensureDraftPr("local/app", branch, "main", "Issue", "");
  expect(pr.draft).toBe(true);
  await client.setReady(pr);
  expect((await client.getPr("local/app", pr.number)).draft).toBe(false);
  expect(await client.permission("local/app", "alice")).toBe("admin");
  expect(await client.checks("local/app", sha, ["test"])).toEqual({
    state: "success",
    ids: ["4"],
    failed: [],
    states: { test: "success" },
    runIds: { test: "4" },
  });
});
