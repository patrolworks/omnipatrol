/**
 * `/deploy`: the bridge only leaves a request beside its state and says what came of it. The deploy service runs the
 * command of the repository's configuration: the bridge cannot restart itself, and nothing here comes from the issue.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askDeploy, type DeployState, finishDeploy } from "../store/deploys.ts";
import type { Card } from "../store/rows.ts";
import { redact } from "../tracepatrol/redact.ts";
import { type Bridge, hexId, work } from "./context.ts";
import { commentOp } from "./outbox.ts";
import { markerKey } from "./trace.ts";

export type DeployRequest = {
  id: string;
  repo: string;
  issue: number;
  card: string;
  sha: string;
  confirm: boolean;
  by: string;
};
export type DeployResult = { id: string; card: string; status: "ok" | "confirm" | "failed"; message: string };

const HEADLINE = {
  ok: "Deployed.",
  confirm: "Nothing was deployed: this change needs `/deploy confirm`.",
  failed: "The deploy failed.",
} as const;

export const deployFolder = (stateDir: string, name: "requests" | "running" | "results"): string =>
  join(stateDir, "deploy", name);

/** Ask for the deploy of a card; the outcome, for the record of what was asked. */
export async function requestDeploy(
  bridge: Bridge,
  card: Card,
  asked: { id: string; confirm: boolean; by: string },
): Promise<string> {
  const refuse = async (why: string) => {
    await say(bridge, card, asked.id, why);
    return `refused: ${why}`;
  };
  if (card.state !== "done") return await refuse("Nothing to deploy: only a card in Done can be deployed.");
  if (!bridge.config.deploy(card.repo)) return await refuse(`No deploy is configured for ${card.repo}.`);
  if (card.pr_number == null) return await refuse("Nothing to deploy: the card has no pull request.");
  const sha = (await bridge.code.getPr(card.repo, card.pr_number)).merge_commit_sha;
  if (!sha) return await refuse("Nothing to deploy: the pull request has no merge commit.");
  // The request folders, not the table, say a deploy is in flight: a card with a request or running file is waiting even
  // when its row is missing (a crash between the row and the file), so the same card is never asked twice.
  if (waiting(bridge, card.card_id)) return await refuse("A deploy of this card is already waiting.");
  const outcome = await askDeploy(bridge.store, {
    cardId: card.card_id,
    sha,
    requestId: asked.id,
    confirm: asked.confirm,
    by: asked.by,
  });
  if (outcome === "waiting") return await refuse("A deploy of this card is already waiting.");
  if (outcome === "deployed") return await refuse(`Already deployed: ${sha.slice(0, 7)}.`);
  const request: DeployRequest = {
    id: asked.id,
    repo: card.repo,
    issue: card.issue_number,
    card: card.card_id,
    sha,
    confirm: asked.confirm,
    by: asked.by,
  };
  try {
    write(deployFolder(bridge.config.runtime.state_dir, "requests"), `${asked.id}.json`, request);
  } catch (exc) {
    // Without the file nobody answers: the row must not stay requested.
    const why = `Could not write the request: ${redact(exc instanceof Error ? exc.message : String(exc))}`;
    await finishDeploy(bridge.store, asked.id, "failed", why);
    return await refuse(why);
  }
  await say(bridge, card, asked.id, `Deploy requested for \`${sha.slice(0, 12)}\`.`);
  return "requested";
}

const STATE: Record<DeployResult["status"], Exclude<DeployState, "requested">> = {
  ok: "ok",
  confirm: "needs_confirm",
  failed: "failed",
};

/**
 * Say on each issue what the deploy service answered, and keep it on the row of the request. An answer whose request has
 * no row is left in its folder as evidence, and nothing is said on an issue on its behalf. A file that cannot be read is
 * left for a person.
 */
export async function reportDeploys(bridge: Bridge): Promise<void> {
  const folder = deployFolder(bridge.config.runtime.state_dir, "results");
  for (const name of json(folder)) {
    const result = read<DeployResult>(join(folder, name));
    if (!result || !HEADLINE[result.status] || !(await bridge.store.getCard(result.card))) continue;
    const message = redact(result.message).trim().slice(0, 4000);
    const detail = message ? `\n\n\`\`\`\n${message.replaceAll("```", "'''")}\n\`\`\`` : "";
    // A result whose request has no row is not a task of this table: it is left where it is, with the folder and the id in
    // the log, as evidence for a person, and nothing is said on an issue on its behalf.
    if ((await finishDeploy(bridge.store, result.id, STATE[result.status], message)) === null) {
      console.error(`deploy: result ${result.id} has no row of a request; left in ${folder}`);
      continue;
    }
    await say(
      bridge,
      await work(bridge, result.card),
      `${result.id}-${result.status}`,
      `${HEADLINE[result.status]}${detail}`,
    );
    rmSync(join(folder, name), { force: true });
  }
}

/** The deploy service takes only letters, digits, `_` and `-`. */
export const deployId = (card: string, key: string): string => hexId(`dep-${card}-${key}`);

async function say(bridge: Bridge, card: Card, key: string, text: string): Promise<void> {
  const marker = markerKey("deploy_id", key);
  await bridge.store.enqueue([commentOp(card, `deploy:${key}`, marker, `${marker}} -->\n${text}`)]);
}

function waiting(bridge: Bridge, cardId: string): boolean {
  return (["requests", "running"] as const).some((name) => {
    const folder = deployFolder(bridge.config.runtime.state_dir, name);
    return json(folder).some((file) => read<DeployRequest>(join(folder, file))?.card === cardId);
  });
}

/** The files of a folder, or none when it is not a folder one can read. */
function json(folder: string): string[] {
  try {
    return existsSync(folder)
      ? readdirSync(folder)
          .filter((name) => name.endsWith(".json"))
          .sort()
      : [];
  } catch {
    return [];
  }
}

function read<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function write(folder: string, name: string, value: unknown): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, name);
  writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
