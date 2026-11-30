import type { Context } from "@opencode/plugin/promise/plugin"
import { applyAgentState, type AgentState } from "./agents"
import { buildCategoryAgents } from "./agents/categories"
import { DELEGATION_GUIDE } from "./prompts/delegation-guide"
import { SISYPHUS_JUNIOR_PROMPT } from "./prompts/sisyphus-junior"
import type { ModelCatalog } from "./delegation/categories/resolve"
import { toV2AgentFields, toV2Rules, type V2AgentFields } from "./compat/agent"
import { toV2Provider, type ProviderDefinition } from "./compat/provider"
import {
  computeV1Config,
  publishModelCatalog,
  runStartupMigrationOnce,
  type CatalogProvider,
  type V1ConfigResult,
} from "./compat/v1-config"
import { applyProviderState } from "./providers"
import type { BackgroundSettings } from "./managers/background/limits"
import { applyToolState, type OmoTool, type ToolSelection } from "./tools"
import type { CallOmoAgentSettings } from "./tools/call-omo-agent"
import { collectDisabledSkillAliases } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader"

type Cleanup = () => Promise<void>

/** Everything the host projects from oh-my-openagent's config into OpenCode's domains. */
export type ProjectionState = {
  agents: AgentState
  providers: readonly ProviderDefinition[]
  tools: ToolSelection
  delegation: DelegationSettings
}

/** The model catalog the delegation tools resolve against, as plain data. */
export type CatalogSnapshot = { available: string[]; variants: Record<string, string[]>; systemDefaultModel?: string }

/** The catalog snapshot as the resolvers read it. */
export function toModelCatalog(snapshot: CatalogSnapshot): ModelCatalog {
  const variants = new Map(Object.entries(snapshot.variants))
  return {
    available: new Set(snapshot.available),
    variants: (model) => variants.get(model),
    ...(snapshot.systemDefaultModel ? { systemDefaultModel: snapshot.systemDefaultModel } : {}),
  }
}

/** The config the delegation tools and the background manager read. */
export type DelegationSettings = CallOmoAgentSettings & {
  background: BackgroundSettings
  sisyphusAgent?: { planner_enabled?: boolean; replace_plan?: boolean; tdd?: boolean }
  gitMaster?: Record<string, unknown>
  browserProvider?: "playwright" | "dev-browser" | "playwright-cli"
  disabledSkills: string[]
  teamModeEnabled: boolean
  catalog: CatalogSnapshot
}

type CatalogModel = {
  id: string
  providerID: string
  name?: string
  enabled?: boolean
  limit?: { context?: number; input?: number; output?: number }
  capabilities?: { input?: string[]; output?: string[]; tools?: boolean; temperature?: boolean }
  variants?: Array<{ id: string; settings?: Record<string, unknown> }>
}

// V2's available models, in the metadata shape V1's model resolution reads.
export function catalogFromModels(models: readonly CatalogModel[]): CatalogProvider[] {
  const providers = new Map<string, CatalogProvider>()
  for (const model of models) {
    if (model.enabled === false) continue
    const provider = providers.get(model.providerID) ?? { id: model.providerID, models: {} }
    provider.models[model.id] = {
      id: model.id,
      ...(model.name ? { name: model.name } : {}),
      ...(model.limit ? { limit: model.limit } : {}),
      modalities: { input: model.capabilities?.input ?? [], output: model.capabilities?.output ?? [] },
      tool_call: model.capabilities?.tools ?? false,
      temperature: model.capabilities?.temperature ?? false,
      variants: Object.fromEntries((model.variants ?? []).map((variant) => [variant.id, variant.settings ?? {}])),
    }
    providers.set(model.providerID, provider)
  }
  return [...providers.values()]
}

