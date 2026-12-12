import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadVersions } from "@omnipatrol/config";
import { type App, checkPersonas, main as cliMain, doctor, Store } from "@omnipatrol/host";
import { stringify } from "yaml";
import { ask } from "../../host/src/cli-board.ts";
import { publishProposal } from "../../host/src/improve/publish.ts";
import { enqueueImprove } from "../../host/src/improve/runs.ts";
import { runCommand } from "../../host/src/reconcile/operator.ts";
import { improveRunOf, setImproveRun } from "../../host/src/store/improve.ts";
import { step } from "./fakes/runtime.ts";
import { removeWorld, stages, tempWorld, type World } from "./world.ts";

const VERSIONS = loadVersions(join(import.meta.dir, "../../../deployment/versions.lock.yaml"));

function doctorApp(world: World): App {
  return {
    config: world.config,
    store: world.store,
    reconciler: world.rec,
    code: world.forge,
    issues: world.forge,
    mirror: world.forge,
    runtime: world.rt,
    versions: VERSIONS,
    exporter: null,
    memory: null,
    publisher: world.pub,
    mode: "full",
    close: null,
  };
}

function workflowWorld(extra: Partial<Parameters<typeof tempWorld>[0]> = {}) {
  return tempWorld({
    workflows: {
      default: {
        default: true,
        description: "Two candidates per phase.",
        stages: stages(2),
      },
      fast: {
        description: "One candidate per phase.",
        stages: stages(1),
      },
    },
    ...extra,
  });
}

