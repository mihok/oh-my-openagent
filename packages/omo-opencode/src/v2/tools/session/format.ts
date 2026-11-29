import type { SessionInfo, SessionMessage, TodoItem } from "./store"

// Output formats of V1's session tools. format.test.ts checks each against V1's formatter.

export type SearchResult = {
  session_id: string
  message_id: string
  role: string
  excerpt: string
  match_count: number
  timestamp?: number
}

export type SkippedSession = { readonly id: string; readonly reason: string }

const SKIPPED_SESSIONS_SHOWN = 5

export function describeSessionError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (!error || typeof error !== "object") return String(error)
  const record = error as Record<string, unknown>
  const field = (source: Record<string, unknown> | undefined, key: string) => {
    const value = source?.[key]
    return typeof value === "string" && value.length > 0 ? value : undefined
  }
  const data = record.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : undefined
  const message = field(record, "message") ?? field(data, "message")
  const name = field(record, "name")
  const code = field(record, "code")
  if (message) {
    if (name) return `${name}: ${message}`
    return code ? `${message} (${code})` : message
  }
  if (name) return name
  try {
    return JSON.stringify(error)
  } catch {
    return Object.prototype.toString.call(error)
  }
}

export function formatSkippedSessions(skipped: readonly SkippedSession[]): string {
  if (skipped.length === 0) return ""
  const noun = skipped.length === 1 ? "session" : "sessions"
  const shown = skipped.slice(0, SKIPPED_SESSIONS_SHOWN).map((entry) => `${entry.id} (${entry.reason})`)
  const hidden = skipped.length - shown.length
  const entries = hidden > 0 ? [...shown, `and ${hidden} more`] : shown
  return `\n\nSkipped ${skipped.length} ${noun} that could not be read: ${entries.join(", ")}`
}

export function formatSessionTable(infos: readonly SessionInfo[], skipped: readonly SkippedSession[]): string {
  if (infos.length === 0) return `No valid sessions found.${formatSkippedSessions(skipped)}`
  const headers = ["Session ID", "Messages", "First", "Last", "Agents"]
  const rows = infos.map((info) => [
    info.id,
    info.message_count.toString(),
    info.first_message?.toISOString().split("T")[0] ?? "N/A",
    info.last_message?.toISOString().split("T")[0] ?? "N/A",
    info.agents_used.join(", ") || "none",
  ])
  const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)))
  const formatRow = (cells: string[]) =>
    `| ${cells
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join(" | ")
      .trim()} |`
  const separator = `|${widths.map((width) => "-".repeat(width + 2)).join("|")}|`
  return [formatRow(headers), separator, ...rows.map(formatRow)].join("\n") + formatSkippedSessions(skipped)
}

export function formatSessionMessages(
  messages: readonly SessionMessage[],
  includeTodos?: boolean,
  todos?: readonly TodoItem[],
): string {
  if (messages.length === 0) return "No messages found in this session."
  const lines: string[] = []
  for (const message of messages) {
    const timestamp = message.time?.created ? new Date(message.time.created).toISOString() : "Unknown time"
    const agent = message.agent ? ` (${message.agent})` : ""
    lines.push(`\n[${message.role}${agent}] ${timestamp}`)
    for (const part of message.parts) {
      if (part.type === "text" && part.text) {
        lines.push(part.text.trim())
      } else if (part.type === "tool" && part.tool) {
        const input = part.input ? JSON.stringify(part.input).substring(0, 100) : ""
        lines.push(`[tool: ${part.tool}] ${input}`)
      }
    }
  }
  if (includeTodos && todos && todos.length > 0) {
    lines.push("\n\n=== Todos ===")
    for (const todo of todos) {
      const status = todo.status === "completed" ? "[x]" : todo.status === "in_progress" ? "[-]" : "[ ]"
      lines.push(`${status} [${todo.status}] ${todo.content}`)
    }
  }
  return lines.join("\n")
}

export function formatSessionInfo(info: SessionInfo): string {
  const lines = [
    `Session ID: ${info.id}`,
    `Messages: ${info.message_count}`,
    `Date Range: ${info.first_message?.toISOString() ?? "N/A"} to ${info.last_message?.toISOString() ?? "N/A"}`,
    `Agents Used: ${info.agents_used.join(", ") || "none"}`,
    `Has Todos: ${info.has_todos ? `Yes (${info.todos.length} items)` : "No"}`,
    `Has Transcript: ${info.has_transcript ? `Yes (${info.transcript_entries} entries)` : "No"}`,
  ]
  if (info.first_message && info.last_message) {
    const duration = info.last_message.getTime() - info.first_message.getTime()
    const days = Math.floor(duration / (1000 * 60 * 60 * 24))
    const hours = Math.floor((duration % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60))
    if (days > 0 || hours > 0) lines.push(`Duration: ${days} days, ${hours} hours`)
  }
  return lines.join("\n")
}

export function formatSearchResults(results: readonly SearchResult[]): string {
  if (results.length === 0) return "No matches found."
  const lines = [`Found ${results.length} matches:\n`]
  for (const result of results) {
    const timestamp = result.timestamp ? new Date(result.timestamp).toISOString() : ""
    lines.push(`[${result.session_id}] ${result.message_id} (${result.role}) ${timestamp}`)
    lines.push(`  ${result.excerpt}`)
    lines.push(`  Matches: ${result.match_count}\n`)
  }
  return lines.join("\n")
}

/** A message's text matches as V1 counts them: occurrences in text parts, with a 50-character excerpt around the first. */
export function matchMessage(
  sessionID: string,
  message: SessionMessage,
  query: string,
  caseSensitive: boolean,
): SearchResult | null {
  const needle = caseSensitive ? query : query.toLowerCase()
  let count = 0
  const excerpts: string[] = []
  for (const part of message.parts) {
    if (part.type !== "text" || !part.text) continue
    const haystack = caseSensitive ? part.text : part.text.toLowerCase()
    const matches = haystack.split(needle).length - 1
    if (matches === 0) continue
    count += matches
    const index = haystack.indexOf(needle)
    if (index === -1) continue
    const start = Math.max(0, index - 50)
    const end = Math.min(haystack.length, index + needle.length + 50)
    let excerpt = part.text.substring(start, end)
    if (start > 0) excerpt = `...${excerpt}`
    if (end < haystack.length) excerpt = `${excerpt}...`
    excerpts.push(excerpt)
  }
  if (count === 0) return null
  return {
    session_id: sessionID,
    message_id: message.id,
    role: message.role,
    excerpt: excerpts[0] || "",
    match_count: count,
    timestamp: message.time?.created,
  }
}
