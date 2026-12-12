/**
 * The two credentials the deploy pairs with the shell, and the only place this service reads them: the environment of
 * its unit, never a file it writes itself. Nothing here prints a value.
 */

export type Tokens = { read: string; operator: string };

/** The deploy generates 32 random bytes as hex; anything much shorter is not a credential this API accepts. */
const MINIMUM = 32;

function token(env: Record<string, string | undefined>, name: string): string {
  const value = (env[name] ?? "").trim();
  if (value === "") throw new Error(`${name} is not set: the deploy pairs it with the shell at install`);
  if (value.length < MINIMUM) throw new Error(`${name} must be at least ${MINIMUM} characters`);
  return value;
}

export function tokensOf(env: Record<string, string | undefined> = process.env): Tokens {
  return { read: token(env, "PATROL_OMNIPATROL_READ_TOKEN"), operator: token(env, "PATROL_OMNIPATROL_OPERATOR_TOKEN") };
}
