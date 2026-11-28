import { Agent } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { toV2AgentFields, type V2AgentFields } from "../compat/agent"
import { computeV1Config, publishModelCatalog, type CatalogProvider } from "../compat/v1-config"

type AgentEditor = Parameters<Parameters<Context["agent"]["transform"]>[0]>[0]
type Cleanup = () => Promise<void>

export type AgentState = {
  agents: ReadonlyMap<string, V2AgentFields>
  owned: ReadonlySet<string>
  defaultAgent: string | undefined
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

async function computeAgentState(ctx: Context): Promise<AgentState> {
  const models = (await ctx.model.list()).data as unknown as CatalogModel[]
  await publishModelCatalog(catalogFromModels(models))
  const selected = (await ctx.model.default()).data as unknown as CatalogModel | undefined
  const v1 = await computeV1Config({
    directory: ctx.location.directory,
    model: selected ? `${selected.providerID}/${selected.id}` : undefined,
  })
  const agents = new Map([...v1.agents].map(([id, agent]) => [id, toV2AgentFields(agent)]))
  return { agents, owned: v1.owned, defaultAgent: v1.defaultAgent }
}

export function applyAgentState(editor: AgentEditor, state: AgentState): void {
  for (const [id, fields] of state.agents) {
    // V1 also loads agents from OpenCode's and Claude Code's agent folders. OpenCode 2 loads those itself, so an
    // agent it already has is left to it unless oh-my-openagent defines that agent.
    if (!state.owned.has(id) && editor.get(id) !== undefined) continue
    if (fields.disabled === true) {
      editor.remove(id)
      continue
    }
    editor.update(id, (agent) => {
      if (fields.name !== undefined) agent.name = fields.name as typeof agent.name
      if (fields.description !== undefined) agent.description = fields.description
      if (fields.mode !== undefined) agent.mode = fields.mode
      if (fields.hidden !== undefined) agent.hidden = fields.hidden
      if (fields.color !== undefined) agent.color = fields.color
      if (fields.steps !== undefined) agent.steps = fields.steps
      if (fields.system !== undefined) agent.system = fields.system
      if (fields.model !== undefined) agent.model = fields.model as typeof agent.model
      // An agent omo defines starts from the base policy every V2 agent gets, not from a shipped agent's narrower
      // policy, so `explore` behaves as V1's explore did.
      if (fields.permissions.length > 0) {
        agent.permissions = [...Agent.Info.default(Agent.ID.make(id)).permissions, ...fields.permissions]
      }
    })
  }
  if (state.defaultAgent !== undefined && editor.get(state.defaultAgent) !== undefined) {
    editor.default(state.defaultAgent)
  }
}

export type AgentRegistration = { state: () => AgentState; dispose: Cleanup }

export async function registerAgents(
  ctx: Context,
  compute: (ctx: Context) => Promise<AgentState> = computeAgentState,
): Promise<AgentRegistration> {
  let state = await compute(ctx)
  const registration = await ctx.agent.transform((editor) => applyAgentState(editor, state))

  // The model catalog fills in after setup (D-016): recompute when it changes, one refresh at a time.
  const controller = new AbortController()
  let pending: Promise<void> = Promise.resolve()
  const refresh = () => {
    pending = pending
      .then(async () => {
        state = await compute(ctx)
        await ctx.agent.reload()
      })
      .catch((error: unknown) => console.error("[oh-my-openagent/v2] agent refresh failed", error))
  }
  void (async () => {
    try {
      for await (const _event of ctx.event.subscribe({
        types: ["model.updated", "provider.updated"],
        signal: controller.signal,
      })) {
        refresh()
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error("[oh-my-openagent/v2] agent catalog subscription ended", error)
    }
  })()

  return {
    state: () => state,
    dispose: async () => {
      controller.abort()
      await pending
      await registration.dispose()
    },
  }
}
