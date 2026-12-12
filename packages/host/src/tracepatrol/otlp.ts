/** OTLP/JSON attribute encoding and the retry rule from tracepatrol's integration guide. */

export type OtlpAttribute = { key: string; value: Record<string, unknown> };

export type Disposition = "ok" | "retry" | "drop";

export function stringAttr(key: string, value: string): OtlpAttribute {
  return { key, value: { stringValue: value } };
}

export function intAttr(key: string, value: number): OtlpAttribute {
  return { key, value: { intValue: String(Math.trunc(value)) } };
}

export function doubleAttr(key: string, value: number): OtlpAttribute {
  return { key, value: { doubleValue: value } };
}

export function stringListAttr(key: string, values: string[]): OtlpAttribute {
  return { key, value: { arrayValue: { values: values.map((item) => ({ stringValue: item })) } } };
}

/** Resource attributes. Scope is `service.namespace`. `patrol.instance` names the database's instance. */
export function resource(scope: string, instance = "local"): { attributes: OtlpAttribute[] } {
  return {
    attributes: [
      stringAttr("service.name", "patrol"),
      stringAttr("service.namespace", scope),
      stringAttr("deployment.environment.name", "local"),
      stringAttr("patrol.instance", instance),
    ],
  };
}

export function classifyResponse(status: number, body: unknown, network: boolean): Disposition {
  if (network || status === 429 || status === 502 || status === 503 || status === 504 || status >= 500) return "retry";
  if (status !== 200) return "drop";
  if (body === null || typeof body !== "object") return "ok";
  const partial = (body as { partialSuccess?: Record<string, unknown> }).partialSuccess;
  if (!partial) return "ok";
  const rejected = ["rejectedSpans", "rejectedLogRecords", "rejectedDataPoints"].reduce(
    (total, field) => total + Number(partial[field] ?? 0),
    0,
  );
  return rejected > 0 ? "drop" : "ok";
}

export function partialMessage(body: unknown): string {
  if (body === null || typeof body !== "object") return "";
  const partial = (body as { partialSuccess?: { errorMessage?: string } }).partialSuccess;
  return partial?.errorMessage ?? "";
}

export type PostResult = { status: number; body: unknown; network: boolean };

export async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  payload: unknown,
): Promise<PostResult> {
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      // A destination that accepts and never answers must not hold the others for ever.
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    if (!text) return { status: response.status, body: undefined, network: false };
    try {
      return { status: response.status, body: JSON.parse(text) as unknown, network: false };
    } catch {
      return { status: response.status, body: undefined, network: false };
    }
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : "network";
    return { status: 0, body: message, network: true };
  }
}

export function endpointUrl(endpoint: string, path: string): string {
  return `${endpoint.replace(/\/$/, "")}${path}`;
}
