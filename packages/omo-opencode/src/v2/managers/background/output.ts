import type { BackgroundTask } from "./manager"

// What background_output and call_omo_agent print, in V1's formats, over OpenCode 2's session entries.

export type OutputPart = {
  type: "text" | "reasoning" | "tool"
  text?: string
  tool?: string
  input?: unknown
  output?: string
}
export type OutputMessage = {
  id: string
  role: "user" | "assistant"
  agent?: string
  created?: number
  error?: string
  parts: OutputPart[]
}

type RawEntry = Record<string, unknown>

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

export function formatDuration(start: Date, end?: Date): string {
  const totalSeconds = Math.floor(((end ?? new Date()).getTime() - start.getTime()) / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const hours = Math.floor(minutes / 60)
  if (hours > 0) return `${hours}h ${minutes % 60}m ${totalSeconds % 60}s`
  if (minutes > 0) return `${minutes}m ${totalSeconds % 60}s`
  return `${totalSeconds}s`
}

function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}...`
}

function describeError(error: unknown): string | undefined {
  const value = record(error)
  if (value === undefined) return typeof error === "string" && error ? error : undefined
  const message = text(record(value.data)?.message) ?? text(value.message)
  const name = text(value.name) ?? text(value._tag)
  if (message) return name ? `${name}: ${message}` : message
  return name
}

/** OpenCode 2's session entries as the user and assistant messages V1's output formats read. */
export function toOutputMessages(entries: readonly RawEntry[]): OutputMessage[] {
  return entries.flatMap((entry): OutputMessage[] => {
    const id = text(entry.id)
    const created =
      typeof record(entry.time)?.created === "number" ? (record(entry.time)?.created as number) : undefined
    if (id === undefined) return []
    if (entry.type === "user" || entry.type === "synthetic") {
      return [
        { id, role: "user", ...(created ? { created } : {}), parts: [{ type: "text", text: text(entry.text) ?? "" }] },
      ]
    }
    if (entry.type !== "assistant") return []
    const parts = (Array.isArray(entry.content) ? entry.content : []).flatMap((item): OutputPart[] => {
      const part = record(item)
      if (part?.type === "text") return [{ type: "text", text: text(part.text) ?? "" }]
      if (part?.type === "reasoning") return [{ type: "reasoning", text: text(part.text) ?? "" }]
      if (part?.type !== "tool") return []
      const state = record(part.state)
      const content = Array.isArray(state?.content) ? state.content : []
      const output = content.map((block) => text(record(block)?.text) ?? "").join("")
      return [{ type: "tool", tool: text(part.name), input: state?.input, ...(output ? { output } : {}) }]
    })
    const error = describeError(entry.error)
    return [
      {
        id,
        role: "assistant",
        ...(text(entry.agent) ? { agent: text(entry.agent) } : {}),
        ...(created ? { created } : {}),
        ...(error ? { error } : {}),
        parts,
      },
    ]
  })
}

// V1's per-session read cursor: each read returns only the messages after the last one the previous read returned.
const cursors = new Map<string, { lastKey: string; lastCount: number }>()

export function consumeNewMessages(sessionID: string, messages: readonly OutputMessage[]): OutputMessage[] {
  const keys = messages.map((message) => `id:${message.id}`)
  const cursor = cursors.get(sessionID)
  let start = 0
  if (cursor && cursor.lastCount <= messages.length) {
    const last = keys.lastIndexOf(cursor.lastKey)
    start = last >= 0 ? last + 1 : 0
  }
  if (messages.length === 0) cursors.delete(sessionID)
  else cursors.set(sessionID, { lastKey: keys[keys.length - 1] as string, lastCount: messages.length })
  return messages.slice(start)
}

const resultHeader = (task: BackgroundTask) => `Task Result

Task ID: ${task.id}
Description: ${task.description}
Duration: ${formatDuration(task.startedAt ?? new Date(), task.completedAt)}
Session ID: ${task.sessionId}

---

`

/** The text of a finished task's new assistant output, as V1's background_output prints it. */
export function formatTaskResult(task: BackgroundTask, entries: readonly RawEntry[]): string {
  if (!task.sessionId) return "Error: Task has no sessionID"
  const messages = toOutputMessages(entries)
  if (messages.length === 0) return `${resultHeader(task)}(No messages found)`
  const relevant = messages.filter((message) => message.role === "assistant")
  if (relevant.length === 0) return `${resultHeader(task)}(No assistant or tool response found)`
  const sessionError = relevant.find((message) => message.error)?.error
  if (sessionError) return `${resultHeader(task)}Session error: ${sessionError}`
  const fresh = consumeNewMessages(task.sessionId, relevant)
  if (fresh.length === 0) {
    return `${resultHeader(task)}(No new output since last check)

