/** Operator commands. Only an exact first line from an authorized, unedited comment counts. */

const MAX_FEEDBACK = 16 * 1024;
export const MAX_DISCARD_REASON = 500;
const WRITERS = new Set(["admin", "maintain", "write"]);

export type CommandKind =
  | "add"
  | "start"
  | "discard"
  | "approve"
  | "retry"
  | "revise"
  | "allow-path"
  | "restart"
  | "stop"
  | "review"
  | "fix"
  | "improve"
  | "deploy"
  | "deploy-confirm";
export type Comment = {
  id: number;
  author: string;
  author_is_bot: boolean;
  body: string;
  created_at: number;
  updated_at: number;
};
export type Command = { kind: CommandKind; arg: string | null };

const NO_ARGUMENT: readonly CommandKind[] = ["add", "retry", "stop", "review", "deploy-confirm"];

export function hasWritePermission(permission: string): boolean {
  return WRITERS.has(permission);
}

/** The rules of a command, the same for a comment, the CLI and the console. Null when it is well formed. */
export function validate(command: Command): string | null {
  const { kind, arg } = command;
  if (kind === "discard") {
    if (arg !== null && /[\r\n]/.test(arg)) return "discard reason must be a single line";
    return arg === null || new TextEncoder().encode(arg).length <= MAX_DISCARD_REASON
      ? null
      : "discard reason is over 500 bytes";
  }
  // A comment says `/deploy confirm`; the CLI and the console say `deploy-confirm`. Both confirm.
  if (kind === "deploy") return arg === null || arg === "confirm" ? null : "deploy takes no argument or confirm";
  if (kind === "start")
    return arg === null || (arg.length > 0 && !/\s/.test(arg)) ? null : "start takes at most one workflow name";
  if (kind === "improve")
    return arg === null || new TextEncoder().encode(arg).length <= MAX_FEEDBACK ? null : "improve text is over 16 KiB";
  if (kind === "fix")
    return arg === null || new TextEncoder().encode(arg).length <= MAX_FEEDBACK ? null : "fix text is over 16 KiB";
  if (NO_ARGUMENT.includes(kind)) return arg === null ? null : `${kind} takes no argument`;
  if (kind === "approve") return arg && !/\s/.test(arg) ? null : "approve needs a selection id";
  if (kind === "restart")
    return arg === "spec" || arg === "plan" || arg === "build" ? null : "restart needs spec, plan or build";
  if (kind === "allow-path") return arg && !/\s/.test(arg) ? null : "allow-path needs a glob without spaces";
  if (!arg) return "revise needs the feedback";
  return new TextEncoder().encode(arg).length > MAX_FEEDBACK ? "revise feedback is over 16 KiB" : null;
}

export function parse(body: string): Command | null {
  const normalized = body.replaceAll("\r\n", "\n");
  const breakAt = normalized.indexOf("\n");
  const first = (breakAt === -1 ? normalized : normalized.slice(0, breakAt)).trimEnd();
  const rest = breakAt === -1 ? "" : normalized.slice(breakAt + 1);
  const space = first.indexOf(" ");
  const word = space === -1 ? first : first.slice(0, space);
  const arg = (space === -1 ? "" : first.slice(space + 1)).trim();
  const command = candidate(word, arg, rest);
  return command && validate(command) === null ? command : null;
}

function candidate(word: string, arg: string, rest: string): Command | null {
  switch (word) {
    case "/start":
    case "/retry":
    case "/stop":
    case "/review":
      return { kind: word.slice(1) as CommandKind, arg: arg || null };
    case "/deploy":
      return { kind: "deploy", arg: arg || null };
    case "/discard":
      return { kind: "discard", arg: arg || null };
    case "/approve":
    case "/restart":
      return { kind: word.slice(1) as CommandKind, arg };
    case "/improve":
      return { kind: "improve", arg: arg || null };
    case "/fix": {
      const text = [arg, rest.trim()].filter((part) => part.length > 0).join("\n");
      return { kind: "fix", arg: text || null };
    }
    case "/revise": {
      if (arg.startsWith("allow-path ")) return { kind: "allow-path", arg: arg.slice("allow-path ".length).trim() };
      return { kind: "revise", arg: [arg, rest.trim()].filter((part) => part.length > 0).join("\n") };
    }
    default:
      return null;
  }
}

export function authorize(
  comment: Comment,
  opts: { operators: ReadonlySet<string>; permission: string; bot_login: string },
): boolean {
  const operators = new Set([...opts.operators].map((operator) => operator.toLowerCase()));
  return (
    !comment.author_is_bot &&
    comment.author.toLowerCase() !== opts.bot_login.toLowerCase() &&
    comment.updated_at === comment.created_at &&
    operators.has(comment.author.toLowerCase()) &&
    hasWritePermission(opts.permission)
  );
}
