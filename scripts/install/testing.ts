/** An installer that records every command and answers with what the test says, so a step can be read without a machine. */
import { join } from "node:path";
import type { Installer, Result } from "./exec.ts";

export type Answer = (argv: readonly string[]) => Partial<Result> | undefined;

export function recorder(answer: Answer = () => undefined) {
  const commands: string[][] = [];
  const said: string[] = [];
  const files: { source: string; destination: string }[] = [];
  const at: Installer = {
    // The checkout this test runs in: the lock file and the templates are read for real.
    root: join(import.meta.dir, "../.."),
    configDir: "/config",
    dryRun: false,
    async run(argv) {
      commands.push([...argv]);
      const given = answer(argv) ?? {};
      return { code: given.code ?? 0, out: given.out ?? "", err: given.err ?? "" };
    },
    async must(argv) {
      commands.push([...argv]);
      return "";
    },
    say(line) {
      said.push(line);
    },
    fail(message) {
      throw new Error(message);
    },
    ask: () => "",
    putSecret() {},
    putFile(source, destination) {
      files.push({ source, destination });
    },
  };
  return {
    at,
    commands,
    said,
    files,
    /** The commands joined as a person reads them. */
    lines: () => commands.map((argv) => argv.join(" ")),
  };
}
