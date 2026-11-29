// The system text `task` gives a delegated session, as V1 builds it: an agent preamble, the loaded skills, and the
// category's prompt append, joined by blank lines, within the category's `max_prompt_tokens` (24,000 for a free or
// local model). Over budget, it shortens the skills first, then the append, then the preamble, then cuts the whole.

const CHARACTERS_PER_TOKEN = 4
const FREE_OR_LOCAL_PROMPT_TOKEN_LIMIT = 24_000

export type SystemContentInput = {
  agentsContext?: string
  skillContents?: readonly string[]
  categoryPromptAppend?: string
  maxPromptTokens?: number
  model?: { providerID: string; modelID: string }
}

function estimateTokenCount(text: string): number {
  return text ? Math.ceil(text.length / CHARACTERS_PER_TOKEN) : 0
}

function truncateToTokenBudget(content: string, maxTokens: number): string {
  if (!content || maxTokens <= 0) return ""
  const maxCharacters = maxTokens * CHARACTERS_PER_TOKEN
  if (content.length <= maxCharacters) return content
  const sliced = content.slice(0, maxCharacters)
  const lastNewline = sliced.lastIndexOf("\n")
  return lastNewline > 0 ? `${sliced.slice(0, lastNewline)}\n[TRUNCATED]` : `${sliced}\n[TRUNCATED]`
}

const join = (parts: readonly string[]) => {
  const kept = parts.filter((part) => part.trim().length > 0)
  return kept.length === 0 ? undefined : kept.join("\n\n")
}

const shrink = (content: string, overflow: number) =>
  overflow <= 0 || !content
    ? content
    : truncateToTokenBudget(content, Math.max(0, estimateTokenCount(content) - overflow))

export function buildSystemContentWithTokenLimit(
  input: SystemContentInput,
  maxTokens: number | undefined,
): string | undefined {
  let skills = [...(input.skillContents ?? [])]
  let append = input.categoryPromptAppend ?? ""
  let context = input.agentsContext ?? ""
  const current = () => join([context, ...skills, append])
  if (maxTokens === undefined) return current()
  let content = current()
  if (!content) return undefined
  let overflow = estimateTokenCount(content) - maxTokens
  if (overflow > 0) {
    for (let index = 0; index < skills.length && overflow > 0; index += 1) {
      skills[index] = shrink(skills[index] ?? "", overflow)
      content = current()
      if (!content) return undefined
      overflow = estimateTokenCount(content) - maxTokens
    }
    skills = skills.filter((skill) => skill.trim().length > 0)
    content = current()
    if (!content) return undefined
    overflow = estimateTokenCount(content) - maxTokens
  }
  if (overflow > 0 && append) {
    append = shrink(append, overflow)
    content = current()
    if (!content) return undefined
    overflow = estimateTokenCount(content) - maxTokens
  }
  if (overflow > 0 && context) {
    context = shrink(context, overflow)
    content = current()
    if (!content) return undefined
  }
  return truncateToTokenBudget(content, maxTokens)
}

function usesFreeOrLocalModel(model: SystemContentInput["model"]): boolean {
  if (!model) return false
  const provider = model.providerID.toLowerCase()
  return (
    provider.includes("local") ||
    provider === "ollama" ||
    provider === "lmstudio" ||
    model.modelID.toLowerCase().includes("free")
  )
}

export function buildSystemContent(input: SystemContentInput): string | undefined {
  const limit =
    input.maxPromptTokens ?? (usesFreeOrLocalModel(input.model) ? FREE_OR_LOCAL_PROMPT_TOKEN_LIMIT : undefined)
  return buildSystemContentWithTokenLimit(input, limit)
}
