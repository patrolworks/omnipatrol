import { expect, test } from "bun:test";
import { ContextClient, ContextFailure } from "../../host/src/contextpatrol/client.ts";
import { DOCUMENTATION_TOOL } from "../../host/src/contextpatrol/contract/protocol.ts";
import { BASE } from "./fakes/github.ts";

const config = {
  enabled: true,
  url: "https://example.test/mcp",
  secret_env: "PATROL_CONTEXT_TOKEN",
  timeout_ms: 1000,
  max_bytes: 12000,
};
const request = { repository: "o/r", commitSha: BASE, maxBytes: 12000 };
const ok = { repository: "o/r", commitSha: BASE, markdown: "# Repository\nsnapshot", truncated: false };

function client(answer: (body: { params: { name: string; arguments: Record<string, unknown> } }) => Response) {
  const calls: string[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body.params.name);
    return answer(body);
  }) as unknown as typeof fetch;
  return { calls, client: new ContextClient(config, "token", fetchImpl) };
}

test("repository asks get_documentation for the repository at the step SHA", async () => {
  const fake = client(() => Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: ok } }));
  const data = await fake.client.repository(request, AbortSignal.timeout(1000));
  expect(new TextDecoder().decode(data ?? new Uint8Array())).toBe(ok.markdown);
  expect(fake.calls).toEqual([DOCUMENTATION_TOOL]);
});

test("an empty snapshot is null", async () => {
  const fake = client(() =>
    Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: { ...ok, markdown: "" } } }),
  );
  expect(await fake.client.repository(request, AbortSignal.timeout(1000))).toBeNull();
});

test("a snapshot from another SHA or repository is refused", async () => {
  for (const structuredContent of [
    { ...ok, commitSha: "0".repeat(40) },
    { ...ok, repository: "o/other" },
  ]) {
    const fake = client(() => Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent } }));
    await expect(fake.client.repository(request, AbortSignal.timeout(1000))).rejects.toEqual(
      new ContextFailure("sha_mismatch"),
    );
  }
});

test("an oversized, malformed or failed answer is refused", async () => {
  const cases: [Response, ConstructorParameters<typeof ContextFailure>[0]][] = [
    [
      Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: { ...ok, markdown: "🙂".repeat(4000) } } }),
      "too_large",
    ],
    [new Response("bad json"), "invalid_response"],
    [Response.json({ jsonrpc: "2.0", id: 1, result: { isError: true, structuredContent: {} } }), "mcp_error"],
    [Response.json({ jsonrpc: "2.0", id: 1, error: { message: "PRIVATE" } }), "mcp_error"],
  ];
  for (const [response, reason] of cases) {
    const fake = client(() => response);
    await expect(fake.client.repository(request, AbortSignal.timeout(1000))).rejects.toEqual(
      new ContextFailure(reason),
    );
  }
});

test("an error the server reports without structured content is an mcp error, not an invalid response", async () => {
  // What ContextPatrol sends for a commit that its mirror does not have: content and isError, nothing structured.
  const reply = () =>
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "commit not found" }], isError: true },
    });
  const fake = client(reply);
  await expect(fake.client.repository(request, AbortSignal.timeout(1000))).rejects.toEqual(
    new ContextFailure("mcp_error"),
  );
  const codebase = client(reply);
  await expect(
    codebase.client.query({ ...request, task: "t", profile: "review" }, AbortSignal.timeout(1000)),
  ).rejects.toEqual(new ContextFailure("mcp_error"));
});

test("check names both tools the typed contexts need", async () => {
  const fake = client(() =>
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [{ name: "get_codebase" }, { name: DOCUMENTATION_TOOL }] },
    }),
  );
  expect(await fake.client.check()).toBeNull();
  const onlyCodebase = client(() =>
    Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "get_codebase" }] } }),
  );
  expect(await onlyCodebase.client.check()).toBe("get_documentation missing");
});