async function computeProjection(ctx: Context): Promise<ProjectionState> {
  runStartupMigrationOnce(ctx.location.directory)
  const models = (await ctx.model.list()).data as unknown as CatalogModel[]
  await publishModelCatalog(catalogFromModels(models))
  const selected = (await ctx.model.default()).data as unknown as CatalogModel | undefined
  const v1 = await computeV1Config({
    directory: ctx.location.directory,
    model: selected ? `${selected.providerID}/${selected.id}` : undefined,
  })
  const projection = projectV1Config(v1)
  const enabled = models.filter((model) => model.enabled !== false)
  projection.delegation.catalog = {
    available: enabled.map((model) => `${model.providerID}/${model.id}`),
    variants: Object.fromEntries(
      enabled.map((model) => [`${model.providerID}/${model.id}`, (model.variants ?? []).map((variant) => variant.id)]),
    ),
    ...(selected ? { systemDefaultModel: `${selected.providerID}/${selected.id}` } : {}),
  }
  return withDelegationGuide(withCategoryAgents(projection))
}

// An agent may delegate when its last matching rule for `subagent` allows it (rules are last-match-wins).
function mayDelegate(agent: V2AgentFields): boolean {
  const rule = [...agent.permissions].reverse().find((entry) => entry.action === "subagent" && entry.resource === "*")
  return rule?.effect === "allow"
}

/**
 * Replaces V1's delegation guidance with the host's own on the agents this host owns that may delegate (D-033). The rest
 * of their prompt still comes from V1 until it moves in; where the two differ, this guide is the one to follow.
 */
function withDelegationGuide(projection: ProjectionState): ProjectionState {
  const agents = new Map(projection.agents.agents)
  for (const [id, fields] of agents) {
    if (!projection.agents.owned.has(id) || !fields.system || !mayDelegate(fields)) continue
    agents.set(id, { ...fields, system: `${fields.system}\n\n${DELEGATION_GUIDE}` })
  }
  return { ...projection, agents: { ...projection.agents, agents } }
}

/** Adds each task category as a subagent once the catalog is known (D-032). */
function withCategoryAgents(projection: ProjectionState): ProjectionState {
  // Sisyphus-Junior's prompt is the host's own, not V1's (D-033).
  const junior = projection.agents.agents.get("sisyphus-junior")
  if (junior && projection.agents.owned.has("sisyphus-junior")) {
    projection = {
      ...projection,
      agents: {
        ...projection.agents,
        agents: new Map(projection.agents.agents).set("sisyphus-junior", { ...junior, system: SISYPHUS_JUNIOR_PROMPT }),
      },
    }
  }
  const juniorModel = projection.delegation.agents["sisyphus-junior"]?.model
  const categoryAgents = buildCategoryAgents({
    categories: projection.delegation.categories,
    ...(juniorModel ? { sisyphusJuniorModel: juniorModel } : {}),
    junior: projection.agents.agents.get("sisyphus-junior"),
    catalog: toModelCatalog(projection.delegation.catalog),
    takenIds: new Set(projection.agents.agents.keys()),
  })
  for (const [name, reason] of categoryAgents.skipped) {
    console.error(`[oh-my-openagent/v2] category "${name}" is not offered as a subagent: ${reason.split("\n")[0]}`)
  }
  return {
    ...projection,
    agents: {
      ...projection.agents,
      agents: new Map([...projection.agents.agents, ...categoryAgents.agents]),
      owned: new Set([...projection.agents.owned, ...categoryAgents.agents.keys()]),
    },
  }
}

