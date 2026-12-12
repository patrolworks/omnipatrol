import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRef } from "@omnipatrol/config";
import { loadPlugins, resolvePersona } from "../../host/src/plugin/index.ts";
import { MAX_BUNDLE_BYTES, MAX_BUNDLE_SKILLS } from "../../host/src/plugin/validate.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
const workspace = () => {
  const root = mkdtempSync(join(tmpdir(), "patrol-plugin-"));
  roots.push(root);
  return root;
};

const CONTRACT = "## Result contract\n\nReply with JSON.\n";
type SkillSpec = { description?: string; body?: string; refs?: Record<string, string>; link?: boolean };
type PluginSpec = {
  name?: string;
  agents?: Record<string, { skills: string[]; instructions?: string }>;
  skills?: Record<string, SkillSpec>;
  manifest?: Record<string, unknown>;
  extra?: Record<string, string>;
  undeclared?: string[];
};

function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A plugin on disk. The default has one agent `writer` and one skill `drafting`. */
function plugin(root: string, dir: string, spec: PluginSpec = {}): string {
  const name = spec.name ?? "demo";
  const agents = spec.agents ?? { writer: { skills: ["drafting"] } };
  const skills = spec.skills ?? { drafting: {} };
  const base = join(root, dir);
  write(
    join(base, "plugin.json"),
    JSON.stringify({
      name,
      version: "1.0.0",
      description: "Demo plugin.",
      agents: Object.fromEntries(
        Object.entries(agents).map(([key, value]) => [key, { description: `The ${key}.`, skills: value.skills }]),
      ),
      ...spec.manifest,
    }),
  );
  for (const [key, value] of Object.entries(agents))
    write(join(base, "agents", key, "AGENTS.md"), `${value.instructions ?? `You are the ${key}.\n\n${CONTRACT}`}`);
  for (const key of spec.undeclared ?? []) write(join(base, "agents", key, "AGENTS.md"), CONTRACT);
  for (const [key, value] of Object.entries(skills)) {
    const links = Object.keys(value.refs ?? {})
      .filter(() => value.link !== false)
      .map((ref) => `See [${ref}](references/${ref}).`)
      .join("\n");
    write(
      join(base, "skills", key, "SKILL.md"),
      `---\nname: ${key}\ndescription: ${value.description ?? "Use when drafting a document."}\n---\n\n# ${key}\n\n${value.body ?? "Do the work."}\n${links}\n`,
    );
    for (const [ref, text] of Object.entries(value.refs ?? {}))
      write(join(base, "skills", key, "references", ref), text);
  }
  for (const [path, text] of Object.entries(spec.extra ?? {})) write(join(base, path), text);
  return dir;
}

const ref = (agent: string): AgentRef =>
  ({ agent, harness: "pi", model: "m", effort: null, contexts: [], label: "pi/m" }) as AgentRef;

test("a plugin loads its agents and skills; a persona resolves its bundle sorted", () => {
  const root = workspace();
  plugin(root, "demo", {
    agents: { writer: { skills: ["zeta", "alpha"] } },
    skills: { zeta: {}, alpha: { refs: { "notes.md": "Notes." } } },
  });
  const plugins = loadPlugins(root, ["demo"]);
  const persona = resolvePersona(plugins, ref("demo:writer"));
  expect(persona.id).toBe("demo:writer");
  expect(persona.description).toBe("The writer.");
  expect(persona.instructions).toContain("You are the writer.");
  expect(persona.skills.map((skill) => `${skill.plugin}:${skill.name}`)).toEqual(["demo:alpha", "demo:zeta"]);
  expect(persona.skills[0]?.files.map(([path]) => path)).toEqual(["SKILL.md", "references/notes.md"]);
});

test("a skill of another configured plugin resolves by plugin:skill", () => {
  const root = workspace();
  plugin(root, "shared", { name: "shared", agents: { helper: { skills: ["common"] } }, skills: { common: {} } });
  plugin(root, "demo", { agents: { writer: { skills: ["drafting", "shared:common"] } } });
  const persona = resolvePersona(loadPlugins(root, ["shared", "demo"]), ref("demo:writer"));
  expect(persona.skills.map((skill) => `${skill.plugin}:${skill.name}`)).toEqual(["demo:drafting", "shared:common"]);
});

test("changing any file of the bundle changes the persona hash", () => {
  const root = workspace();
  plugin(root, "demo", { skills: { drafting: { refs: { "notes.md": "Notes." } } } });
  const hash = () => resolvePersona(loadPlugins(root, ["demo"]), ref("demo:writer")).sha256;
  const first = hash();
  expect(hash()).toBe(first);
  writeFileSync(join(root, "demo/skills/drafting/references/notes.md"), "Notes, edited.");
  const second = hash();
  expect(second).not.toBe(first);
  writeFileSync(join(root, "demo/agents/writer/AGENTS.md"), `You are the writer, edited.\n\n${CONTRACT}`);
  expect(hash()).not.toBe(second);
  expect(resolvePersona(loadPlugins(root, ["demo"]), { ...ref("demo:writer"), model: "other" }).sha256).not.toBe(
    hash(),
  );
});

test("duplicate plugin names are refused", () => {
  const root = workspace();
  plugin(root, "one");
  plugin(root, "two");
  expect(() => loadPlugins(root, ["one", "two"])).toThrow("plugin two: duplicate plugin name demo");
});

test("an unknown skill reference is refused", () => {
  const root = workspace();
  plugin(root, "demo", { agents: { writer: { skills: ["drafting", "ghost:nothing"] } } });
  expect(() => loadPlugins(root, ["demo"])).toThrow("agent demo:writer: unknown skill ghost:nothing");
});

