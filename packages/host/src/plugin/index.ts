import { type AgentRef, agentLabel, type Config, ConfigError } from "@omnipatrol/config";
import { canonicalJson, sha256Hex } from "@omnipatrol/kernel";
import { bundleOf, loadPlugins, type Plugin, type Skill } from "./load.ts";

export { identityNames, inputRef, redactIdentity } from "./identity.ts";
export { loadPlugins, type Plugin, type Skill } from "./load.ts";
export { normalizeSkillsUsed } from "./skills-used.ts";
export { bundleFiles, taskText } from "./task.ts";

export type Persona = {
  /** `<plugin>:<agent>` */
  id: string;
  name: string;
  description: string;
  instructions: string;
  skills: Skill[];
  harness: string;
  model: string;
  effort: string | null;
  sha256: string;
};

export function resolvePersona(plugins: ReadonlyMap<string, Plugin>, ref: AgentRef, slot?: string): Persona {
  const [owner, name] = ref.agent.split(":", 2);
  const plugin = plugins.get(owner ?? "");
  const agent = plugin?.agents.get(name ?? "");
  if (!plugin || !agent) throw new ConfigError(`${slot ? `slot ${slot}: ` : ""}unknown agent ${ref.agent}`);
  const skills = bundleOf(plugin, agent, plugins);
  const sha256 = sha256Hex(
    canonicalJson({
      instructions: agent.instructions,
      skills: skills.map((skill) => [
        skill.plugin,
        skill.name,
        [...skill.files]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([path, data]) => [path, sha256Hex(data)]),
      ]),
      harness: ref.harness,
      model: ref.model,
      effort: ref.effort,
    }),
  );
  return {
    id: ref.agent,
    name: agent.name,
    description: agent.description,
    instructions: agent.instructions,
    skills,
    harness: ref.harness,
    model: ref.model,
    effort: ref.effort,
    sha256,
  };
}

/** The persona of one agent reference, read from the plugins the configuration lists. */
export function personaOf(config: Config, ref: AgentRef, slot?: string): Persona {
  return resolvePersona(loadPlugins(config.root, config.plugins), ref, slot);
}

/** Every persona the stages name, resolved, plus the warnings of the plugins. Throws on the first configuration error. */
export function checkPersonas(config: Config): { personas: Persona[]; warnings: string[] } {
  const plugins = loadPlugins(config.root, config.plugins);
  const personas: Persona[] = [];
  for (const [wfName, wf] of Object.entries(config.workflows)) {
    for (const [stage, settings] of Object.entries(wf.stages)) {
      const refs: [string, AgentRef][] = [
        ...settings.candidates.map((ref, index): [string, AgentRef] => [
          `${wfName}/${stage}/${"ABC"[index] ?? index}`,
          ref,
        ]),
        [`${wfName}/${stage}/reviewer`, settings.reviewer],
        ...(settings.reviewer_fallback
          ? [[`${wfName}/${stage}/reviewer_fallback`, settings.reviewer_fallback] as [string, AgentRef]]
          : []),
      ];
      for (const [slot, ref] of refs) personas.push(resolvePersona(plugins, ref, slot));
    }
  }
  for (const repo of config.improveRepositories()) {
    const found = config.improve(repo);
    if (!found) continue;
    personas.push(
      resolvePersona(
        plugins,
        {
          agent: found.agent,
          harness: found.harness,
          model: found.model,
          effort: found.effort,
          contexts: [],
          label: agentLabel({
            agent: found.agent,
            harness: found.harness,
            model: found.model,
            effort: found.effort,
            contexts: [],
          }),
        },
        `improve/${repo}`,
      ),
    );
  }
  return { personas, warnings: [...plugins.values()].flatMap((plugin) => plugin.warnings) };
}
