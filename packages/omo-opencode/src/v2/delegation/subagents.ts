import { resolveModelForDelegateTask } from "@oh-my-opencode/delegate-core"
import {
  AGENT_MODEL_REQUIREMENTS,
  buildFallbackChainFromModels,
  findMostSpecificFallbackEntry,
  flattenToFallbackModelStrings,
  fuzzyMatchModel,
  normalizeFallbackModels,
  parseModelString,
  type DelegatedModelConfig,
  type FallbackEntry,
} from "@oh-my-opencode/model-core"
import { createModelDistributor } from "@oh-my-opencode/omo-config-core"
import type { CategoriesConfig, CategoryModelEntry } from "./categories/types"
import type { ModelCatalog } from "./categories/resolve"

// How `task(subagent_type=…)` picks its agent and model, as V1 does.

const INVISIBLE = /[\u200B-\u200D\uFEFF\u2060]/g

/** An agent's config key from any of its names: `Sisyphus - ultraworker` and `sisyphus` are both `sisyphus`. */
export function agentKey(name: string): string {
  const stripped = name
    .replace(INVISIBLE, "")
    .replace(/^\d+\|/, "")
    .trim()
    .toLowerCase()
  const head = stripped.split(" - ")[0]?.split(" (")[0] ?? stripped
  return head.trim().replace(/\s+/g, "-")
}

export const isPlanAgent = (name: string | undefined) => name !== undefined && agentKey(name) === "plan"
export const isPlanFamily = (name: string | undefined) =>
  name !== undefined && ["plan", "prometheus"].includes(agentKey(name))
const COORDINATORS = ["prometheus"]

