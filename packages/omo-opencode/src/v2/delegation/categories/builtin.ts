import { CATEGORY_MODEL_REQUIREMENTS, transformModelForProvider } from "@oh-my-opencode/model-core"
import { GOOGLE_CATEGORIES } from "./google-categories"
import { KIMI_CATEGORIES } from "./kimi-categories"
import { OPENAI_CATEGORIES } from "./openai-categories"
import type { BuiltinCategoryDefinition, CategoriesConfig, CategoryConfig } from "./types"

// oh-my-openagent's built-in task categories, in V1's order. builtin.test.ts compares every table with V1's.
const BUILTIN_CATEGORIES: BuiltinCategoryDefinition[] = [...GOOGLE_CATEGORIES, ...OPENAI_CATEGORIES, ...KIMI_CATEGORIES]

const record = <Value>(select: (definition: BuiltinCategoryDefinition) => Value): Record<string, Value> =>
  Object.fromEntries(BUILTIN_CATEGORIES.map((definition) => [definition.name, select(definition)]))

export const DEFAULT_CATEGORIES: Record<string, CategoryConfig> = record((definition) => definition.config)
export const CATEGORY_PROMPT_APPENDS: Record<string, string> = record((definition) => definition.promptAppend)
export const CATEGORY_DESCRIPTIONS: Record<string, string> = record((definition) => definition.description)
export const CATEGORY_CALLER_GUIDANCE: Record<string, string | undefined> = record(
  (definition) => definition.callerGuidance,
)
export const CATEGORY_PROMPT_APPEND_RESOLVERS: Record<string, (model: string | undefined) => string> =
  Object.fromEntries(
    BUILTIN_CATEGORIES.flatMap((definition) =>
      definition.resolvePromptAppend ? [[definition.name, definition.resolvePromptAppend]] : [],
    ),
  )

const BUILTIN_CATEGORY_REQUIRES_MODEL: Record<string, readonly string[]> = Object.fromEntries(
  BUILTIN_CATEGORIES.flatMap((definition) =>
    definition.requiresModel === undefined
      ? []
      : [
          [
            definition.name,
            typeof definition.requiresModel === "string" ? [definition.requiresModel] : definition.requiresModel,
          ],
        ],
  ),
)

/** The model ids, any one of which opens a gated category. */
export function builtinCategoryGateModels(
  categoryName: string,
  requirementGateModel: string | undefined,
): readonly string[] {
  if (requirementGateModel !== undefined) return [requirementGateModel]
  return BUILTIN_CATEGORY_REQUIRES_MODEL[categoryName] ?? []
}

/**
 * The available models (`provider/id`) through which a provider the gated category's chain lists serves a gate model,
 * spelled exactly; undefined for an ungated category. Builtin resolution sees only this set, so `gpt-6.2-sol` never
 * selects `gpt-6.2-sol-fast` by substring.
 */
export function categoryGateServedModels(
  categoryName: string,
  availableModels: ReadonlySet<string>,
): Set<string> | undefined {
  const requirement = CATEGORY_MODEL_REQUIREMENTS[categoryName]
  const gateModels = builtinCategoryGateModels(categoryName, requirement?.requiresModel)
  if (gateModels.length === 0) return undefined
  const providers = requirement?.fallbackChain.flatMap((rung) => rung.providers) ?? []
  return new Set(
    gateModels.flatMap((gate) =>
      providers.flatMap((provider) =>
        [`${provider}/${gate}`, `${provider}/${transformModelForProvider(provider, gate)}`].filter((id) =>
          availableModels.has(id),
        ),
      ),
    ),
  )
}

/** The built-in and user categories, without the disabled ones; a user entry replaces a built-in one of its name. */
export function mergeCategories(userCategories?: CategoriesConfig): Record<string, CategoryConfig> {
  const merged = { ...DEFAULT_CATEGORIES, ...(userCategories ?? {}) }
  return Object.fromEntries(
    Object.entries(merged).filter(
      (entry): entry is [string, CategoryConfig] => entry[1] !== undefined && !entry[1].disable,
    ),
  )
}
