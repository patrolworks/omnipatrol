/**
 * The loopback address the deploy gives this service: `PATROL_OMNIPATROL_HOST` and `PATROL_OMNIPATROL_PORT`, both in the
 * environment of the unit and neither a secret. The API is reached by the shell, on this machine, and by nothing else.
 */

export type Address = { host: string; port: number };

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export function addressOf(env: Record<string, string | undefined>): Address {
  const raw = env.PATROL_OMNIPATROL_PORT;
  if (raw === undefined || !/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535)
    throw new Error("PATROL_OMNIPATROL_PORT must specify a TCP port");
  const host = env.PATROL_OMNIPATROL_HOST ?? "127.0.0.1";
  if (!LOOPBACK.has(host)) throw new Error(`PATROL_OMNIPATROL_HOST must be a loopback address, not ${host}`);
  return { host, port: Number(raw) };
}
