import { resolveModelForDelegateTask } from "@oh-my-opencode/delegate-core"
import {
  buildFallbackChainFromModels,
  CATEGORY_MODEL_REQUIREMENTS,
  findMostSpecificFallbackEntry,
  flattenToFallbackModelStrings,
  fuzzyMatchModel,
  normalizeFallbackModels,
  normalizeModel,
  normalizeReasoning,
  parseModelString,
  resolveModel,
  type DelegatedModelConfig,
  type FallbackEntry,
} from "@oh-my-opencode/model-core"
import { canonicalCategoryName, createModelDistributor } from "@oh-my-opencode/omo-config-core"
import {
  builtinCategoryGateModels,
  CATEGORY_PROMPT_APPEND_RESOLVERS,
  CATEGORY_PROMPT_APPENDS,
  categoryGateServedModels,
  DEFAULT_CATEGORIES,
  mergeCategories,
} from "./builtin"
import type { CategoriesConfig, CategoryConfig, CategoryModelEntry } from "./types"

/** The agent every category runs on, by V1's display name. */
const CATEGORY_AGENT = "Sisyphus-Junior"

/** The model catalog a category resolves against. */
export type ModelCatalog = {
  /** Every available model, as `provider/id`. */
  available: ReadonlySet<string>
  /** A model's reasoning variants, or undefined when the catalog does not know the model. */
  variants: (model: string) => readonly string[] | undefined
  /** OpenCode's default model, as `provider/id`. */
  systemDefaultModel?: string
}

export type CategoryRequest = {
  category: string
  categories?: CategoriesConfig
  /** The user's sisyphus-junior model, which every category runs on when set. */
  sisyphusJuniorModel?: string
  catalog: ModelCatalog
}

export type ModelFallbackInfo = {
  model: string
  type: "user-defined" | "inherited" | "category-default" | "system-default"
  source: "override" | "category-default" | "system-default"
}

export type CategoryResolution = {
  agentToUse: string
  categoryModel?: DelegatedModelConfig
  categoryPromptAppend?: string
  maxPromptTokens?: number
  modelInfo?: ModelFallbackInfo
  actualModel?: string
  isUnstableAgent: boolean
  fallbackChain?: FallbackEntry[]
  error?: string
}

const failure = (error: string): CategoryResolution => ({ agentToUse: "", isUnstableAgent: false, error })

const distributeModels = createModelDistributor()

const configuredModel = (entry: CategoryModelEntry | undefined) => (typeof entry === "string" ? entry : entry?.model)

// The category name every lookup uses: a user category of the requested name, else the canonical name for a retired
// one (`deep` is `deep-low`), so an alias behaves exactly like the category it names (D-031).
function categoryKey(requested: string, enabled: Record<string, CategoryConfig>): string {
  return enabled[requested] !== undefined ? requested : canonicalCategoryName(requested)
}

function availableEntry(entry: CategoryModelEntry, available: ReadonlySet<string>): CategoryModelEntry | null {
  const parsed = parseModelString(configuredModel(entry) ?? "")
  if (!parsed) return null
  const matched = fuzzyMatchModel(`${parsed.providerID}/${parsed.modelID}`, new Set(available), [parsed.providerID])
  if (!matched) return null
  if (typeof entry === "string") return parsed.variant ? `${matched}(${parsed.variant})` : matched
  return { ...entry, model: matched, variant: entry.variant ?? parsed.variant }
}

// A chain is usable when one of its models is available, or one of its providers serves anything.
function anyChainModelAvailable(chain: readonly FallbackEntry[], available: ReadonlySet<string>): boolean {
  const set = new Set(available)
  if (
    chain.some((entry) => entry.providers.some((provider) => fuzzyMatchModel(entry.model, set, [provider]) !== null))
  ) {
    return true
  }
  const connected = new Set([...available].map((model) => model.split("/")[0]))
  return chain.some((entry) => entry.providers.some((provider) => connected.has(provider)))
}

type ResolvedConfig = { config: CategoryConfig; promptAppend: string; model?: string; isUserConfiguredModel: boolean }

