/**
 * The scope of a repository at tracepatrol, `patrol-<owner>_<repo>`. The gateway accepts
 * `^[a-z0-9][a-z0-9_-]{0,63}$` only, and two repositories must never share one: its token grants and memories would be
 * shared with it.
 */

const SCOPE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** GitHub gives no owner a `_`, so the first one ends the owner. */
const OWNER = /^[a-z0-9-]+$/;
const REPO = /^[a-z0-9_.-]+$/;

/** Null when the repository has no scope of its own: a name the gateway cannot take, or too long. */
export function bankId(repo: string): string | null {
  const [owner = "", name = "", ...rest] = repo.toLowerCase().split("/");
  if (rest.length > 0 || !OWNER.test(owner) || !REPO.test(name)) return null;
  // `_` and `.` of the name are written apart, since the scope has no `.`.
  const slug = `patrol-${owner}_${name.replace(/_/g, "__").replace(/\./g, "_d")}`;
  return SCOPE.test(slug) ? slug : null;
}
