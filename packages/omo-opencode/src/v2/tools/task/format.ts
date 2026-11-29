import { formatDuration } from "../../managers/background/output"

// What `task` prints, in V1's formats; format.test.ts compares them with V1's builders.

export type TaskLink = {
  sessionId?: string
  taskId?: string
  backgroundTaskId?: string
  agent?: string
  category?: string
}

export function buildTaskMetadataBlock(link: TaskLink): string {
  const lines = ["<task_metadata>"]
  if (link.sessionId) lines.push(`session_id: ${link.sessionId}`)
  if (link.taskId) lines.push(`task_id: ${link.taskId}`)
  if (link.backgroundTaskId) lines.push(`background_task_id: ${link.backgroundTaskId}`)
  if (link.agent) lines.push(`subagent: ${link.agent}`)
  if (link.category) lines.push(`category: ${link.category}`)
  lines.push("</task_metadata>")
  return lines.join("\n")
}

export type DetailedErrorContext = {
  operation: string
  args?: {
    description?: string
    category?: string
    subagent_type?: string
    run_in_background?: boolean
    load_skills?: readonly string[]
    task_id?: string
  }
  sessionID?: string
  agent?: string
  category?: string
}

export function formatDetailedError(error: unknown, context: DetailedErrorContext): string {
  const message = error instanceof Error ? error.message : String(error)
  const lines = [`${context.operation} failed`, "", `**Error**: ${message}`]
  if (context.sessionID) lines.push(`**Session ID**: ${context.sessionID}`)
  if (context.agent)
    lines.push(`**Agent**: ${context.agent}${context.category ? ` (category: ${context.category})` : ""}`)
  if (context.args) {
    lines.push("", "**Arguments**:")
    lines.push(`- description: "${context.args.description}"`)
    lines.push(`- category: ${context.args.category ?? "(none)"}`)
    lines.push(`- subagent_type: ${context.args.subagent_type ?? "(none)"}`)
    lines.push(`- run_in_background: ${context.args.run_in_background}`)
    lines.push(`- load_skills: [${context.args.load_skills?.join(", ") ?? ""}]`)
    if (context.args.task_id) lines.push(`- task_id: ${context.args.task_id}`)
  }
  if (error instanceof Error && error.stack) {
    lines.push("", "**Stack Trace**:", "```", error.stack.split("\n").slice(0, 10).join("\n"), "```")
  }
  return lines.join("\n")
}

type ModelRef = { providerID: string; modelID: string } | undefined
const modelId = (model: ModelRef) => (model ? `${model.providerID}/${model.modelID}` : undefined)

export function buildSyncTaskCompletion(input: {
  sessionId: string
  agent: string
  category?: string
  model?: ModelRef
  parentModel?: ModelRef
  startTime: Date
  text: string
}): string {
  const actual = modelId(input.model)
  const parent = modelId(input.parentModel)
  const category = input.category ? ` (category: ${input.category})` : ""
  const routing =
    actual && parent && actual !== parent
      ? `\n⚠️  Model routing: parent used ${parent}, this subagent used ${actual} (via category: ${input.category ?? "unknown"})`
      : actual
        ? `\nModel: ${actual}${category}`
        : ""
  return `Task completed in ${formatDuration(input.startTime)}.

Agent: ${input.agent}${category}${routing}

---

${input.text || "(No text output)"}

${buildTaskMetadataBlock({ sessionId: input.sessionId, taskId: input.sessionId, agent: input.agent, category: input.category })}`
}

export function buildContinuationCompletion(input: {
  sessionId: string
  agent?: string
  category?: string
  startTime: Date
  text: string
}): string {
  return `Task continued and completed in ${formatDuration(input.startTime)}.

---

${input.text || "(No text output)"}

${buildTaskMetadataBlock({ sessionId: input.sessionId, taskId: input.sessionId, agent: input.agent, category: input.category })}`
}

type Entry = { type?: unknown; time?: { created?: unknown }; content?: unknown; error?: unknown }

const textOf = (entry: Entry, types: readonly string[]) =>
  (Array.isArray(entry.content) ? entry.content : [])
    .filter(
      (part): part is { type: string; text: string } => types.includes(part?.type) && typeof part?.text === "string",
    )
    .map((part) => part.text)

export type SyncResult = { ok: true; text: string } | { ok: false; error: string }

/**
 * The child's answer, as V1 reads it: the newest assistant message with text, or for the plan agent the newest
 * complete `<plan>` block. With an anchor, only messages after it count.
 */
export function fetchSyncResult(
  entries: readonly Entry[],
  sessionID: string,
  options: { anchor?: number; deliverableTag?: string } = {},
): SyncResult {
  const scoped = options.anchor === undefined ? entries : entries.slice(options.anchor)
  const assistants = scoped
    .filter((entry) => entry.type === "assistant")
    .sort((a, b) => Number(b.time?.created ?? 0) - Number(a.time?.created ?? 0))
  if (assistants.length === 0) {
    return {
      ok: false,
      error:
        options.anchor === undefined
          ? `No assistant response found.\n\nSession ID: ${sessionID}`
          : `Session completed but no new response was generated. The model may have failed silently.\n\nSession ID: ${sessionID}`,
    }
  }
  if (options.deliverableTag) {
    const pattern = new RegExp(`<${options.deliverableTag}>([\\s\\S]*?)</${options.deliverableTag}>`, "g")
    for (const entry of assistants) {
      const blocks = [...textOf(entry, ["text"]).join("\n").matchAll(pattern)]
        .map((match) => match[1]?.trim() ?? "")
        .filter(Boolean)
      if (blocks.length > 0) return { ok: true, text: blocks.at(-1) as string }
    }
  }
  for (const entry of assistants) {
    const text = textOf(entry, ["text", "reasoning"])
      .filter((part) => part.length > 0)
      .join("\n")
    if (text) return { ok: true, text }
  }
  return { ok: false, error: `No assistant text output found in completed response.\n\nSession ID: ${sessionID}` }
}

/** The error the latest assistant message ended on, if any. */
export function lastAssistantError(entries: readonly Entry[]): string | undefined {
  const last = [...entries].reverse().find((entry) => entry.type === "assistant")
  const error = last?.error as
    { message?: string; data?: { message?: string }; name?: string; _tag?: string } | undefined
  if (!error) return undefined
  const message = error.data?.message ?? error.message
  const name = error.name ?? error._tag
  return message ? (name ? `${name}: ${message}` : message) : name || "Session error"
}
