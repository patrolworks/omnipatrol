/** Optional TracePatrol and ContextPatrol sections of omnipatrol.yaml. Presence turns the integration on. */

import { z } from "zod";

const repository = z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "a repositories key is owner/repo");
const secretEnv = z.string().regex(/^PATROL_[A-Z_]+$/);

const httpUrl = z.url().refine((value) => {
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}, "expected an HTTP(S) URL without credentials, query or fragment");

export const tracepatrolSchema = z.strictObject({
  endpoint: z.string().min(1),
  query_url: z.string().min(1),
  secret_env: secretEnv.default("PATROL_TRACEPATROL_TOKEN"),
  max_tokens: z.int().min(100).max(8000).default(1500),
  repositories: z
    .record(
      repository,
      z.strictObject({
        endpoint: z.string().min(1).optional(),
        query_url: z.string().min(1).optional(),
        secret_env: secretEnv.optional(),
      }),
    )
    .optional(),
});

export const contextpatrolSchema = z.strictObject({
  url: httpUrl,
  secret_env: secretEnv.default("PATROL_CONTEXT_TOKEN"),
  timeout_ms: z.int().positive().max(60_000).default(30_000),
  max_bytes: z.int().min(1024).max(1_048_576).default(12_000),
  repositories: z.array(repository).min(1),
});

export type TracepatrolConfig = z.infer<typeof tracepatrolSchema>;
export type ContextpatrolConfig = z.infer<typeof contextpatrolSchema>;
