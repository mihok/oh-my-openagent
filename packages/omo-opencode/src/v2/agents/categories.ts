import type { PermissionRule, V2AgentFields } from "../compat/agent"
import { CATEGORY_CALLER_GUIDANCE, CATEGORY_DESCRIPTIONS, mergeCategories } from "../delegation/categories/builtin"
import { resolveCategoryExecution, type ModelCatalog } from "../delegation/categories/resolve"
import type { CategoriesConfig } from "../delegation/categories/types"
import { WORKER_GUIDE } from "../prompts/delegation-guide"
import { SISYPHUS_JUNIOR_PROMPT } from "../prompts/sisyphus-junior"

export type CategoryAgents = {
  agents: Map<string, V2AgentFields>
  /** Categories left out, with the reason: the resolver's error, or the agent that already has the name. */
  skipped: Map<string, string>
}

const deny = (action: string): PermissionRule => ({ action, resource: "*", effect: "deny" })

/**
 * Each enabled task category as an OpenCode 2 subagent (D-032), so `subagent(agent="quick")` delegates to it: the
 * Sisyphus-Junior agent's prompt with the category's prompt append, on the model, variant, and sampling the category
 * resolves to, with Sisyphus-Junior's permissions and the rules V1 put on every delegated session (no `question`, no
 * further delegation, and the category's denied tools). Its description is the one V1's `task` listed, with the
 * category's guidance for callers. A category the catalog cannot serve, or whose name another agent has, is left out.
 */
export function buildCategoryAgents(input: {
  categories?: CategoriesConfig
  sisyphusJuniorModel?: string
  junior: V2AgentFields | undefined
  catalog: ModelCatalog
  takenIds: ReadonlySet<string>
}): CategoryAgents {
  const agents = new Map<string, V2AgentFields>()
  const skipped = new Map<string, string>()
  if (input.junior === undefined || input.junior.disabled === true) {
    for (const name of Object.keys(mergeCategories(input.categories)))
      skipped.set(name, "the sisyphus-junior agent is disabled")
    return { agents, skipped }
  }
  for (const name of Object.keys(mergeCategories(input.categories))) {
    if (input.takenIds.has(name)) {
      skipped.set(name, `an agent named "${name}" already exists`)
      continue
    }
    const resolution = resolveCategoryExecution({
      category: name,
      ...(input.categories ? { categories: input.categories } : {}),
      ...(input.sisyphusJuniorModel ? { sisyphusJuniorModel: input.sisyphusJuniorModel } : {}),
      catalog: input.catalog,
    })
    if (resolution.error) {
      skipped.set(name, resolution.error)
      continue
    }
    const model = resolution.categoryModel
    const description = input.categories?.[name]?.description || CATEGORY_DESCRIPTIONS[name] || "General tasks"
    const guidance = CATEGORY_CALLER_GUIDANCE[name]
    const deniedTools = Object.entries(model?.tools ?? {})
      .filter(([, allowed]) => allowed === false)
      .map(([tool]) => tool)
    agents.set(name, {
      name,
      description: guidance ? `${description}\n${guidance}` : description,
      mode: "subagent",
      hidden: false,
      ...(input.junior.color ? { color: input.junior.color } : {}),
      ...(input.junior.steps ? { steps: input.junior.steps } : {}),
      system: [SISYPHUS_JUNIOR_PROMPT, resolution.categoryPromptAppend, WORKER_GUIDE].filter(Boolean).join("\n\n"),
      ...(model
        ? {
            model: {
              providerID: model.providerID,
              id: model.modelID,
              ...(model.variant ? { variant: model.variant } : {}),
            },
          }
        : {}),
      permissions: [
        ...input.junior.permissions,
        ...["question", "task", "subagent", "subagent_sync", ...deniedTools].map(deny),
      ],
      sampling: {
        ...input.junior.sampling,
        ...(model?.temperature !== undefined ? { temperature: model.temperature } : {}),
        ...(model?.top_p !== undefined ? { topP: model.top_p } : {}),
        ...(model?.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
        ...(model?.thinking !== undefined ? { thinking: model.thinking } : {}),
        ...(model?.reasoningEffort !== undefined ? { reasoningEffort: model.reasoningEffort } : {}),
      },
    })
  }
  return { agents, skipped }
}