To retrieve the complete output, re-call this tool with:
- background_output(task_id="${task.id}", full_session=true): re-fetches all messages, bypassing the incremental cursor
- Or use session_read(session_id="${task.sessionId}") to read the full child session transcript`
  }
  const content = fresh
    .flatMap((message) => message.parts)
    .filter((part) => (part.type === "text" || part.type === "reasoning") && part.text)
    .map((part) => part.text as string)
    .join("\n\n")
  return `${resultHeader(task)}${content || "(No text output)"}`
}

const STATUS_NOTES: Partial<Record<BackgroundTask["status"], string>> = {
  pending: "> **Queued**: Task is waiting for a concurrency slot to become available.",
  running: "> **Note**: No need to wait explicitly - the system will notify you when this task completes.",
  error: "> **Failed**: The task encountered an error. Check the last message for details.",
  interrupt: "> **Interrupted**: The task was interrupted by a prompt error. The session may contain partial results.",
}

export function formatTaskStatus(task: BackgroundTask): string {
  const duration =
    task.status === "pending"
      ? formatDuration(task.queuedAt)
      : task.startedAt
        ? formatDuration(task.startedAt, task.completedAt)
        : "N/A"
  const note = STATUS_NOTES[task.status]
  return `# Task Status

| Field | Value |
|-------|-------|
| Task ID | \`${task.id}\` |
| Description | ${task.description} |
| Agent | ${task.agent} |
| Status | **${task.status}** |
| ${task.status === "pending" ? "Queued for" : "Duration"} | ${duration} |
| Session ID | \`${task.sessionId}\` |
${note ? `\n\n${note}` : ""}
## Original Prompt

\`\`\`
${truncateText(task.prompt, 500)}
\`\`\``
}

export type FullSessionOptions = {
  includeThinking: boolean
  includeToolResults: boolean
  messageLimit?: number
  sinceMessageId?: string
  thinkingMaxChars?: number
  fromEnd?: boolean
}

const MAX_MESSAGE_LIMIT = 200
const THINKING_MAX_CHARS = 2000

export function formatFullSession(
  task: BackgroundTask,
  entries: readonly RawEntry[],
  options: FullSessionOptions,
): string {
  if (!task.sessionId) return formatTaskStatus(task)
  let messages = toOutputMessages(entries)
  if (options.sinceMessageId) {
    const index = messages.findIndex((message) => message.id === options.sinceMessageId)
    if (index === -1) return `Error: since_message_id not found: ${options.sinceMessageId}`
    messages = messages.slice(index + 1)
  }
  const maxChars = options.thinkingMaxChars ?? THINKING_MAX_CHARS
  const normalized = messages.flatMap((message) => {
    const parts = message.parts.filter((part) =>
      part.type === "reasoning" ? options.includeThinking : part.type === "tool" ? options.includeToolResults : true,
    )
    return parts.length === 0 ? [] : [{ ...message, parts }]
  })
  const limit = typeof options.messageLimit === "number" ? Math.min(options.messageLimit, MAX_MESSAGE_LIMIT) : undefined
  const visible =
    limit === undefined ? normalized : options.fromEnd ? normalized.slice(-limit) : normalized.slice(0, limit)
  const lines = [
    "# Full Session Output",
    "",
    `Task ID: ${task.id}`,
    `Description: ${task.description}`,
    `Status: ${task.status}`,
    `Session ID: ${task.sessionId}`,
    `Total messages: ${normalized.length}`,
    `Returned: ${visible.length}`,
    `Has more: ${limit !== undefined && normalized.length > limit ? "true" : "false"}`,
    "",
    "## Messages",
  ]
  if (visible.length === 0) return [...lines, "", "(No messages found)"].join("\n")
  for (const message of visible) {
    const time = message.created ? new Date(message.created).toISOString() : "Unknown time"
    lines.push("", `[${message.role}${message.agent ? ` (${message.agent})` : ""}] ${time} id=${message.id}`)
    for (const part of message.parts) {
      if (part.type === "text" && part.text) lines.push(part.text.trim())
      else if (part.type === "reasoning" && part.text) lines.push(`[thinking] ${truncateText(part.text, maxChars)}`)
      else if (part.type === "tool" && part.tool) {
        const input = part.input === undefined ? "" : truncateText(JSON.stringify(part.input), maxChars)
        lines.push(`[tool: ${part.tool}] ${input}`.trimEnd())
        if (part.output) lines.push(`[tool result] ${part.output}`)
      }
    }
  }
  return lines.join("\n")
}
