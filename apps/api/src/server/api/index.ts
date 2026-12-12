import {
  bankId,
  cardSummaries,
  cardView,
  improveRunsOf,
  proposalsOf,
  pullReviewsOf,
  type Store,
  sessionId,
} from "@omnipatrol/host";

export type Resource = {
  pattern: RegExp;
  get(ctx: { store: Store; params: Record<string, string>; improveRepositories: readonly string[] }): unknown | null;
};
const kinds = new Set(["spec", "plan", "build-report", "patch"]);
const inputKinds = new Set([
  "memory",
  "handoff",
  "impact",
  "context",
  "codebase",
  "repo",
  "instructions",
  "spec",
  "plan",
  "feedback",
  "issue",
]);
/** The internal TracePatrol session path for a card. */
async function sessionLink(store: Store, repo: string, cardId: string): Promise<string | null> {
  const scope = bankId(repo);
  if (!scope) return null;
  return `/trace/sessions/${encodeURIComponent(scope)}/${encodeURIComponent(sessionId(await store.meta(), cardId))}`;
}

export const RESOURCES: Resource[] = [
  {
    pattern: /^\/api\/v1\/cards$/,
    get: async ({ store }) => ({ generatedAt: Date.now(), cards: await cardSummaries(store) }),
  },
  {
    pattern: /^\/api\/v1\/improve$/,
    get: async ({ store, improveRepositories }) => {
      const repos = (await store.q.all("SELECT DISTINCT repo FROM improve_runs ORDER BY repo")) as {
        repo: string;
      }[];
      return {
        /** Where `/improve` is on, so the console can offer a repository before it has a run. */
        repositories: improveRepositories,
        proposals: await proposalsOf(store),
        runs: (
          await Promise.all(
            repos.map(async ({ repo }) =>
              (
                await improveRunsOf(store, repo)
              ).map((run) => ({
                id: run.id,
                repo: run.repo,
                state: run.state,
                source: run.source,
                requestedBy: run.requested_by,
                focus: run.focus,
                outcome: run.outcome,
                reason: run.reason,
                cardId: run.card_id,
                createdAt: run.created_at,
                updatedAt: run.updated_at,
              })),
            ),
          )
        ).flat(),
      };
    },
  },
  {
    pattern: /^\/api\/v1\/cards\/(?<id>[^/]+)$/,
    get: async ({ store, params }) => {
      const view = await cardView(store, params.id ?? "");
      if (!view) return null;
      return { ...view, traceUrl: await sessionLink(store, view.summary.repo, params.id ?? "") };
    },
  },
  {
    pattern: /^\/api\/v1\/cards\/(?<id>[^/]+)\/pull-reviews$/,
    get: async ({ store, params }) => {
      const id = params.id ?? "";
      if (!(await store.getCard(id))) return null;
      return (await pullReviewsOf(store, id)).map((row) => ({
        provider: row.provider,
        headSha: row.head_sha,
        state: row.state,
        requestedAt: row.requested_at,
        finishedAt: row.finished_at,
        reason: row.reason,
        findings: row.findings ?? [],
      }));
    },
  },
  {
    pattern: /^\/api\/v1\/cards\/(?<cardId>[^/]+)\/inputs\/(?<artifactId>[^/]+)$/,
    get: async ({ store, params }) => {
      const row = (await store.q.get(
        "SELECT artifact_kind AS kind, data FROM artifacts WHERE card_id = ? AND id = ?",
        params.cardId ?? "",
        params.artifactId ?? "",
      )) as { kind: string; data: Uint8Array } | null;
      if (!row || !inputKinds.has(row.kind)) return null;
      return new TextDecoder().decode(row.data);
    },
  },
  {
    pattern: /^\/api\/v1\/executions\/(?<id>[^/]+)\/artifacts\/(?<kind>[^/]+)$/,
    get: async ({ store, params }) => {
      if (!kinds.has(params.kind ?? "")) return null;
      const artifact = (await store.artifactsOf(params.id ?? "")).find((item) => item.kind === params.kind);
      return artifact ? new TextDecoder().decode(artifact.data) : null;
    },
  },
];
