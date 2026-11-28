import type { Context } from "@opencode/plugin/promise/plugin"
import { applyAgentState, type AgentState } from "./agents"
import { toV2AgentFields, toV2Rules } from "./compat/agent"
import { toV2Provider, type ProviderDefinition } from "./compat/provider"
import {
  computeV1Config,
  publishModelCatalog,
  runStartupMigrationOnce,
  type CatalogProvider,
  type V1ConfigResult,
} from "./compat/v1-config"
import { applyProviderState } from "./providers"

type Cleanup = () => Promise<void>

/** Everything the host projects from oh-my-openagent's config into OpenCode's domains. */
export type ProjectionState = {
  agents: AgentState
  providers: readonly ProviderDefinition[]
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
  return projectV1Config(v1)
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
  }
}

const agentKey = (state: AgentState) =>
  JSON.stringify([[...state.agents], [...state.owned].sort(), state.defaultAgent, state.globalRules])
const providerKey = (providers: readonly ProviderDefinition[]) => JSON.stringify(providers)

export type ProjectionRegistration = { state: () => ProjectionState; dispose: Cleanup }

/**
 * Projects oh-my-openagent's config into OpenCode's provider and agent registries, and keeps it current: the model
 * catalog fills in after setup (D-016) and OpenCode's config can reload. A refresh reloads only the domains whose
 * projection changed, so the provider updates a reload itself causes settle instead of looping.
 */
export async function registerProjection(
  ctx: Context,
  compute: (ctx: Context) => Promise<ProjectionState> = computeProjection,
): Promise<ProjectionRegistration> {
  let state = await compute(ctx)
  const providers = await ctx.provider.transform((editor) => applyProviderState(editor, state.providers))
  const agents = await ctx.agent.transform((editor) => applyAgentState(editor, state.agents))

  const controller = new AbortController()
  let pending: Promise<void> = Promise.resolve()
  const refresh = () => {
    pending = pending
      .then(async () => {
        const next = await compute(ctx)
        const providersChanged = providerKey(next.providers) !== providerKey(state.providers)
        const agentsChanged = agentKey(next.agents) !== agentKey(state.agents)
        state = next
        if (providersChanged) await ctx.provider.reload()
        if (agentsChanged) await ctx.agent.reload()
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
      await agents.dispose()
      await providers.dispose()
    },
  }
}