function sanitizeSubagentType(value: string): string {
  return value
    .trim()
    .replace(/^[\\/"']+|[\\/"']+$/g, "")
    .trim()
}

/** An agent OpenCode serves, as `ctx.agent.list()` returns it. */
export type ServedAgent = {
  id: string
  name?: string
  mode?: "subagent" | "primary" | "all"
  hidden?: boolean
  model?: { providerID: string; id: string; variant?: string }
}

export type AgentOverride = {
  model?: string
  variant?: string
  category?: string
  models?: CategoryModelEntry[]
  models_distribution?: "sequential" | "round_robin"
  fallback_models?: string | Array<string | { model: string; variant?: string }>
}

export type SubagentMatch = { error: string } | { agent: ServedAgent; agentToUse: string }

/** V1's checks before a subagent is looked up. Undefined when the request may go ahead. */
export function subagentPreflightError(
  requested: string | undefined,
  parentAgent: string | undefined,
  categoryExamples: string,
): string | undefined {
  if (!requested?.trim()) return "Agent name cannot be empty."
  const name = sanitizeSubagentType(requested)
  if (agentKey(name) === "sisyphus-junior") {
    const hint = categoryExamples
      ? `Use category parameter instead (e.g., ${categoryExamples}).`
      : "Use the category parameter instead (pick one of: quick, deep, ultrabrain, visual-engineering, artistry, writing)."
    return `Cannot use subagent_type="Sisyphus-Junior" directly. ${hint}

Sisyphus-Junior is spawned automatically when you specify a category. Pick the appropriate category for your task domain.`
  }
  if (isPlanFamily(name) && isPlanFamily(parentAgent)) {
    return `You are a plan-family agent (plan/prometheus). You cannot delegate to other plan-family agents via task.

Create the work plan directly - that's your job as the planning agent.`
  }
  if (COORDINATORS.includes(agentKey(name))) {
    return `Cannot delegate to coordinator agent "${name}" via task(). Coordinator agents (${COORDINATORS.join(", ")}) own the orchestration loop and must not be used as subagent targets: doing so creates duplicate coordinators and conflicting team state. Select a worker agent (e.g., sisyphus-junior via category, hephaestus, oracle) instead.`
  }
  return undefined
}

const displayName = (agent: ServedAgent) => agent.name ?? agent.id
const callable = (agent: ServedAgent) => agent.mode === "all" || agent.mode === "subagent"
const demotedPlan = (agent: ServedAgent) =>
  agent.hidden === true && agent.mode === "subagent" && agentKey(agent.id) === "plan"
const visible = (agent: ServedAgent) => agent.hidden !== true || demotedPlan(agent)

function matches(agent: ServedAgent, requested: string): boolean {
  const wanted = new Set([requested.trim().toLowerCase(), agentKey(requested)])
  return [agent.id, displayName(agent)].some(
    (name) => wanted.has(name.trim().toLowerCase()) || wanted.has(agentKey(name)),
  )
}

// V1 named subagents by their OpenCode 1 names, which are their config keys; OpenCode 2's ids are those keys.
function callableNames(agents: readonly ServedAgent[]): string {
  return agents
    .filter((agent) => callable(agent) && visible(agent))
    .map((agent) => agent.id)
    .sort()
    .join(", ")
}

/**
 * The served agent `subagent_type` names, as V1 matches it: case-insensitively by name or config key, among agents
 * that may run as subagents. A primary agent is refused, except that `plan` falls back to a hidden subagent `plan`
 * when OpenCode serves none and the planner is not disabled.
 */
export function matchSubagent(
  requested: string,
  agents: readonly ServedAgent[],
  sisyphusAgent: { planner_enabled?: boolean; replace_plan?: boolean } | undefined,
): SubagentMatch {
  const name = sanitizeSubagentType(requested)
  const primary = agents.find((agent) => agent.mode === "primary" && matches(agent, name))
  const match = agents.find((agent) => callable(agent) && visible(agent) && matches(agent, name))
  const planFallback =
    !primary &&
    !agents.some(demotedPlan) &&
    !match &&
    isPlanAgent(name) &&
    sisyphusAgent?.planner_enabled !== false &&
    sisyphusAgent?.replace_plan !== false
  if (agentKey(name) === "build" && !primary && !match) {
    return { error: `Unknown agent: "${name}". Available agents: ${callableNames(agents)}` }
  }
  if (primary && !planFallback) {
    return {
      error: `Cannot delegate to primary agent "${displayName(primary)}" via task. Select that agent directly instead.`,
    }
  }
  if (planFallback) return { agent: { id: "plan", name: "plan", mode: "subagent" }, agentToUse: "plan" }
  if (!match) return { error: `Unknown agent: "${name}". Available agents: ${callableNames(agents)}` }
  return { agent: match, agentToUse: match.id }
}

const distributeModels = createModelDistributor()
const entryModel = (entry: CategoryModelEntry | undefined) => (typeof entry === "string" ? entry : entry?.model)
const toConfig = (model: string | undefined): DelegatedModelConfig | undefined =>
  model ? (parseModelString(model) ?? undefined) : undefined

/**
 * The model a subagent runs on, as V1 resolves it: the user's agent override (its `models` chain, `model`, or its
 * category's), else the agent's fallback chain against the available models, else the agent's own model if available.
 * A user's own `variant` takes precedence over a fallback entry's (D-031).
 */
export function resolveSubagentModel(input: {
  agentToUse: string
  agent: ServedAgent
  agents?: Record<string, AgentOverride | undefined>
  categories?: CategoriesConfig
  catalog: ModelCatalog
}): { categoryModel?: DelegatedModelConfig; fallbackChain?: FallbackEntry[] } {
  const key = agentKey(input.agentToUse)
  const override =
    input.agents?.[key] ?? Object.entries(input.agents ?? {}).find(([name]) => name.toLowerCase() === key)?.[1]
  const requirement = AGENT_MODEL_REQUIREMENTS[key]
  const categoryConfig = override?.category ? input.categories?.[override.category] : undefined
  const chainConfig = override?.models?.length ? override : !override?.model ? categoryConfig : undefined
  const canonical =
    chainConfig?.models_distribution === "round_robin" && chainConfig.models?.length
      ? [
          ...distributeModels(
            chainConfig === override ? `agent:${key}` : `category:${override?.category}`,
            chainConfig.models,
            "round_robin",
          ),
        ]
      : undefined
  const explicitModel = entryModel(canonical?.[0]) ?? override?.model ?? categoryConfig?.model
  const fallbacks = normalizeFallbackModels(
    canonical?.slice(1) ?? override?.fallback_models ?? categoryConfig?.fallback_models,
  )
  const available = input.catalog.available
  const agentModel = input.agent.model ? `${input.agent.model.providerID}/${input.agent.model.id}` : undefined
  let categoryModel: DelegatedModelConfig | undefined
  let fallbackChain: FallbackEntry[] | undefined
  const withParams = (model: DelegatedModelConfig, variant: string | undefined): DelegatedModelConfig => ({
    ...model,
    ...(variant ? { variant } : {}),
    ...(categoryConfig?.reasoning !== undefined
      ? { reasoning: categoryConfig.reasoning }
      : categoryConfig?.reasoningEffort !== undefined
        ? { reasoningEffort: categoryConfig.reasoningEffort }
        : {}),
    ...(categoryConfig?.temperature !== undefined ? { temperature: categoryConfig.temperature } : {}),
    ...(categoryConfig?.top_p !== undefined ? { top_p: categoryConfig.top_p } : {}),
    ...(categoryConfig?.maxTokens !== undefined ? { maxTokens: categoryConfig.maxTokens } : {}),
    ...(categoryConfig?.thinking !== undefined ? { thinking: categoryConfig.thinking } : {}),
    ...(categoryConfig?.tools !== undefined ? { tools: categoryConfig.tools } : {}),
  })

  if (canonical || override?.model || categoryConfig?.model || requirement || agentModel) {
    const resolution = resolveModelForDelegateTask(
      {
        userModel: explicitModel,
        userFallbackModels: flattenToFallbackModelStrings(fallbacks),
        categoryDefaultModel: agentModel,
        fallbackChain: requirement?.fallbackChain,
        availableModels: available,
      },
      {
        connectedProviders: available.size === 0 ? [] : null,
        hasProviderModelsCache: available.size > 0,
        hasConnectedProvidersCache: true,
      },
    )
    const skipped = resolution !== undefined && "skipped" in resolution
    if (resolution && !skipped) {
      const parsed = toConfig(resolution.model)
      if (parsed) categoryModel = withParams(parsed, override?.variant ?? resolution.variant ?? categoryConfig?.variant)
    } else if (skipped && explicitModel) {
      const parsed = toConfig(explicitModel)
      if (parsed) categoryModel = withParams(parsed, override?.variant ?? categoryConfig?.variant)
    }
    const defaultProvider = categoryModel?.providerID ?? input.agent.model?.providerID ?? "opencode"
    const configuredChain = buildFallbackChainFromModels(fallbacks, defaultProvider)
    const canonicalChain = buildFallbackChainFromModels(canonical, defaultProvider)
    const canonicalEntry =
      categoryModel && canonicalChain
        ? findMostSpecificFallbackEntry(categoryModel.providerID, categoryModel.modelID, canonicalChain)
        : undefined
    fallbackChain = configuredChain ?? (skipped || explicitModel ? undefined : requirement?.fallbackChain)
    if (canonicalChain && canonicalEntry)
      fallbackChain = canonicalChain.slice(canonicalChain.indexOf(canonicalEntry) + 1)
    const matched = resolution && !skipped ? resolution : undefined
    const effectiveEntry =
      canonicalEntry ??
      (categoryModel && matched?.matchedFallback
        ? ((matched.fallbackEntry as FallbackEntry | undefined) ??
          (configuredChain
            ? findMostSpecificFallbackEntry(categoryModel.providerID, categoryModel.modelID, configuredChain)
            : undefined))
        : undefined)
    if (categoryModel && effectiveEntry) {
      categoryModel = {
        ...categoryModel,
        variant: override?.variant ?? effectiveEntry.variant ?? categoryModel.variant,
        reasoning: effectiveEntry.reasoning ?? categoryModel.reasoning,
        temperature: effectiveEntry.temperature ?? categoryModel.temperature,
        top_p: effectiveEntry.top_p ?? categoryModel.top_p,
        maxTokens: effectiveEntry.maxTokens ?? categoryModel.maxTokens,
        thinking: effectiveEntry.thinking ?? categoryModel.thinking,
      }
    }
  }
  if (!categoryModel && input.agent.model) {
    const full = `${input.agent.model.providerID}/${input.agent.model.id}`
    if (available.size === 0 || fuzzyMatchModel(full, new Set(available), [input.agent.model.providerID])) {
      categoryModel = { providerID: input.agent.model.providerID, modelID: input.agent.model.id }
    }
  }
  return { ...(categoryModel ? { categoryModel } : {}), ...(fallbackChain ? { fallbackChain } : {}) }
}