function resolveCategoryConfig(
  name: string,
  request: CategoryRequest,
  categories?: CategoriesConfig,
): ResolvedConfig | null {
  const { catalog, sisyphusJuniorModel } = request
  const defaultConfig = DEFAULT_CATEGORIES[name]
  const configured = categories?.[name]
  if (configured?.disable) return null
  let userConfig = configured
  if (configured?.models && catalog.available.size > 0) {
    const models = configured.models
      .map((entry) => availableEntry(entry, catalog.available))
      .filter((entry): entry is CategoryModelEntry => entry !== null)
    if (models.length === 0) return null
    userConfig = { ...configured, models }
  }
  const requirement = CATEGORY_MODEL_REQUIREMENTS[name]
  const hasUserModelChoice =
    sisyphusJuniorModel !== undefined ||
    configured?.model !== undefined ||
    configured?.models !== undefined ||
    configured?.fallback_models !== undefined
  if (categoryGateServedModels(name, catalog.available)?.size === 0 && !hasUserModelChoice) return null
  if (
    requirement?.requiresAnyModel &&
    configured === undefined &&
    sisyphusJuniorModel === undefined &&
    !anyChainModelAvailable(requirement.fallbackChain, catalog.available)
  ) {
    return null
  }
  if (!defaultConfig && !userConfig) return null
  const model = resolveModel({
    userModel: userConfig?.model,
    inheritedModel: defaultConfig?.model,
    systemDefault: catalog.systemDefaultModel,
  })
  const isUserConfiguredModel = normalizeModel(userConfig?.model) !== undefined || userConfig?.models !== undefined
  const config: CategoryConfig = {
    ...defaultConfig,
    ...userConfig,
    ...(model === undefined ? {} : { model }),
    variant: userConfig?.variant ?? (isUserConfiguredModel ? undefined : defaultConfig?.variant),
  }
  const base = CATEGORY_PROMPT_APPENDS[name] ?? ""
  const promptAppend = userConfig?.prompt_append
    ? base
      ? `${base}\n\n${userConfig.prompt_append}`
      : userConfig.prompt_append
    : base
  return { config, promptAppend, model, isUserConfiguredModel }
}

function withCategoryParams(base: DelegatedModelConfig, config: CategoryConfig): DelegatedModelConfig {
  return {
    ...base,
    ...(config.reasoning !== undefined
      ? { reasoning: config.reasoning }
      : config.reasoningEffort !== undefined
        ? { reasoningEffort: config.reasoningEffort }
        : {}),
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
    ...(config.top_p !== undefined ? { top_p: config.top_p } : {}),
    ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
    ...(config.thinking !== undefined ? { thinking: config.thinking } : {}),
    ...(config.tools !== undefined ? { tools: config.tools } : {}),
  }
}

// A reasoning level as the model takes it: a variant the model offers, else a reasoning effort.
function lowerReasoning(
  reasoning: string,
  variants: readonly string[] | undefined,
): { variant?: string; reasoningEffort?: string } {
  const normalized = normalizeReasoning(reasoning)
  if (normalized.passthrough) return { variant: normalized.passthrough }
  if (!normalized.level) return {}
  if (variants?.includes(normalized.level)) return { variant: normalized.level }
  if (normalized.level === "auto") return {}
  return { reasoningEffort: normalized.level === "off" ? "none" : normalized.level }
}

function promptAppendFor(
  name: string,
  model: string | undefined,
  staticAppend: string,
  userAppend: string | undefined,
) {
  const resolver = CATEGORY_PROMPT_APPEND_RESOLVERS[name]
  if (!resolver) return staticAppend || undefined
  const base = resolver(model)
  if (!userAppend) return base || undefined
  return base ? `${base}\n\n${userAppend}` : userAppend
}

/**
 * The agent, model, prompt append, and fallback chain `task` uses for a category, as V1 resolves them, with two
 * maintainer changes (D-031): a retired category name behaves exactly like its replacement, and a user's settings win
 * over a fallback entry's and keep the reasoning effort a reasoning level lowers to.
 */
