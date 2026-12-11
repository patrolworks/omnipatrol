import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ConfigError } from "@omnipatrol/config";
import {
  checkAgentsMd,
  checkSkill,
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_SKILLS,
  type Manifest,
  manifestSchema,
} from "./validate.ts";

export type Skill = {
  plugin: string;
  name: string;
  description: string;
  files: [path: string, data: Uint8Array][];
};
export type AgentDef = { name: string; description: string; instructions: string; skills: string[] };
export type Plugin = {
  name: string;
  version: string;
  root: string;
  agents: Map<string, AgentDef>;
  skills: Map<string, Skill>;
  warnings: string[];
};

/** What a plugin may hold besides its open-format parts. Anything else is ignored, with a warning. */
const QUIET = new Set(["plugin.json", "agents", "skills", "README.md", "LICENSE", "LICENSE.md"]);

export function loadPlugins(root: string, paths: string[]): Map<string, Plugin> {
  const plugins = new Map<string, Plugin>();
  for (const path of paths) {
    const plugin = loadPlugin(resolve(root, path), path);
    if (plugins.has(plugin.name)) throw new ConfigError(`plugin ${path}: duplicate plugin name ${plugin.name}`);
    plugins.set(plugin.name, plugin);
  }
  for (const plugin of plugins.values()) checkBundles(plugin, plugins);
  return plugins;
}

function loadPlugin(dir: string, label: string): Plugin {
  let manifest: Manifest;
  try {
    manifest = manifestSchema.parse(JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8")));
  } catch (exc) {
    throw new ConfigError(`plugin ${label}: ${exc instanceof Error ? exc.message : "unreadable plugin.json"}`);
  }
  const warnings = readdirSync(dir)
    .filter((entry) => !QUIET.has(entry))
    .sort()
    .map((entry) => `plugin ${manifest.name}: ignored ${entry}, it is not part of the open format`);
  const agents = new Map<string, AgentDef>();
  const declared = new Set(Object.keys(manifest.agents));
  for (const entry of listDirs(join(dir, "agents"))) {
    if (!declared.has(entry))
      throw new ConfigError(`plugin ${manifest.name}: agents/${entry} is not declared in plugin.json`);
  }
  for (const [name, def] of Object.entries(manifest.agents)) {
    const file = join(dir, "agents", name, "AGENTS.md");
    if (!existsSync(file)) throw new ConfigError(`plugin ${manifest.name}: agent ${name} has no AGENTS.md`);
    const instructions = checkAgentsMd(`${manifest.name}:${name}`, readFileSync(file, "utf8"));
    agents.set(name, { name, description: def.description, instructions, skills: def.skills });
  }
  const skills = new Map<string, Skill>();
  for (const entry of listDirs(join(dir, "skills"))) skills.set(entry, loadSkill(dir, manifest.name, entry));
  return { name: manifest.name, version: manifest.version, root: dir, agents, skills, warnings };
}

function loadSkill(dir: string, plugin: string, name: string): Skill {
  const base = join(dir, "skills", name);
  const id = `${plugin}:${name}`;
  const file = join(base, "SKILL.md");
  if (!existsSync(file)) throw new ConfigError(`skill ${id}: no SKILL.md`);
  const text = readFileSync(file, "utf8");
  const { description } = checkSkill(id, name, text);
  const files: [string, Uint8Array][] = [["SKILL.md", new TextEncoder().encode(text)]];
  const refs = join(base, "references");
  if (existsSync(refs)) {
    for (const entry of readdirSync(refs).sort()) {
      const path = join(refs, entry);
      if (statSync(path).isDirectory()) throw new ConfigError(`skill ${id}: references/ has a single level`);
      if (!text.includes(`references/${entry}`))
        throw new ConfigError(`skill ${id}: references/${entry} is not linked from SKILL.md`);
      files.push([`references/${entry}`, new Uint8Array(readFileSync(path))]);
    }
  }
  return { plugin, name, description, files };
}

function listDirs(path: string): string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path)
    .filter((entry) => statSync(join(path, entry)).isDirectory())
    .sort();
}

/** The skills an agent names, resolved across the configured plugins. Too many or too big is a configuration error. */
export function bundleOf(plugin: Plugin, agent: AgentDef, plugins: ReadonlyMap<string, Plugin>): Skill[] {
  const id = `${plugin.name}:${agent.name}`;
  const found = new Map<string, Skill>();
  for (const ref of agent.skills) {
    const [owner, skill] = ref.includes(":") ? ref.split(":", 2) : [plugin.name, ref];
    const resolved = plugins.get(owner ?? "")?.skills.get(skill ?? "");
    if (!resolved) throw new ConfigError(`agent ${id}: unknown skill ${ref}`);
    found.set(`${resolved.plugin}:${resolved.name}`, resolved);
  }
  const bundle = [...found.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, skill]) => skill);
  // The limits are the named ones: a task.md that grew past them is a bundle nobody read whole.
  if (bundle.length > MAX_BUNDLE_SKILLS)
    throw new ConfigError(`agent ${id}: the bundle carries ${bundle.length} skills, over ${MAX_BUNDLE_SKILLS}`);
  const bytes = bundle.reduce((sum, skill) => sum + skill.files.reduce((inner, [, data]) => inner + data.length, 0), 0);
  if (bytes > MAX_BUNDLE_BYTES)
    throw new ConfigError(`agent ${id}: the bundle is ${bytes} bytes, over ${MAX_BUNDLE_BYTES}`);
  return bundle;
}

function checkBundles(plugin: Plugin, plugins: ReadonlyMap<string, Plugin>): void {
  for (const agent of plugin.agents.values()) bundleOf(plugin, agent, plugins);
}
