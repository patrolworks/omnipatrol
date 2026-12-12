/**
 * The secrets the operator provides, as `pending` items. The GitHub App is created by the module's own setup, so no
 * deploy generates it and nothing pairs it: without it nothing reaches GitHub, and that blocks. A Project token and the
 * review model are optional — the module runs without them — so they are reported and do not block.
 */
import type { PendingItem } from "../../contract/config/config.ts";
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

export function secretItems(
  reqs: Pick<RequiredRequirements, "githubProviders" | "project">,
  present: Set<string>,
): PendingItem[] {
  const items: PendingItem[] = [];
  if (reqs.githubProviders.length > 0)
    for (const name of APP_SECRETS)
      if (!present.has(name)) items.push(item(name, `Create the GitHub App (${name})`, true));
  if (reqs.project && !present.has(PROJECT_SECRET))
    items.push(item(PROJECT_SECRET, "Set the Project token (only with github.project)", false));
  return items;
}
