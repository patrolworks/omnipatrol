import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  codeServer,
  exchange,
  type Fetch,
  installation,
  manifest,
  readSecrets,
  SetupError,
  storeApp,
} from "./github-app.ts";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  type: "pkcs1",
  format: "pem",
}) as string;

function folder(): string {
  return mkdtempSync(join(tmpdir(), "patrol-app-"));
}

function fake(handler: (method: string, path: string) => Response): Fetch {
  return async (url, init) => handler(init?.method ?? "GET", new URL(url).pathname);
}

test("the manifest asks only for the permissions the bridge uses", async () => {
  const m = manifest("omnipatrol-x", "http://127.0.0.1:1/callback") as Record<string, unknown>;
  expect(m.default_permissions).toEqual({
    contents: "write",
    issues: "write",
    pull_requests: "write",
    checks: "read",
    statuses: "read",
    metadata: "read",
  });
  expect(m.public).toBe(false);
  expect((m.hook_attributes as { active: boolean }).active).toBe(false);
  expect(m.default_events).toEqual([]);
  expect(m.redirect_url).toBe("http://127.0.0.1:1/callback");
});

test("exchange stores the key privately and keeps other secrets", async () => {
  const dir = folder();
  writeFileSync(join(dir, "omnipatrol-secrets.env"), "PATROL_OMNIPATROL_PROJECT_TOKEN=keep\nPATROL_APP_ID=1\n", {
    mode: 0o600,
  });
  const fetchImpl = fake((method, path) => {
    expect([method, path]).toEqual(["POST", "/app-manifests/c0de/conversions"]);
    return Response.json(
      { id: 42, slug: "omnipatrol-x", pem: PEM, webhook_secret: "w", client_secret: "s" },
      { status: 201 },
    );
  });
  storeApp(dir, await exchange(fetchImpl, "c0de"));
  const values = readSecrets(dir);
  expect(values.PATROL_OMNIPATROL_PROJECT_TOKEN).toBe("keep");
  expect(values.PATROL_OMNIPATROL_APP_ID).toBe("42");
  expect(values.PATROL_OMNIPATROL_APP_LOGIN).toBe("omnipatrol-x[bot]");
  expect(values.PATROL_OMNIPATROL_APP_KEY_FILE).toBe(join(dir, "app.pem"));
  for (const name of ["omnipatrol-secrets.env", "app.pem"]) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(dir, "app.pem"), "utf8")).toBe(PEM);
  expect(readFileSync(join(dir, "omnipatrol-secrets.env"), "utf8")).not.toContain("PRIVATE");
});

for (const code of ["../user", "a/b", "", "a?b"]) {
  test(`exchange refuses the malformed code ${JSON.stringify(code)}`, async () => {
    await expect(
      exchange(
        fake(() => new Response("", { status: 500 })),
        code,
      ),
    ).rejects.toBeInstanceOf(SetupError);
  });
}

function installs(items: unknown[], repos: string[]): Fetch {
  return fake((_method, path) => {
    if (path === "/app/installations") return Response.json(items);
    if (path === "/app/installations/7/access_tokens") return Response.json({ token: "t" }, { status: 201 });
    expect(path).toBe("/installation/repositories");
    return Response.json({ repositories: repos.map((full_name) => ({ full_name })) });
  });
}

test("the installation is found for the owner with its repositories", async () => {
  const mine = { id: 7, account: { login: "Shiborgi" }, repository_selection: "selected" };
  const other = { id: 8, account: { login: "else" }, repository_selection: "selected" };
  expect(await installation(installs([other, mine], ["shiborgi/omnipatrol-sandbox"]), "42", PEM, "shiborgi")).toEqual([
    "7",
    ["shiborgi/omnipatrol-sandbox"],
  ]);
  expect(await installation(installs([other], []), "42", PEM, "shiborgi")).toBeNull();
});

test("an installation on all repositories is refused", async () => {
  const all = { id: 7, account: { login: "shiborgi" }, repository_selection: "all" };
  await expect(installation(installs([all], []), "42", PEM, "shiborgi")).rejects.toThrow("Only select repositories");
});

test("the callback accepts only the expected state", async () => {
  const server = codeServer("omnipatrol-x", "shiborgi");
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const page = await (await fetch(`${base}/`)).text();
    expect(page).toContain(`https://github.com/settings/apps/new?state=${server.state}`);
    expect(page).toContain("omnipatrol-x");
    expect((await fetch(`${base}/callback?code=evil&state=wrong`)).status).toBe(400);
    expect(server.code()).toBeNull();
    expect((await fetch(`${base}/callback?code=good&state=${server.state}`)).status).toBe(200);
    expect(await server.received).toBe("good");
  } finally {
    server.stop();
  }
});

test("the App of a second owner is kept beside the first, with names omnipatrol-secrets.env accepts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patrol-app-"));
  storeApp(dir, { id: 1, slug: "mine", pem: PEM });
  storeApp(dir, { id: 2, slug: "theirs", pem: `${PEM}\n` }, "_OTHER");
  const values = readSecrets(dir);
  expect([values.PATROL_OMNIPATROL_APP_ID, values.PATROL_OMNIPATROL_APP_ID_OTHER]).toEqual(["1", "2"]);
  expect(values.PATROL_OMNIPATROL_APP_LOGIN_OTHER).toBe("theirs[bot]");
  expect(values.PATROL_OMNIPATROL_APP_KEY_FILE_OTHER).toBe(join(dir, "app-other.pem"));
  // The second did not write over the first.
  expect(readFileSync(values.PATROL_OMNIPATROL_APP_KEY_FILE ?? "", "utf8")).toBe(PEM);
  expect(Object.keys(values).every((key) => /^PATROL_[A-Z_]+$/.test(key))).toBe(true);
});
