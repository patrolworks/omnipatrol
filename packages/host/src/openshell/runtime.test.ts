import { expect, test } from "bun:test";
import { RuntimeDown, RuntimeRejected } from "../runtime/types.ts";
import { openRuntime } from "./open.ts";
import { Completed, OpenShellRuntime, type Runner } from "./runtime.ts";

function runtime(replies: Completed[]): { runtime: OpenShellRuntime; calls: string[][] } {
  const calls: string[][] = [];
  const pending = [...replies];
  const run: Runner = async (argv) => {
    calls.push([...argv]);
    const next = pending.shift();
    if (!next) throw new Error("no reply");
    return next;
  };
  return { runtime: new OpenShellRuntime("img", "policy.yaml", null, run), calls };
}

const bytes = (text: string) => new TextEncoder().encode(text);

test("detached turn has no inherited stdio", async () => {
  const { runtime: rt, calls } = runtime([new Completed(0, bytes(""), bytes(""))]);
  await rt.startTurn("psandbox1", "t-1", ["pi", "-p", "x y"], 600);
  const argv = calls[0] ?? [];
  const marker = argv.indexOf("--");
  expect(argv.slice(marker + 1, marker + 3)).toEqual(["sh", "-c"]);
  const script = argv[marker + 3] ?? "";
  expect(script).toContain("</dev/null");
  expect(script).toContain(">/dev/null");
  expect(script).toContain("2>&1");
  expect(script).toContain("setsid -f");
  expect(argv.slice(-3)).toEqual(["pi", "-p", "x y"]);
  expect(argv).toContain("PATROL_DEADLINE_SECONDS=600");
});

test("exec error after the turn started is not a failure", async () => {
  const started = new Completed(0, bytes('{"state":"running","pid":5,"started":1}'), bytes(""));
  const { runtime: rt } = runtime([
    new Completed(1, bytes(""), bytes("exec output could not be delivered intact")),
    started,
  ]);
  await rt.startTurn("psandbox1", "t-1", ["pi"], 600);
});

test("a disabled runtime never spawns", async () => {
  const runtime = openRuntime({ enabled: false });
  expect(runtime.enabled).toBe(false);
  await expect(runtime.startTurn("psandbox1", "t-1", ["pi"], 60)).rejects.toBeInstanceOf(RuntimeRejected);
});

test("exec error without a turn is reported", async () => {
  const { runtime: rt } = runtime([
    new Completed(1, bytes(""), bytes("exec output could not be delivered intact")),
    new Completed(3, bytes(""), bytes("")),
  ]);
  await expect(rt.startTurn("psandbox1", "t-1", ["pi"], 600)).rejects.toBeInstanceOf(RuntimeDown);
});

test("a sandbox takes the image and policy of its repository", async () => {
  const missing = new Completed(1, bytes(""), bytes("not found"));
  const done = new Completed(0, bytes(""), bytes(""));
  const { runtime: rt, calls } = runtime([missing, done]);
  await rt.create({ name: "psandbox1", providers: [], image: "img-r", policy: "r.yaml" });
  const argv = calls[1] ?? [];
  expect(argv[argv.indexOf("--from") + 1]).toBe("img-r");
  expect(argv[argv.indexOf("--policy") + 1]).toBe("r.yaml");
});