/** V1's computed config in V2's shapes. */
export function projectV1Config(v1: V1ConfigResult): ProjectionState {
  return {
    agents: {
      agents: new Map([...v1.agents].map(([id, agent]) => [id, toV2AgentFields(agent)])),
      owned: v1.owned,
      defaultAgent: v1.defaultAgent,
      globalRules: toV2Rules(v1.permission, v1.tools),
    },
    providers: Object.entries(v1.providers).map(([id, provider]) => toV2Provider(id, provider)),
    tools: {
      disabled: v1.pluginConfig.disabled_tools ?? [],
      ...(v1.pluginConfig.experimental?.max_tools ? { maxTools: v1.pluginConfig.experimental.max_tools } : {}),
      revision: JSON.stringify(v1.pluginConfig.categories ?? {}),
    },
    delegation: {
      background: (v1.pluginConfig.background_task ?? {}) as BackgroundSettings,
      agents: (v1.pluginConfig.agents ?? {}) as DelegationSettings["agents"],
      categories: (v1.pluginConfig.categories ?? {}) as DelegationSettings["categories"],
      disabledAgents: v1.pluginConfig.disabled_agents ?? [],
      ...(v1.pluginConfig.sisyphus_agent ? { sisyphusAgent: v1.pluginConfig.sisyphus_agent } : {}),
      ...(v1.pluginConfig.git_master ? { gitMaster: v1.pluginConfig.git_master as Record<string, unknown> } : {}),
      ...(v1.pluginConfig.browser_automation_engine?.provider
        ? { browserProvider: v1.pluginConfig.browser_automation_engine.provider }
        : {}),
      disabledSkills: [...collectDisabledSkillAliases(v1.pluginConfig as never)],
      teamModeEnabled: v1.pluginConfig.team_mode?.enabled ?? false,
      catalog: { available: [], variants: {} },
    },
  }
}

const agentKey = (state: AgentState) =>
  JSON.stringify([[...state.agents], [...state.owned].sort(), state.defaultAgent, state.globalRules])
const providerKey = (providers: readonly ProviderDefinition[]) => JSON.stringify(providers)
const toolKey = (selection: ToolSelection) =>
  JSON.stringify([[...selection.disabled].sort(), selection.maxTools, selection.revision])

export type ProjectionRegistration = { state: () => ProjectionState; dispose: Cleanup }

/**
 * Projects oh-my-openagent's config into OpenCode's provider, agent, and tool registries, and keeps it current: the model
 * catalog fills in after setup (D-016) and OpenCode's config can reload. A refresh reloads only the domains whose
 * projection changed, so the provider updates a reload itself causes settle instead of looping.
 */
export async function registerProjection(
  ctx: Context,
  compute: (ctx: Context) => Promise<ProjectionState> = computeProjection,
  tools: readonly OmoTool[] = [],
): Promise<ProjectionRegistration> {
  let state = await compute(ctx)
  const providers = await ctx.provider.transform((editor) => applyProviderState(editor, state.providers))
  const agents = await ctx.agent.transform((editor) => applyAgentState(editor, state.agents))
  const registered = await ctx.tool.transform((editor) => applyToolState(editor, tools, state.tools))

  const controller = new AbortController()
  let pending: Promise<void> = Promise.resolve()
  const refresh = () => {
    pending = pending
      .then(async () => {
        const next = await compute(ctx)
        const providersChanged = providerKey(next.providers) !== providerKey(state.providers)
        const agentsChanged = agentKey(next.agents) !== agentKey(state.agents)
        const toolsChanged = toolKey(next.tools) !== toolKey(state.tools)
        state = next
        if (providersChanged) await ctx.provider.reload()
        if (agentsChanged) await ctx.agent.reload()
        if (toolsChanged) await ctx.tool.reload()
      })
      .catch((error: unknown) => console.error("[oh-my-openagent/v2] config refresh failed", error))
  }
  void (async () => {
    try {
      for await (const _event of ctx.event.subscribe({
        types: ["model.updated", "provider.updated", "config.updated"],
        signal: controller.signal,
      })) {
        refresh()
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error("[oh-my-openagent/v2] config subscription ended", error)
    }
  })()

  return {
    state: () => state,
    dispose: async () => {
      controller.abort()
      await pending
      await registered.dispose()
      await agents.dispose()
      await providers.dispose()
    },
  }
}
