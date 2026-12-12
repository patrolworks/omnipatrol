/** What the agent says it read, checked against the bundle it was given. Never fails the turn. */
export function normalizeSkillsUsed(
  names: readonly string[],
  bundle: readonly string[],
): { used: string[]; unknown: string[] } {
  const known = new Set(bundle);
  const used = new Set<string>();
  const unknown: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    const matches = known.has(name) ? [name] : bundle.filter((full) => full.slice(full.indexOf(":") + 1) === name);
    if (matches.length === 1 && matches[0]) used.add(matches[0]);
    else if (!unknown.includes(name)) unknown.push(name);
  }
  return { used: [...used].sort(), unknown };
}
