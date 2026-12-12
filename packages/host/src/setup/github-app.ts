#!/usr/bin/env bun
/**
 * Creates Patrol's GitHub App through GitHub's manifest flow. Run by `scripts/install.ts install patrol`:
 * `bun packages/host/src/setup/github-app.ts <owner>`.
 * The private key goes straight to ~/.config/patrol/app.pem (0600). Nothing secret is printed.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { signJwt } from "../forge/github/http.ts";

export const API = "https://api.github.com";
export const PERMISSIONS = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
  checks: "read",
  statuses: "read",
  metadata: "read",
} as const;

export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export function manifest(name: string, redirect: string): Record<string, unknown> {
  return {
    name,
    url: "https://github.com",
    redirect_url: redirect,
    public: false,
    hook_attributes: { url: "https://example.com/unused", active: false },
    default_events: [],
    default_permissions: PERMISSIONS,
  };
}

export function readSecrets(folder: string): Record<string, string> {
  const path = join(folder, "omnipatrol-secrets.env");
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

function writePrivate(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function putSecrets(folder: string, values: Record<string, string>): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const merged = { ...readSecrets(folder), ...values };
  writePrivate(
    join(folder, "omnipatrol-secrets.env"),
    Object.entries(merged)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
}

async function github(fetchImpl: Fetch, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/vnd.github+json");
  return fetchImpl(`${API}${path}`, { ...init, headers });
}

export type CreatedApp = { id: number; slug: string; pem: string };

export async function exchange(fetchImpl: Fetch, code: string): Promise<CreatedApp> {
  if (!/^[A-Za-z0-9_-]+$/.test(code)) throw new SetupError("invalid code");
  const response = await github(fetchImpl, `/app-manifests/${code}/conversions`, { method: "POST" });
  if (response.status !== 201) throw new SetupError(`GitHub refused the code: HTTP ${response.status}`);
  return (await response.json()) as CreatedApp;
}

/** `suffix` is `_NAME` for an owner with an account of its own (`github.apps` of omnipatrol.yaml), `""` for the one. */
export function storeApp(folder: string, app: CreatedApp, suffix = ""): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const keyFile = join(folder, `app${suffix.toLowerCase().replaceAll("_", "-")}.pem`);
  writePrivate(keyFile, app.pem);
  putSecrets(folder, {
    [`PATROL_OMNIPATROL_APP_ID${suffix}`]: String(app.id),
    [`PATROL_OMNIPATROL_APP_LOGIN${suffix}`]: `${app.slug}[bot]`,
    [`PATROL_OMNIPATROL_APP_KEY_FILE${suffix}`]: keyFile,
  });
}

type InstallationItem = { id: number; account: { login: string }; repository_selection: string };

async function okJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new SetupError(`GitHub: HTTP ${response.status}`);
  return response.json();
}

