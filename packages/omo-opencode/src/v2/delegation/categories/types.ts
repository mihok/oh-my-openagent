import type { FallbackEntry } from "@oh-my-opencode/model-core"

/** A category entry as oh-my-openagent's config loader returns it (V1's `categories` schema). */
export type CategoryModelEntry =
  string | ({ model: string; variant?: string } & Partial<Omit<FallbackEntry, "providers" | "model">>)

export type CategoryConfig = {
  description?: string
  model?: string
  models?: CategoryModelEntry[]
  models_distribution?: "sequential" | "round_robin"
  fallback_models?: string | Array<string | { model: string; variant?: string }>
  reasoning?: string
  variant?: string
  temperature?: number
  top_p?: number
  max_tokens?: number
  maxTokens?: number
  provider_options?: Record<string, unknown>
  thinking?: { type: "enabled" | "disabled"; budgetTokens?: number }
  reasoningEffort?: string
  textVerbosity?: string
  tools?: Record<string, boolean>
  prompt_append?: string
  max_prompt_tokens?: number
  is_unstable_agent?: boolean
  disable?: boolean
  warn_unavailable?: boolean
}

export type CategoriesConfig = Record<string, CategoryConfig | undefined>

export type BuiltinCategoryDefinition = {
  name: string
  config: CategoryConfig
  description: string
  callerGuidance?: string
  promptAppend: string
  resolvePromptAppend?: (model: string | undefined) => string
  /** One model id, or several ids any one of which opens the category. */
  requiresModel?: string | readonly string[]
}
