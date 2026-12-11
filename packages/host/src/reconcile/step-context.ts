import { ContextFailure } from "../contextpatrol/client.ts";
import { MAX_TASK_LENGTH } from "../contextpatrol/contract/protocol.ts";
import { finishStepContext, type StepContextKind, startStepContext, stepContextOf } from "../store/plan-context.ts";
import { type Artifact, type Card, newArtifact } from "../store/rows.ts";
import { artifactText, type Bridge, cardFields, withRepo } from "./context.ts";

/**
 * Pin each explicitly selected source to the same step, attempt and checkout across candidates and retries. `sources`
 * are the texts the question is made from: the issue and the Spec for the codebase, the Spec and the build report for
 * the impact of a candidate.
 */
export function stepContext(
  bridge: Bridge,
  item: Card,
  stage: string,
  sha: string,
  kind: StepContextKind,
  sources: Artifact[],
): Promise<Artifact | null> {
  const key = JSON.stringify(["step-context", item.card_id, item.generation, stage, item.cursor.attempt, sha, kind]);
  const existing = bridge.contextQueries.get(key);
  if (existing) return existing;
  const pending = stepLookup(bridge, item, stage, sha, kind, sources).finally(() => bridge.contextQueries.delete(key));
  bridge.contextQueries.set(key, pending);
  return pending;
}

async function stepLookup(
  bridge: Bridge,
  item: Card,
  stage: string,
  sha: string,
  kind: StepContextKind,
  sources: Artifact[],
): Promise<Artifact | null> {
  const saved = await stepContextOf(bridge.store, item, stage, sha, kind);
  if (saved)
    return saved.outcome === "ready" && saved.artifact_id ? await bridge.store.getArtifact(saved.artifact_id) : null;

  const enabled = bridge.config.contextEnabled(item.repo);
  if (!(await startStepContext(bridge.store, item, stage, sha, kind, enabled ? "unavailable" : "disabled")))
    return null;
  if (!enabled) return null;

  return queryContext(
    bridge,
    item,
    sha,
    sources,
    (outcome, artifact) => finishStepContext(bridge.store, item, stage, sha, kind, outcome, artifact),
    kind,
    stage,
  );
}

async function queryContext(
  bridge: Bridge,
  item: Card,
  sha: string,
  sources: Artifact[],
  finish: (outcome: "ready" | "empty", artifact: Artifact | null) => Promise<void>,
  kind: StepContextKind = "codebase",
  stage: string = item.cursor.stage,
): Promise<Artifact | null> {
  const start = performance.now();
  const context = bridge.config.contextpatrol;
  if (!context) throw new ContextFailure("configuration");
  const { timeout_ms, max_bytes } = context;
  const signal = AbortSignal.timeout(timeout_ms);
  const share = Math.floor((MAX_TASK_LENGTH - 2 * sources.length) / Math.max(sources.length, 1));
  const task = sources.map((source) => artifactText(source.data).slice(0, share)).join("\n\n");
  let result = "unavailable";
  let artifact: Artifact | null = null;
  let phase: "configuration" | "repo_wait" | "mirror_refresh" | "context_query" | "complete" = "configuration";
  let phaseStart = start;
  const durations: Record<string, number> = {};
  const advance = (next: typeof phase) => {
    const now = performance.now();
    durations[`${phase}_ms`] = Math.round(now - phaseStart);
    phase = next;
    phaseStart = now;
  };
  try {
    const client = bridge.codeContext;
    const refresh = bridge.publisher.refreshContextMirror?.bind(bridge.publisher);
    if (!client || !refresh) throw new ContextFailure("configuration");
    const expired = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
    const query = async () => {
      advance("repo_wait");
      await withRepo(bridge, item.repo, () => {
        signal.throwIfAborted();
        advance("mirror_refresh");
        return Promise.race([refresh(item.repo, sha, signal), expired]);
      });
      signal.throwIfAborted();
      advance("context_query");
      const profile = kind === "impact" ? "review" : "implementation";
      const request = { repository: item.repo, commitSha: sha, task, maxBytes: max_bytes, profile } as const;
      const data =
        kind === "repo"
          ? await (client.repository
              ? client.repository({ repository: item.repo, commitSha: sha, maxBytes: max_bytes }, signal)
              : Promise.reject(new ContextFailure("configuration")))
          : await client.query(request, signal);
      signal.throwIfAborted();
      advance("complete");
      return data;
    };
    const data = await Promise.race([query(), expired]);
    if (data && data.byteLength > max_bytes) throw new ContextFailure("too_large");
    artifact = data ? newArtifact(item.card_id, null, kind, data) : null;
    result = artifact ? "ready" : "empty";
  } catch (error) {
    result = signal.aborted ? "timeout" : error instanceof ContextFailure ? error.reason : "unavailable";
  }
  durations[`${phase}_ms`] = Math.round(performance.now() - phaseStart);
  if (result === "ready" || result === "empty") await finish(result, artifact);
  bridge.log.info(`contextpatrol.${stage}`, {
    ...cardFields(item),
    generation: item.generation,
    attempt: item.cursor.attempt,
    result,
    kind,
    phase,
    timeout_ms,
    ...durations,
    latency_ms: Math.round(performance.now() - start),
  });
  return artifact;
}
