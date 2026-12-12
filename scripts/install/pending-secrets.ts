/**
 * The secrets the operator provides, as `pending` items. The GitHub App is created by the module's own setup, so no
 * deploy generates it and nothing pairs it: without it nothing reaches GitHub, and that blocks — except when no
 * GitHub account has any App secret at all, which is read mode (anonymous mirror sync of public repositories) and
 * asks for nothing. A Project token and the review model are optional — the module runs without them — so they are
 * reported and do not block.
 */
import type { PendingItem } from "../../contract/config/config.ts";
import { classifyAccounts } from "../../packages/host/src/forge/mode.ts";
import type { RequiredRequirements } from "./credentials.ts";

/** The variables of the App, in the order the setup writes them. */
export const APP_SECRETS = [
  "PATROL_OMNIPATROL_APP_ID",
  "PATROL_OMNIPATROL_APP_KEY_FILE",
  "PATROL_OMNIPATROL_APP_INSTALLATION",
  "PATROL_OMNIPATROL_APP_LOGIN",
] as const;

export const PROJECT_SECRET = "PATROL_OMNIPATROL_PROJECT_TOKEN";

const item = (name: string, title: string, blocking: boolean): PendingItem => ({
  id: `secret:${name}`,
  title,
  how: "patrol setup",
  blocking,
});

/** The secret-name suffix of a GitHub sandbox provider (`patrol-github` → `""`, `patrol-github-x` → `"X"`). */
export function githubSuffixFor(provider: string): string {
  if (provider === "patrol-github") return "";
  return provider.slice("patrol-github-".length).replaceAll("-", "_").toUpperCase();
}

export function secretItems(
  reqs: Pick<RequiredRequirements, "githubProviders" | "project" | "githubSuffixes">,
  present: Set<string>,
): PendingItem[] {
  const items: PendingItem[] = [];
  const suffixes = reqs.githubSuffixes ?? [...new Set(reqs.githubProviders.map(githubSuffixFor))];
  const classified = classifyAccounts(suffixes, (name) => present.has(name));
  // Read mode (every account anonymous) asks for no App secret; a partial set names what is missing, and in full
  // mode every absent secret of every account blocks, because opening refuses a mixed setup.
  if (classified.mode === "full")
    for (const name of [...classified.partialNames, ...classified.absentNames])
      items.push(item(name, `Create the GitHub App (${name})`, true));
  if (reqs.project && !present.has(PROJECT_SECRET))
    items.push(item(PROJECT_SECRET, "Set the Project token (only with github.project)", false));
  return items;
}

/**
 * Which GitHub read providers `install credentials` should ask for: in read mode none (anonymous sync needs no
 * token), in full mode only the providers of accounts whose App set is complete; the rest are named as skipped.
 */
export function githubCredentialPlan(
  reqs: Pick<RequiredRequirements, "githubProviders" | "githubSuffixes">,
  present: Set<string>,
): { ask: string[]; readMode: boolean; skipped: string[] } {
  const classified = classifyAccounts(reqs.githubSuffixes, (name) => present.has(name));
  if (classified.mode === "read") return { ask: [], readMode: true, skipped: [] };
  const ask = reqs.githubProviders.filter((provider) => classified.full.includes(githubSuffixFor(provider)));
  const skipped = reqs.githubProviders.filter((provider) => !classified.full.includes(githubSuffixFor(provider)));
  return { ask, readMode: false, skipped };
}