/** The owner's installation id and its repositories, or null when the App is not installed yet. */
export async function installation(
  fetchImpl: Fetch,
  appId: string,
  pem: string,
  owner: string,
  now = Math.floor(Date.now() / 1000),
): Promise<[string, string[]] | null> {
  const assertion = signJwt({ iat: now - 60, exp: now + 540, iss: appId }, pem);
  const auth = { Authorization: `Bearer ${assertion}` };
  const items = (await okJson(await github(fetchImpl, "/app/installations", { headers: auth }))) as InstallationItem[];
  for (const item of items) {
    if (item.account.login.toLowerCase() !== owner.toLowerCase()) continue;
    if (item.repository_selection !== "selected") {
      throw new SetupError("App installed on all repositories: switch to 'Only select repositories' and run again");
    }
    const token = (await okJson(
      await github(fetchImpl, `/app/installations/${item.id}/access_tokens`, { method: "POST", headers: auth }),
    )) as { token: string };
    const repos = (await okJson(
      await github(fetchImpl, "/installation/repositories", { headers: { Authorization: `Bearer ${token.token}` } }),
    )) as { repositories: { full_name: string }[] };
    return [String(item.id), repos.repositories.map((repo) => repo.full_name)];
  }
  return null;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

function sameState(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A loopback page that posts the manifest to GitHub and receives the one-time code on /callback. */
export function codeServer(name: string, owner: string) {
  const state = randomBytes(24).toString("base64url");
  let code: string | null = null;
  let resolve: (value: string) => void = () => {};
  const received = new Promise<string>((done) => {
    resolve = done;
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const html = { "Content-Type": "text/html; charset=utf-8" };
      if (request.method === "GET" && url.pathname === "/") {
        const body = escapeHtml(JSON.stringify(manifest(name, `http://127.0.0.1:${server.port}/callback`)));
        return new Response(
          `<!doctype html><meta charset="utf-8"><title>Patrol</title><h1>Patrol GitHub App</h1>` +
            `<p>Sign in to GitHub as <b>${escapeHtml(owner)}</b> before you continue.</p>` +
            `<form method="post" action="https://github.com/settings/apps/new?state=${state}">` +
            `<input type="hidden" name="manifest" value="${body}"><button>Continue on GitHub</button></form>`,
          { headers: html },
        );
      }
      if (request.method === "GET" && url.pathname === "/callback") {
        const got = url.searchParams.get("code") ?? "";
        if (got && sameState(url.searchParams.get("state") ?? "", state)) {
          code = got;
          resolve(got);
          return new Response("App created. Go back to the terminal.", { headers: html });
        }
        return new Response("invalid request", { status: 400, headers: html });
      }
      return new Response("not found", { status: 404, headers: html });
    },
  });
  return {
    state,
    port: server.port,
    received,
    code: () => code,
    stop: () => server.stop(true),
  };
}

async function main(owner: string, suffix: string): Promise<void> {
  const folder = join(homedir(), ".config/patrol");
  const fetchImpl: Fetch = (url, init) => fetch(url, init);
  if (!readSecrets(folder)[`PATROL_OMNIPATROL_APP_ID${suffix}`]) {
    const server = codeServer(`omnipatrol-${owner}`.slice(0, 34), owner);
    const url = `http://127.0.0.1:${server.port}/`;
    console.log(`  Open on THIS Mac: ${url}\n  Confirm 'Create GitHub App'. Waiting (Ctrl+C cancels)...`);
    Bun.spawn(["open", url]);
    const code = await server.received;
    server.stop();
    storeApp(folder, await exchange(fetchImpl, code), suffix);
    console.log("  App created; key saved in ~/.config/patrol");
  }
  const values = readSecrets(folder);
  const slug = (values[`PATROL_OMNIPATROL_APP_LOGIN${suffix}`] ?? "").replace(/\[bot\]$/, "");
  const pem = readFileSync(values[`PATROL_OMNIPATROL_APP_KEY_FILE${suffix}`] ?? "", "utf8");
  const id = values[`PATROL_OMNIPATROL_APP_ID${suffix}`] ?? "";
  const link = `https://github.com/apps/${slug}/installations/new`;
  console.log(`  Install only on Patrol's repositories (Only select repositories): ${link}`);
  let found = await installation(fetchImpl, id, pem, owner);
  if (found === null) Bun.spawn(["open", link]);
  while (found === null) {
    await Bun.sleep(5_000);
    found = await installation(fetchImpl, id, pem, owner);
  }
  putSecrets(folder, { [`PATROL_OMNIPATROL_APP_INSTALLATION${suffix}`]: found[0] });
  console.log(`  Installed on: ${found[1].join(", ")}`);
}

if (import.meta.main) {
  const [owner, name] = process.argv.slice(2);
  if (!owner || (name && !/^[A-Z_]+$/.test(name))) {
    console.error("usage: bun packages/host/src/setup/github-app.ts <owner> [SUFFIX]");
    process.exit(2);
  }
  main(owner, name ? `_${name}` : "").catch((exc: unknown) => {
    console.error(`ERROR: ${exc instanceof Error ? exc.message : String(exc)}`);
    process.exit(1);
  });
}