export function resolveCategoryExecution(request: CategoryRequest): CategoryResolution {
  const { catalog, sisyphusJuniorModel } = request
  let categories = request.categories
  const enabled = mergeCategories(categories)
  const name = categoryKey(request.category, enabled)
  const names = Object.keys(enabled).join(", ")
  if (enabled[name] === undefined) return failure(`Unknown category: "${name}". Available: ${names}`)

  const configured = categories?.[name]
  if (configured?.models_distribution === "round_robin" && configured.models?.length) {
    categories = {
      ...categories,
      [name]: { ...configured, models: [...distributeModels(`category:${name}`, configured.models, "round_robin")] },
    }
  }
  const resolved = resolveCategoryConfig(name, request, categories)
  const requirement = CATEGORY_MODEL_REQUIREMENTS[name]
  if (!resolved) {
    const required = builtinCategoryGateModels(name, requirement?.requiresModel)
    const requiredModel = required.length > 0 ? required.join('" or "') : undefined
    const configuredModels = categories?.[name]?.models
    if (configuredModels && catalog.available.size > 0) {
      return failure(
        `Configured model chain is unavailable for category "${name}": ${configuredModels.map(configuredModel).join(" -> ")}`,
      )
    }
    if (requiredModel) {
      return failure(`Category "${name}" requires model "${requiredModel}" which is not available.

To use this category:
1. Connect a provider with this model: ${requiredModel}
2. Or configure an alternative model in your .omo/omo.jsonc for this category

Available categories: ${names}`)
    }
    if (requirement?.requiresAnyModel && categories?.[name] === undefined) {
      const chainModels = [...new Set(requirement.fallbackChain.map((entry) => entry.model))].join(", ")
      return failure(`Category "${name}" has no available model: none of its fallback-chain models (${chainModels}) is available.

To use this category:
1. Connect a provider that serves one of: ${chainModels}
2. Or configure a model for this category in your .omo/omo.jsonc

Available categories: ${names}`)
    }
    return failure(`Unknown category: "${name}". Available: ${names}`)
  }

  const user = categories?.[name]
  const canonical = resolved.config.models !== undefined
  const primary = configuredModel(resolved.config.models?.[0])
  const categoryResolvedModel = canonical ? primary : resolved.model
  const configuredFallbacks = normalizeFallbackModels(
    canonical ? resolved.config.models?.slice(1) : resolved.config.fallback_models,
  )
  const explicitModel = canonical ? primary : user?.model
  let actualModel: string | undefined
  let modelInfo: ModelFallbackInfo | undefined
  let categoryModel: DelegatedModelConfig | undefined
  let skipped = false
  let fallbackEntry: FallbackEntry | undefined
  let matchedFallback = false
  const toModel = (model: string, variant: string | undefined) => {
    const parsed = parseModelString(model)
    return parsed ? withCategoryParams({ ...parsed, variant: variant ?? parsed.variant }, resolved.config) : undefined
  }

  if (!requirement) {
    actualModel = explicitModel ?? sisyphusJuniorModel ?? categoryResolvedModel
    if (actualModel) {
      modelInfo =
        explicitModel || sisyphusJuniorModel
          ? { model: actualModel, type: "user-defined", source: "override" }
          : { model: actualModel, type: "system-default", source: "system-default" }
      categoryModel = toModel(actualModel, user?.variant ?? resolved.config.variant)
    }
  } else {
    const builtinOnly =
      explicitModel === undefined && sisyphusJuniorModel === undefined && (configuredFallbacks?.length ?? 0) === 0
        ? categoryGateServedModels(name, catalog.available)
        : undefined
    const available = builtinOnly ?? catalog.available
    const resolution = resolveModelForDelegateTask(
      {
        userModel: explicitModel ?? sisyphusJuniorModel,
        userFallbackModels: flattenToFallbackModelStrings(configuredFallbacks),
        categoryDefaultModel: categoryResolvedModel,
        isUserConfiguredCategoryModel: canonical ? primary !== undefined : resolved.isUserConfiguredModel,
        fallbackChain: requirement.fallbackChain,
        availableModels: available,
        systemDefaultModel: catalog.systemDefaultModel,
      },
      {
        connectedProviders:
          available.size === 0
            ? [...new Set([...catalog.available].map((model) => model.split("/")[0] ?? model))]
            : null,
        hasProviderModelsCache: catalog.available.size > 0,
        hasConnectedProvidersCache: true,
      },
    )
    if (resolution && "skipped" in resolution) {
      skipped = true
      const override = explicitModel ?? sisyphusJuniorModel
      if (override) {
        actualModel = override
        categoryModel = toModel(override, user?.variant ?? resolved.config.variant)
        modelInfo = { model: override, type: "user-defined", source: "override" }
      }
    } else if (resolution) {
      fallbackEntry = resolution.fallbackEntry as FallbackEntry | undefined
      matchedFallback = resolution.matchedFallback === true
      actualModel = resolution.model
      if (!parseModelString(actualModel)) {
        return failure(
          `Invalid model format "${actualModel}". Expected "provider/model" format (e.g., "anthropic/claude-sonnet-4-6").`,
        )
      }
      const type =
        explicitModel || sisyphusJuniorModel
          ? ("user-defined" as const)
          : catalog.systemDefaultModel && actualModel === catalog.systemDefaultModel
            ? ("system-default" as const)
            : ("category-default" as const)
      modelInfo = {
        model: actualModel,
        type,
        source:
          type === "user-defined" ? "override" : type === "system-default" ? "system-default" : "category-default",
      }
      categoryModel = toModel(actualModel, user?.variant ?? resolution.variant ?? resolved.config.variant)
    }
  }

  if (!categoryModel && actualModel) categoryModel = parseModelString(actualModel) ?? undefined
  const categoryPromptAppend = promptAppendFor(name, actualModel, resolved.promptAppend, user?.prompt_append)
  if (!categoryModel && !actualModel && !skipped) {
    return failure(`Model not configured for category "${request.category}".

Configure in one of:
1. OpenCode: Set "model" in opencode.json
2. Oh-My-OpenCode: Set category model in .omo/omo.jsonc
3. Provider: Connect a provider with available models

Current category: ${request.category}
Available categories: ${Object.keys(enabled).join(", ")}`)
  }

  const lowered = actualModel?.toLowerCase()
  const isUnstableAgent =
    resolved.config.is_unstable_agent ?? (lowered ? lowered.includes("gemini") || lowered.includes("minimax") : false)
  const defaultProvider = categoryModel?.providerID ?? parseModelString(actualModel ?? "")?.providerID ?? "opencode"
  const configuredChain = buildFallbackChainFromModels(configuredFallbacks, defaultProvider)
  const canonicalChain = canonical ? buildFallbackChainFromModels(resolved.config.models, defaultProvider) : undefined
  const effectiveEntry = categoryModel
    ? canonical
      ? canonicalChain
        ? findMostSpecificFallbackEntry(categoryModel.providerID, categoryModel.modelID, canonicalChain)
        : undefined
      : matchedFallback
        ? (fallbackEntry ??
          (configuredChain
            ? findMostSpecificFallbackEntry(categoryModel.providerID, categoryModel.modelID, configuredChain)
            : undefined))
        : undefined
    : undefined

  if (categoryModel && effectiveEntry) {
    categoryModel = {
      ...categoryModel,
      variant: user?.variant ?? effectiveEntry.variant ?? categoryModel.variant,
      reasoning: effectiveEntry.reasoning ?? categoryModel.reasoning,
      reasoningEffort:
        effectiveEntry.reasoning === undefined && categoryModel.reasoning === undefined
          ? (effectiveEntry.reasoningEffort ?? categoryModel.reasoningEffort)
          : categoryModel.reasoningEffort,
      temperature: effectiveEntry.temperature ?? categoryModel.temperature,
      top_p: effectiveEntry.top_p ?? categoryModel.top_p,
      maxTokens: effectiveEntry.maxTokens ?? categoryModel.maxTokens,
      thinking: effectiveEntry.thinking ?? categoryModel.thinking,
    }
  }
  // A user's own `variant` is final. Otherwise a reasoning level sets the variant, or the reasoning effort when the
  // model offers no such variant, and keeps whichever it does not set; V1 dropped the effort and could drop the
  // user's variant (D-031).
  if (categoryModel && user?.variant === undefined) {
    if (categoryModel.reasoning !== undefined) {
      const reasoning = lowerReasoning(
        categoryModel.reasoning,
        catalog.variants(`${categoryModel.providerID}/${categoryModel.modelID}`),
      )
      categoryModel = {
        ...categoryModel,
        ...(reasoning.variant !== undefined ? { variant: reasoning.variant } : {}),
        ...(reasoning.reasoningEffort !== undefined ? { reasoningEffort: reasoning.reasoningEffort } : {}),
      }
    } else if (
      effectiveEntry &&
      (canonical || resolved.isUserConfiguredModel) &&
      effectiveEntry.variant !== undefined
    ) {
      categoryModel = { ...categoryModel, variant: effectiveEntry.variant }
    }
  }

  // A user chain, else the built-in one unless the user picked the model or resolution was skipped.
  const fallbackChain =
    configuredChain ?? (skipped || explicitModel || sisyphusJuniorModel ? undefined : requirement?.fallbackChain)
  return {
    agentToUse: CATEGORY_AGENT,
    ...(categoryModel ? { categoryModel } : {}),
    ...(categoryPromptAppend ? { categoryPromptAppend } : {}),
    ...(resolved.config.max_prompt_tokens !== undefined ? { maxPromptTokens: resolved.config.max_prompt_tokens } : {}),
    ...(modelInfo ? { modelInfo } : {}),
    ...(actualModel ? { actualModel } : {}),
    isUnstableAgent,
    ...(fallbackChain ? { fallbackChain } : {}),
  }
}
