/** GraphQL over the shared transport, and the readers of what GitHub answers. */

import { redact } from "../../tracepatrol/redact.ts";
import { ForgeDenied, ForgeError, ForgeUnavailable } from "./errors.ts";
import { type FetchLike, jsonBody, send } from "./http.ts";

export async function graphql(
  fetchImpl: FetchLike,
  query: string,
  token: string,
  variables: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const data = await jsonBody(await send(fetchImpl, "POST", "/graphql", token, { json: { query, variables } }));
  const errors = asList(data.errors);
  if (errors.length > 0) {
    const kinds = new Set(errors.map((error) => String(error.type ?? "")));
    const text = redact(
      errors
        .map((error) => String(error.message ?? ""))
        .join("; ")
        .slice(0, 200),
    );
    if (kinds.has("RATE_LIMITED")) throw new ForgeUnavailable(text, Date.now() / 1000 + 60);
    if (["FORBIDDEN", "NOT_FOUND", "INSUFFICIENT_SCOPES"].some((kind) => kinds.has(kind))) throw new ForgeDenied(text);
    throw new ForgeError(text);
  }
  return asRecord(data.data);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function asList(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.map(asRecord);
  if (value != null && typeof value === "object") return [asRecord(value)];
  return [];
}
