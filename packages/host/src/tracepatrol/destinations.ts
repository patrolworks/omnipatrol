/**
 * Where each repository's data goes. One default and, for the repositories that differ, an endpoint and a token of
 * their own. Everything is resolved at start: a token that is not there stops the bridge, it never falls back to the
 * default's.
 */

export type Destination = { endpoint: string; token: string };

export type Destinations = {
  /** The destination of `owner/repo`; any other string gets the default. */
  (repo: string): Destination;
  readonly all: readonly Destination[];
};

export type Section = {
  endpoint: string;
  secret_env: string;
  repositories?: Record<string, { endpoint?: string; secret_env?: string }>;
};

type Env = Record<string, string | undefined>;

function table(fallback: Destination, own: Map<string, Destination>): Destinations {
  const distinct = new Map<string, Destination>();
  for (const item of [fallback, ...own.values()]) distinct.set(JSON.stringify([item.endpoint, item.token]), item);
  const of = (repo: string) => own.get(repo.toLowerCase()) ?? fallback;
  return Object.assign(of, { all: [...distinct.values()] });
}

export function single(endpoint: string, token: string): Destinations {
  return table({ endpoint, token }, new Map());
}

export function destinations(section: Section, env: Env, what: string): Destinations {
  const token = env[section.secret_env] ?? "";
  if (!token) throw new Error(`${what} is enabled but ${section.secret_env} is not set`);
  const own = new Map<string, Destination>();
  for (const [repo, entry] of Object.entries(section.repositories ?? {})) {
    const name = entry.secret_env ?? section.secret_env;
    const mine = env[name] ?? "";
    if (!mine) throw new Error(`${what} of ${repo} needs ${name}, which is not set`);
    own.set(repo.toLowerCase(), { endpoint: entry.endpoint ?? section.endpoint, token: mine });
  }
  return table({ endpoint: section.endpoint, token }, own);
}

/** Where memory is written: the telemetry endpoint of the repository, with memory's token. */
export function ingestDestinations(
  telemetry: Pick<Section, "endpoint" | "repositories">,
  query: Destinations,
  repos: readonly string[],
): Destinations {
  const endpoints = new Map(
    Object.entries(telemetry.repositories ?? {}).map(([repo, entry]) => [repo.toLowerCase(), entry.endpoint]),
  );
  const own = new Map(
    [...new Set([...endpoints.keys(), ...repos.map((repo) => repo.toLowerCase())])].map((repo) => [
      repo,
      { endpoint: endpoints.get(repo) ?? telemetry.endpoint, token: query(repo).token },
    ]),
  );
  return table({ endpoint: telemetry.endpoint, token: query("").token }, own);
}

/**
 * Lessons are written through telemetry and read through memory. A repository that one of the two sends elsewhere
 * must be sent elsewhere by the other too, or its lessons would be written in one install and read from another.
 */
export function assertSameInstall(
  telemetry: Pick<Section, "repositories">,
  memory: { repositories?: Record<string, { url?: string }> },
): void {
  const moved = (entries: [string, string | undefined][]) =>
    new Set(entries.filter(([, address]) => address).map(([repo]) => repo.toLowerCase()));
  const written = moved(Object.entries(telemetry.repositories ?? {}).map(([r, e]) => [r, e.endpoint]));
  const read = moved(Object.entries(memory.repositories ?? {}).map(([r, e]) => [r, e.url]));
  for (const repo of new Set([...written, ...read]))
    if (!written.has(repo) || !read.has(repo))
      throw new Error(
        `memory is enabled and ${repo} has its own ${written.has(repo) ? "telemetry endpoint" : "memory url"}: ` +
          `give it the other one in ${written.has(repo) ? "memory" : "telemetry"}.repositories too`,
      );
}
