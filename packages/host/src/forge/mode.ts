/**
 * How the bridge's mode is decided, in one place: setup, pending, doctor and the bridge itself all read the same
 * classification of each GitHub account's App secrets — all present, none present, or a partial set.
 */
export const APP_SECRET_NAMES = [
  "PATROL_OMNIPATROL_APP_ID",
  "PATROL_OMNIPATROL_APP_KEY_FILE",
  "PATROL_OMNIPATROL_APP_LOGIN",
  "PATROL_OMNIPATROL_APP_INSTALLATION",
] as const;

export type BridgeMode = "read" | "full";

export type AccountClassification = {
  mode: BridgeMode;
  /** Suffixes whose App set is complete. */
  full: string[];
  /** Names an account with some secrets set is missing (a partial set). */
  partialNames: string[];
  /** Every secret name of the accounts with none set. */
  absentNames: string[];
};

/**
 * Classify every GitHub account by which of its App secrets are present. Read mode is exactly: GitHub accounts
 * exist and none of them has any secret. Anything else is full mode — including a mixed setup, which opening the
 * repositories refuses, so no account ever falls back to another account's App.
 */
export function classifyAccounts(
  suffixes: readonly string[],
  present: (name: string) => boolean,
): AccountClassification {
  const full: string[] = [];
  const partialNames: string[] = [];
  const absentNames: string[] = [];
  for (const suffix of suffixes) {
    const names = APP_SECRET_NAMES.map((name) => `${name}${suffix}`);
    const got = names.filter((name) => present(name));
    if (got.length === 0) absentNames.push(...names);
    else if (got.length < names.length) partialNames.push(...names.filter((name) => !present(name)));
    else full.push(suffix);
  }
  const mode: BridgeMode = suffixes.length > 0 && full.length === 0 && partialNames.length === 0 ? "read" : "full";
  return { mode, full, partialNames: [...new Set(partialNames)], absentNames };
}
