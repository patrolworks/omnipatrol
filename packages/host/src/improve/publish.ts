/** A gated proposal becomes a card in the Backlog, with its evidence and the fingerprint that keeps it unique. */

import { identityNames, redactIdentity } from "../plugin/identity.ts";
import type { Bridge } from "../reconcile/context.ts";
import type { ImproveRun } from "../store/improve.ts";
import { createNativeIssue, destination, nativeIssue } from "../store/native-issues.ts";
import { fingerprint, type Proposal } from "./result.ts";

export async function publishProposal(bridge: Bridge, run: ImproveRun, proposal: Proposal): Promise<string> {
  const names = identityNames(allAgents(bridge));
  const redact = (text: string) => redactIdentity(text, names);
  const clean: Proposal = {
    ...proposal,
    title: redact(proposal.title),
    problem: redact(proposal.problem),
    change: redact(proposal.change),
    acceptance: proposal.acceptance.map(redact),
    risk: redact(proposal.risk),
    target: proposal.target,
    evidence: proposal.evidence.map((item) => ({ ...item, note: redact(item.note) })),
  };
  const card = await createNativeIssue(
    bridge.store,
    run.repo,
    clean.title,
    body(bridge, run, clean),
    destination(bridge.config, run.repo),
  );
  await bridge.store.q.run(
    "UPDATE cards SET origin = 'proposal', proposal_fingerprint = ? WHERE id = ?",
    fingerprint(clean.category, clean.target),
    card.card_id,
  );
  return card.card_id;
}

/** Where the request lands: the issue's link when the forge gave one, the card otherwise. */
export async function proposalLink(bridge: Bridge, cardId: string): Promise<string> {
  return (await nativeIssue(bridge.store, cardId))?.remote_url ?? cardId;
}

function allAgents(bridge: Bridge): { harness: string; model: string }[] {
  const agents = Object.values(bridge.config.workflows).flatMap((wf) =>
    Object.values(wf.stages).flatMap((stage) => [
      ...stage.candidates,
      stage.reviewer,
      ...(stage.reviewer_fallback ? [stage.reviewer_fallback] : []),
    ]),
  );
  const found = bridge.config.improveRepositories().flatMap((repo) => {
    const improve = bridge.config.improve(repo);
    return improve ? [{ harness: improve.harness, model: improve.model }] : [];
  });
  return [...agents.map((agent) => ({ harness: agent.harness, model: agent.model })), ...found];
}

function body(bridge: Bridge, run: ImproveRun, proposal: Proposal): string {
  const shas = (run.base_sha ?? "").slice(0, 7);
  const evidence = proposal.evidence.map((item) => {
    const note = item.note ? ` — ${item.note}` : "";
    if (item.kind !== "file") return `- ${item.kind} \`${item.ref}\`${note}`;
    return `- ${fileRef(bridge, run, item.ref)}${note}`;
  });
  return (
    `## Problem\n\n${proposal.problem}\n\n` +
    `## Proposed change\n\n${proposal.change}\n\n` +
    `## Acceptance criteria\n\n${proposal.acceptance.map((item) => `- ${item}`).join("\n")}\n\n` +
    `## Evidence\n\n${evidence.join("\n")}\n\n` +
    `## Size and risk\n\n${proposal.size}. ${proposal.risk}\n\n` +
    `Proposed by /improve run ${run.id} at ${shas}.\n`
  );
}

function fileRef(bridge: Bridge, run: ImproveRun, ref: string): string {
  const backend = bridge.config.backend(run.repo);
  const at = ref.lastIndexOf(":");
  const line = at > 0 && /^\d+$/.test(ref.slice(at + 1)) ? Number(ref.slice(at + 1)) : null;
  const path = line === null ? ref : ref.slice(0, at);
  const label = line === null ? path : `${path}:${line}`;
  const sha = run.base_sha ?? "";
  if (backend.kind === "github")
    return `[${label}](https://github.com/${run.repo}/blob/${sha}/${path}${line === null ? "" : `#L${line}`})`;
  if (backend.kind === "forgejo")
    return `[${label}](${backend.url.replace(/\/$/, "")}/${run.repo}/src/commit/${sha}/${path}${line === null ? "" : `#L${line}`})`;
  return `\`${label}\``;
}
