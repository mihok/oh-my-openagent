import { isGitSkillName } from "@oh-my-opencode/skills-loader-core/builtin-skills/skills/git-skill-metadata"
import {
  discoverSkills,
  extractSkillTemplate,
  getAllSkills,
  injectGitMasterConfig,
  isDisabledSkillAlias,
  type LoadedSkill,
} from "@oh-my-opencode/skills-loader-core/opencode-skill-loader"
import { matchSkillByName } from "@oh-my-opencode/skills-loader-core/skill"
import { agentKey } from "./subagents"

/** A skill OpenCode serves, as `ctx.skill.list()` returns it. */
export type NativeSkill = { name: string; description?: string; path?: string; content: string }

export type SkillResolutionOptions = {
  directory?: string
  browserProvider?: "playwright" | "dev-browser" | "playwright-cli"
  disabledSkills?: ReadonlySet<string>
  teamModeEnabled?: boolean
  gitMasterConfig?: Parameters<typeof injectGitMasterConfig>[1]
  /** The agent the skills are for; a skill limited to another agent is left out, as in V1. */
  targetAgent?: string
  /** OpenCode's own skills, consulted when a name is not among oh-my-openagent's. */
  nativeSkills?: () => Promise<readonly NativeSkill[]>
}

export type SkillResolution = { contents: string[]; error: string | null }

// A skill file's body without its frontmatter.
function body(content: string): string {
  if (!content.startsWith("---")) return content.trim()
  const end = content.indexOf("\n---", 3)
  return end === -1 ? content.trim() : content.slice(content.indexOf("\n", end + 1) + 1).trim()
}

function nativeAsLoaded(native: NativeSkill): LoadedSkill {
  return {
    name: native.name,
    scope: "config",
    definition: { name: native.name, description: native.description ?? "", template: body(native.content) },
  } as LoadedSkill
}

/**
 * The templates of the skills `load_skills` names, in request order, as V1 resolves them: oh-my-openagent's discovered
 * and built-in skills first, then OpenCode's own, matched by name or alias. The git skill gets the git-master settings
 * injected. Any unknown name fails the whole request with V1's message.
 */
export async function resolveSkillContent(
  names: readonly string[],
  options: SkillResolutionOptions,
): Promise<SkillResolution> {
  if (names.length === 0) return { contents: [], error: null }
  const base = [
    ...(await getAllSkills({
      directory: options.directory,
      browserProvider: options.browserProvider,
      disabledSkills: options.disabledSkills ? new Set(options.disabledSkills) : undefined,
      teamModeEnabled: options.teamModeEnabled,
    })),
  ]
  let nativeMerged = false
  const mergeNative = async () => {
    if (nativeMerged || !options.nativeSkills) return
    nativeMerged = true
    const known = new Set(base.map((skill) => skill.name.toLowerCase()))
    let natives: readonly NativeSkill[] = []
    try {
      natives = await options.nativeSkills()
    } catch {
      natives = []
    }
    for (const native of natives) {
      const loaded = nativeAsLoaded(native)
      if (known.has(native.name.toLowerCase())) continue
      if (options.disabledSkills && isDisabledSkillAlias(loaded, new Set(options.disabledSkills))) continue
      base.push(loaded)
      known.add(native.name.toLowerCase())
    }
  }
  const resolved = new Map<string, string>()
  const notFound: string[] = []
  for (const name of names) {
    let skill = matchSkillByName(base, name)
    if (!skill) {
      await mergeNative()
      skill = matchSkillByName(base, name)
    }
    if (!skill) {
      notFound.push(name)
      continue
    }
    const restricted = skill.definition.agent
    if (restricted && (!options.targetAgent || agentKey(restricted) !== agentKey(options.targetAgent))) continue
    const template = extractSkillTemplate(skill)
    resolved.set(name, isGitSkillName(skill.name) ? injectGitMasterConfig(template, options.gitMasterConfig) : template)
  }
  if (notFound.length > 0) {
    let available = base.map((skill) => skill.name).join(", ")
    if (!available) {
      available = (await discoverSkills({ includeClaudeCodePaths: true, directory: options.directory }))
        .map((skill) => skill.name)
        .join(", ")
    }
    return { contents: [], error: `Skills not found: ${notFound.join(", ")}. Available: ${available}` }
  }
  return { contents: [...resolved.values()], error: null }
}

/** The skills the plan agent's table lists, as V1's skill context does: oh-my-openagent's, then OpenCode's own. */
export async function listAvailableSkills(
  options: SkillResolutionOptions,
): Promise<Array<{ name: string; description: string }>> {
  const base = await getAllSkills({
    directory: options.directory,
    browserProvider: options.browserProvider,
    disabledSkills: options.disabledSkills ? new Set(options.disabledSkills) : undefined,
    teamModeEnabled: options.teamModeEnabled,
  })
  const skills = base.map((skill) => ({ name: skill.name, description: skill.definition.description ?? "" }))
  const known = new Set(skills.map((skill) => skill.name))
  let natives: readonly NativeSkill[] = []
  try {
    natives = (await options.nativeSkills?.()) ?? []
  } catch {
    natives = []
  }
  for (const native of natives) {
    if (known.has(native.name)) continue
    skills.push({ name: native.name, description: native.description ?? "" })
    known.add(native.name)
  }
  return skills
}