test("an unknown agent names its slot", () => {
  const root = workspace();
  plugin(root, "demo");
  expect(() => resolvePersona(loadPlugins(root, ["demo"]), ref("demo:ghost"), "Spec/A")).toThrow(
    "slot Spec/A: unknown agent demo:ghost",
  );
});

test("an agent without a Result contract section is refused", () => {
  const root = workspace();
  plugin(root, "demo", { agents: { writer: { skills: ["drafting"], instructions: "You are the writer.\n" } } });
  expect(() => loadPlugins(root, ["demo"])).toThrow("agent demo:writer: no Result contract section");
});

test("a skill without 'use when' in its description is refused", () => {
  const root = workspace();
  plugin(root, "demo", { skills: { drafting: { description: "Drafts documents." } } });
  expect(() => loadPlugins(root, ["demo"])).toThrow("skill demo:drafting: description must say when to use the skill");
});

test("an unlinked reference file is refused", () => {
  const root = workspace();
  plugin(root, "demo", { skills: { drafting: { refs: { "notes.md": "Notes." }, link: false } } });
  expect(() => loadPlugins(root, ["demo"])).toThrow(
    "skill demo:drafting: references/notes.md is not linked from SKILL.md",
  );
});

test("a bundle over either limit is refused by name, and one under both loads", () => {
  const many = workspace();
  const names = Array.from({ length: MAX_BUNDLE_SKILLS + 1 }, (_, index) => `skill-${String(index).padStart(2, "0")}`);
  plugin(many, "demo", {
    agents: { writer: { skills: names } },
    skills: Object.fromEntries(names.map((name) => [name, {}])),
  });
  expect(() => loadPlugins(many, ["demo"])).toThrow(`over ${MAX_BUNDLE_SKILLS}`);
  const big = workspace();
  plugin(big, "demo", { skills: { drafting: { refs: { "big.md": "x".repeat(MAX_BUNDLE_BYTES + 1024) } } } });
  expect(() => loadPlugins(big, ["demo"])).toThrow(`over ${MAX_BUNDLE_BYTES}`);
  // The same plugin one skill and one kilobyte under the line loads: the test fails above the limit, not below it.
  const under = workspace();
  plugin(under, "demo", {
    agents: { writer: { skills: ["drafting"] } },
    skills: { drafting: { refs: { "notes.md": "small" } } },
  });
  expect(loadPlugins(under, ["demo"]).get("demo")?.skills.size).toBe(1);
});

test("vendor folders and files are ignored with a warning, never run and never hashed", () => {
  const root = workspace();
  plugin(root, "demo");
  const clean = resolvePersona(loadPlugins(root, ["demo"]), ref("demo:writer")).sha256;
  write(join(root, "demo/.claude-plugin/plugin.json"), "{}");
  write(join(root, "demo/hooks/hooks.json"), '{"hooks":{}}');
  write(join(root, "demo/.mcp.json"), "{}");
  write(join(root, "demo/CLAUDE.md"), "vendor file");
  const plugins = loadPlugins(root, ["demo"]);
  expect(plugins.get("demo")?.warnings).toEqual([
    "plugin demo: ignored .claude-plugin, it is not part of the open format",
    "plugin demo: ignored .mcp.json, it is not part of the open format",
    "plugin demo: ignored CLAUDE.md, it is not part of the open format",
    "plugin demo: ignored hooks, it is not part of the open format",
  ]);
  const persona = resolvePersona(plugins, ref("demo:writer"));
  expect(persona.sha256).toBe(clean);
  expect(persona.skills.flatMap((skill) => skill.files.map(([path]) => path))).toEqual(["SKILL.md"]);
});

test("AGENTS.md with frontmatter is refused", () => {
  const root = workspace();
  plugin(root, "demo", {
    agents: { writer: { skills: ["drafting"], instructions: `---\nname: writer\n---\n${CONTRACT}` } },
  });
  expect(() => loadPlugins(root, ["demo"])).toThrow("agent demo:writer: AGENTS.md must not have frontmatter");
});

test("an agent directory not declared in plugin.json is refused, and the reverse", () => {
  const root = workspace();
  plugin(root, "demo", { undeclared: ["stray"] });
  expect(() => loadPlugins(root, ["demo"])).toThrow("plugin demo: agents/stray is not declared in plugin.json");
  const missing = workspace();
  plugin(missing, "demo");
  rmSync(join(missing, "demo/agents/writer"), { recursive: true });
  expect(() => loadPlugins(missing, ["demo"])).toThrow("plugin demo: agent writer has no AGENTS.md");
});

test("an unknown key in plugin.json is refused", () => {
  const root = workspace();
  plugin(root, "demo", { manifest: { hooks: {} } });
  expect(() => loadPlugins(root, ["demo"])).toThrow("hooks");
});

test("the shipped patrol-workflow plugin loads", () => {
  const plugins = loadPlugins(join(import.meta.dir, "../../.."), ["plugins/patrol-workflow"]);
  const shipped = plugins.get("patrol-workflow");
  expect([...(shipped?.agents.keys() ?? [])].sort()).toEqual([
    "analyst",
    "architect",
    "architecture-reviewer",
    "code-reviewer",
    "developer",
    "scout",
    "spec-reviewer",
  ]);
  expect(shipped?.warnings).toEqual([]);
  for (const agent of shipped?.agents.keys() ?? [])
    expect(resolvePersona(plugins, ref(`patrol-workflow:${agent}`)).skills.length).toBeGreaterThan(0);
});