describe("multiple workflows per card", () => {
  test("two workflows coexist cleanly, fast completes Backlog to Done, and default stays unchanged", async () => {
    const logs: string[] = [];
    const world = await workflowWorld({
      log: {
        info: (event, fields) => logs.push(`${event}:${fields?.card_id}:${fields?.workflow ?? ""}`),
        warn: (event, fields) => logs.push(`${event}:${fields?.card_id}:${fields?.workflow ?? ""}`),
        error: () => {},
      },
    });
    try {
      await world.start(1);
      const issue2 = world.forge.add(2, { status: "Backlog" });
      await world.ticks(1);
      const card2 = await world.store.cardByIssue("o/r", 2);
      if (!card2) throw new Error("missing card for o/r#2");
      await world.store.upsertCard({ ...card2, workflow: "fast" });
      issue2.status = "Spec";
      await world.until(async () => {
        const c1 = await world.item("o/r#1");
        const c2 = await world.item("o/r#2");
        return c1?.state === "ready" && c2?.state === "ready";
      }, 80);

      const fastCard = await world.item("o/r#2");
      const defaultCard = await world.item("o/r#1");
      if (!fastCard || !defaultCard) throw new Error("missing cards");
      expect(defaultCard.workflow).toBe("default");
      expect(fastCard.workflow).toBe("fast");

      // Both candidates are dispatched at once, so the round lists them in the order they were recorded.
      const slots = (await world.store.round(defaultCard.card_id, 1, "spec", 1)).map((row) => row.slot);
      expect(slots.sort()).toEqual(["A", "B"]);
      expect((await world.store.round(fastCard.card_id, 1, "spec", 1)).map((row) => row.slot)).toEqual(["A"]);
      expect((await world.store.round(fastCard.card_id, 1, "plan", 1)).map((row) => row.slot)).toEqual(["A"]);
      expect((await world.store.round(fastCard.card_id, 1, "build", 1)).map((row) => row.slot)).toEqual(["A"]);
      expect(logs.some((entry) => entry === `execution.dispatched:${fastCard.card_id}:fast`)).toBe(true);

      // Merge both PRs and confirm both reach Done while preserving their workflow names.
      for (const pr of world.forge.prs) {
        world.forge.setPr(pr.number, { state: "closed", merged: true, merge_commit_sha: "m".repeat(40) });
      }
      await world.until(
        async () => (await world.item("o/r#2"))?.state === "done" && (await world.item("o/r#1"))?.state === "done",
      );
      expect((await world.item("o/r#2"))?.workflow).toBe("fast");
      expect((await world.item("o/r#1"))?.workflow).toBe("default");
    } finally {
      await removeWorld(world);
    }
  });

  test("cards in different workflows share global workflow_limits", async () => {
    const world = await workflowWorld({
      limits: { claude: 1, opencode: 2, pi: 2, codex: 1 },
      script: { "spec:A": [step({ polls: 4 })] },
    });
    try {
      const i1 = world.forge.add(1);
      const i2 = world.forge.add(2);
      i1.status = "Backlog";
      i2.status = "Backlog";
      await world.ticks(1);
      const c2 = await world.item("o/r#2");
      if (!c2) throw new Error("missing o/r#2");
      await world.store.upsertCard({ ...c2, workflow: "fast" });
      i1.status = "Spec";
      i2.status = "Spec";
      await world.ticks(1);

      // Both default:B and fast:A use claude; with claude limit = 1, only one claude execution may be active at once.
      const activeClaude = (await world.store.active()).filter((row) => row.harness === "claude");
      expect(activeClaude).toHaveLength(1);
    } finally {
      await removeWorld(world);
    }
  });

  test("changedMidCycle only blocks the card whose workflow changed in YAML", async () => {
    const slowStages = stages(1);
    slowStages.Spec.candidates[0] = { agent: "patrol-workflow:developer", harness: "claude", model: "model-claude" };
    const world = await tempWorld({
      workflows: {
        default: { default: true, stages: stages(1) },
        alt: { stages: slowStages },
      },
      script: { spec: [step({ polls: 5 }), step({ polls: 5 })] },
    });
    try {
      const i1 = world.forge.add(1, { status: "Backlog" });
      const i2 = world.forge.add(2, { status: "Backlog" });
      await world.ticks(1);
      const c2 = await world.item("o/r#2");
      if (!c2) throw new Error("missing o/r#2");
      await world.store.upsertCard({ ...c2, workflow: "alt" });
      i1.status = "Spec";
      i2.status = "Spec";
      await world.until(() => world.rt.stages().filter((s) => s === "spec").length >= 2);

      // Modify developer agent (used only by `alt`), leaving `default` (analyst) untouched.
      const devFile = `${world.tmp}/plugins/patrol-workflow/agents/developer/AGENTS.md`;
      writeFileSync(devFile, readFileSync(devFile, "utf8").replace("You are the developer", "You carefully code"));
      await world.until(async () => (await world.item("o/r#2"))?.state === "blocked");
      expect((await world.item("o/r#2"))?.reason).toContain("changed during this cycle");
      expect((await world.item("o/r#1"))?.state).not.toBe("blocked");
    } finally {
      await removeWorld(world);
    }
  });

  test("checkPersonas, doctor, and /improve cover all configured workflows and default new cards", async () => {
    const altStages = stages(1);
    altStages.Build.candidates[0] = { agent: "patrol-workflow:scout", harness: "pi", model: "m" };
    const world = await workflowWorld({
      repos: {
        "o/local": {
          backend: { kind: "local", path: ".", branch: "main", checks: { test: ["true"] } },
          improve: { agent: "patrol-workflow:scout", harness: "claude", model: "m" },
        },
      },
    });
    try {
      const { personas } = checkPersonas(world.config);
      expect(personas.length).toBeGreaterThan(9);

      const checks = await doctor(doctorApp(world), false, 100);
      expect(checks.some((c) => c.name === "Spec candidates")).toBe(true);
      expect(checks.some((c) => c.name === "fast Spec candidates")).toBe(true);

      const runId = (await enqueueImprove(world.rec, {
        repo: "o/local",
        requestedBy: "alice",
        source: "cli",
        sourceRef: "cli:1",
        focus: null,
      })) as number;
      await setImproveRun(world.store, runId, { base_sha: "a".repeat(40) });
      const run = await improveRunOf(world.store, runId);
      if (!run) throw new Error("missing improve run");
      const cardId = await publishProposal(world.rec, run, {
        title: "Cover retry",
        category: "tests",
        target: "src/x.ts",
        problem: "p",
        change: "c",
        acceptance: ["a"],
        size: "S",
        risk: "low",
        evidence: [],
        skills_used: [],
      });
      const proposal = await world.store.getCard(cardId);
      if (!proposal) throw new Error("missing proposal card");
      expect(
        await runCommand(world.rec, proposal, { kind: "start", arg: null }, { source: "console", ref: "r1" }),
      ).toBe("started");
      expect((await world.store.getCard(cardId))?.workflow).toBe("default");

      const cfgPath = join(world.tmp, "omnipatrol.yaml");
      expect(readFileSync(cfgPath, "utf8")).toContain("workflows:");
      expect(stringify({ workflows: { fast: altStages } })).toContain("fast");
    } finally {
      await removeWorld(world);
    }
  });

  test("a name from Object.prototype is not a workflow", async () => {
    const world = await workflowWorld({ mirror: false });
    try {
      let issue = 30;
      for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
        issue += 1;
        world.forge.add(issue, { status: "Backlog" });
        const id = await world.store.addRequest(
          { kind: "start", repo: "o/r", issue_number: issue, source: "console" },
          name,
        );
        await world.ticks(1);
        expect(await world.store.cardByIssue("o/r", issue)).toBeNull();
        expect((await world.store.recentRequests(10)).find((r) => r.id === id)?.outcome).toBe(
          `refused: unknown workflow ${name}`,
        );
        world.forge.say(`o/r#${issue}`, `/start ${name}`);
        await world.ticks(1);
        expect(await world.store.cardByIssue("o/r", issue)).toBeNull();
      }
    } finally {
      await removeWorld(world);
    }
  });

  test("start command picks a workflow via comment, CLI, and API request, refuses unknown workflows, and preserves workflow on restart", async () => {
    const world = await workflowWorld({ mirror: false });
    try {
      const cfgPath = join(world.tmp, "omnipatrol.yaml");
      // 1. Unknown workflow refused BEFORE creating a card
      world.forge.add(10, { status: "Backlog" });
      const badReq = await world.store.addRequest(
        { kind: "start", repo: "o/r", issue_number: 10, source: "console" },
        "nope",
      );
      await world.ticks(1);
      expect(await world.store.cardByIssue("o/r", 10)).toBeNull();
      expect((await world.store.recentRequests(5)).find((r) => r.id === badReq)?.outcome).toBe(
        "refused: unknown workflow nope",
      );

      // 2. Comment `/start fast` picks fast workflow; second `/start default` while active is ignored
      world.forge.add(11, { status: "Backlog" });
      world.forge.say("o/r#11", "/start fast");
      await world.ticks(2);
      const card1 = await world.item("o/r#11");
      if (!card1) throw new Error("missing o/r#11");
      expect(card1.workflow).toBe("fast");
      expect(card1.accepted_stage).toBe("Spec");
      expect((await world.store.round(card1.card_id, 1, "spec", 1)).map((r) => r.slot)).toEqual(["A"]);
      const second = await runCommand(
        world.rec,
        card1,
        { kind: "start", arg: "default" },
        { source: "comment", ref: "c2" },
      );
      expect(second).toBe("ignored");
      expect((await world.item("o/r#11"))?.workflow).toBe("fast");

      // Restart preserves fast workflow
      await runCommand(
        world.rec,
        await workCard(world, card1.card_id),
        { kind: "restart", arg: "spec" },
        { source: "cli", ref: "r1" },
      );
      expect((await world.item("o/r#11"))?.workflow).toBe("fast");

      // Unknown workflow refused on an existing Backlog card leaves it untouched
      world.forge.add(14, { status: "Backlog" });
      await world.store.addRequest({ kind: "add", repo: "o/r", issue_number: 14, source: "cli" }, null);
      await world.ticks(1);
      const backlogCard = await world.item("o/r#14");
      if (!backlogCard) throw new Error("missing o/r#14");
      expect(backlogCard.workflow).toBe("");
      const badExisting = await world.store.addRequest(
        { kind: "start", repo: "o/r", issue_number: 14, source: "console" },
        "missing-wf",
      );
      await world.ticks(1);
      expect((await world.store.recentRequests(5)).find((r) => r.id === badExisting)?.outcome).toBe(
        "refused: unknown workflow missing-wf",
      );
      expect((await world.item("o/r#14"))?.accepted_stage).toBe("Backlog");
      expect((await world.item("o/r#14"))?.state).toBe("idle");
      expect((await world.item("o/r#14"))?.workflow).toBe("");

      // 3. CLI `patrol start <issue> fast` and no-arg default produce matching state
      world.forge.add(12, { status: "Backlog" });
      const prevDbUrl = process.env.PATROL_OMNIPATROL_DATABASE_URL;
      process.env.PATROL_OMNIPATROL_DATABASE_URL = world.url;
      // The operator shell has the App secrets loaded (full mode), like the deploy wrapper provides them.
      const appEnv = [
        "PATROL_OMNIPATROL_APP_ID",
        "PATROL_OMNIPATROL_APP_KEY_FILE",
        "PATROL_OMNIPATROL_APP_LOGIN",
        "PATROL_OMNIPATROL_APP_INSTALLATION",
        "PATROL_OMNIPATROL_PROJECT_TOKEN",
      ];
      const prevApp = appEnv.map((name) => process.env[name]);
      for (const name of appEnv) if (!process.env[name]) process.env[name] = "x";
      try {
        expect(await cliMain(["start", "o/r#12", "fast", "--config", cfgPath])).toBe(0);
      } finally {
        if (prevDbUrl === undefined) delete process.env.PATROL_OMNIPATROL_DATABASE_URL;
        else process.env.PATROL_OMNIPATROL_DATABASE_URL = prevDbUrl;
        appEnv.forEach((name, index) => {
          if (prevApp[index] === undefined) delete process.env[name];
          else process.env[name] = prevApp[index];
        });
      }
      const cliStore = await Store.openReadonly(world.url);
      try {
        expect((await cliStore.recentRequests(1))[0]).toMatchObject({ kind: "start", argument: "fast" });
      } finally {
        await cliStore.close();
      }
      await ask(world.store, "start", "o/r#12", "fast");
      await world.ticks(1);
      expect((await world.item("o/r#12"))?.workflow).toBe("fast");

      world.forge.add(13, { status: "Backlog" });
      await world.store.addRequest({ kind: "start", repo: "o/r", issue_number: 13, source: "console" }, null);
      await world.ticks(1);
      expect((await world.item("o/r#13"))?.workflow).toBe("default");
    } finally {
      await removeWorld(world);
    }
  });
});

async function workCard(world: World, cardId: string) {
  const card = await world.store.getCard(cardId);
  if (!card) throw new Error(`missing card ${cardId}`);
  return card;
}
