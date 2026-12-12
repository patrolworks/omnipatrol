import { createSign } from "node:crypto";
import { redact } from "../../tracepatrol/redact.ts";
import { API, ForgeConflict, ForgeDenied, ForgeError, ForgeUnavailable } from "./errors.ts";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface InstallationAuth {
  token(): Promise<string>;
}

export class AppAuth implements InstallationAuth {
  private tokenValue = "";
  private expires = 0;

  constructor(
    readonly appId: string,
    private readonly keyPem: string,
    readonly installationId: string,
    private readonly fetchImpl: FetchLike,
  ) {}

  async token(): Promise<string> {
    const now = Date.now() / 1000;
    if (this.expires - now < 300) {
      const assertion = signJwt(
        { iat: Math.floor(now) - 60, exp: Math.floor(now) + 540, iss: this.appId },
        this.keyPem,
      );
      const response = await send(
        this.fetchImpl,
        "POST",
        `/app/installations/${this.installationId}/access_tokens`,
        assertion,
      );
      const data = await jsonBody(response);
      this.tokenValue = String(data.token ?? "");
      this.expires = Date.parse(String(data.expires_at ?? "")) / 1000;
    }
    return this.tokenValue;
  }
}

export async function send(
  fetchImpl: FetchLike,
  method: string,
  path: string,
  token: string,
  options: { ok404?: boolean; json?: unknown; headers?: Record<string, string>; params?: Record<string, string> } = {},
): Promise<Response> {
  const url = new URL(path.startsWith("http") ? path : `${API}${path}`);
  for (const [key, value] of Object.entries(options.params ?? {})) url.searchParams.set(key, value);
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "patrol-bridge",
        ...(options.json === undefined ? {} : { "Content-Type": "application/json" }),
        ...options.headers,
      },
      ...(options.json === undefined ? {} : { body: JSON.stringify(options.json) }),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    throw new ForgeUnavailable(`${method} ${path}: ${name}`, Date.now() / 1000 + 30);
  }
  const limited =
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")));
  if (limited || response.status >= 500)
    throw new ForgeUnavailable(`${method} ${path}: HTTP ${response.status}`, retryAt(response));
  if (response.status === 404 && options.ok404) return response;
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    throw new ForgeDenied(`${method} ${path}: HTTP ${response.status}`);
  }
  if (response.status === 409 || response.status === 422) {
    const text = redact((await response.text()).slice(0, 200));
    throw new ForgeConflict(`${method} ${path}: HTTP ${response.status} ${text}`);
  }
  if (response.status >= 300) {
    const text = redact((await response.text()).slice(0, 200));
    throw new ForgeError(`${method} ${path}: HTTP ${response.status} ${text}`);
  }
  return response;
}

export async function jsonValue(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new ForgeUnavailable("non-JSON response", Date.now() / 1000 + 30);
  }
}

export async function jsonBody(response: Response): Promise<Record<string, unknown>> {
  const value = await jsonValue(response);
  return value != null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part);
    if (!match?.[1]) continue;
    return new URL(match[1]).searchParams.get("after");
  }
  return null;
}

function retryAt(response: Response): number {
  const now = Date.now() / 1000;
  const after = response.headers.get("retry-after");
  if (after) return now + Number(after);
  if (response.headers.get("x-ratelimit-remaining") === "0" && response.headers.has("x-ratelimit-reset")) {
    return Math.max(now, Number(response.headers.get("x-ratelimit-reset")));
  }
  return now + 60;
}

export function signJwt(payload: Record<string, string | number>, pem: string): string {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = base64Url(JSON.stringify(payload));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${body}`);
  return `${header}.${body}.${signer.sign(pem).toString("base64url")}`;
}

function base64Url(text: string): string {
  return Buffer.from(text).toString("base64url");
}
