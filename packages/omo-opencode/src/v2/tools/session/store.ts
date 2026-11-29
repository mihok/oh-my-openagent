import type { Context } from "@opencode/plugin/promise/plugin"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

/** A session message in the shape V1's session tools format. */
export type SessionMessage = {
  id: string
  role: "user" | "assistant"
  agent?: string
  time?: { created: number }
  parts: MessagePart[]
}

export type MessagePart = { type: string; text?: string; tool?: string; input?: Record<string, unknown> }

export type TodoItem = { id: string; content: string; status: string; priority?: string }

export type SessionInfo = {
  id: string
  message_count: number
  first_message?: Date
  last_message?: Date
  agents_used: string[]
  has_todos: boolean
  has_transcript: boolean
  todos: TodoItem[]
  transcript_entries: number
}

export type SessionSummary = { id: string; directory?: string; updated: number }

type Sessions = Pick<Context["session"], "list" | "get" | "context">

type RawSession = { id: string; time?: { updated?: number }; location?: { directory?: string } }
type RawListPage = { data: readonly RawSession[]; cursor?: { next?: unknown } }
type RawEntry = Record<string, unknown> & { id?: unknown; type?: unknown; time?: { created?: unknown } }

const PAGE_SIZE = 100

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

// The Claude Code config directory, where V1 reads per-session todo and transcript files.
function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || process.env.USERPROFILE || homedir(), ".claude")
}

/** A V2 message as V1 saw an OpenCode 1 message: user and synthetic turns as user text, assistant steps with parts. */
export function toSessionMessage(entry: RawEntry): SessionMessage | undefined {
  const id = text(entry.id)
  const created = typeof entry.time?.created === "number" ? { created: entry.time.created } : undefined
  if (id === undefined) return undefined
  if (entry.type === "user" || entry.type === "synthetic") {
    return { id, role: "user", time: created, parts: [{ type: "text", text: text(entry.text) ?? "" }] }
  }
  if (entry.type !== "assistant") return undefined
  const content = Array.isArray(entry.content) ? entry.content : []
  const parts = content.flatMap((item): MessagePart[] => {
    const part = record(item)
    if (part?.type === "text") return [{ type: "text", text: text(part.text) ?? "" }]
    if (part?.type === "reasoning") return [{ type: "reasoning", text: text(part.text) ?? "" }]
    if (part?.type === "tool")
      return [{ type: "tool", tool: text(part.name), input: record(record(part.state)?.input) }]
    return []
  })
  return { id, role: "assistant", agent: text(entry.agent), time: created, parts }
}

export function isNotFound(error: unknown): boolean {
  const value = record(error)
  const tag = `${text(value?._tag) ?? ""} ${text(value?.name) ?? ""} ${text(value?.type) ?? ""}`
  return /not.?found/i.test(tag)
}

/** oh-my-openagent's read access to OpenCode's sessions for the session tools. */
export class SessionStore {
  constructor(private readonly sessions: Sessions) {}

  /** Sessions newest first by last update. `roots` keeps top-level sessions only; `directory` keeps one project's. */
  async list(options: { roots?: boolean; directory?: string; limit?: number }): Promise<SessionSummary[]> {
    const summaries: SessionSummary[] = []
    let cursor: unknown
    do {
      const remaining = options.limit === undefined ? PAGE_SIZE : Math.min(PAGE_SIZE, options.limit - summaries.length)
      const page = (await this.sessions.list({
        order: "desc",
        limit: remaining,
        ...(options.roots ? { parentID: null } : {}),
        ...(options.directory === undefined ? {} : { directory: options.directory }),
        ...(cursor === undefined ? {} : { cursor }),
      } as never)) as unknown as RawListPage
      for (const session of page.data) {
        summaries.push({ id: session.id, directory: session.location?.directory, updated: session.time?.updated ?? 0 })
      }
      cursor = page.data.length < remaining ? undefined : page.cursor?.next
    } while (cursor !== undefined && (options.limit === undefined || summaries.length < options.limit))
    return summaries
  }

  /** Every message, oldest first; `undefined` when the session does not exist. */
  async messages(sessionID: string, signal?: AbortSignal): Promise<SessionMessage[] | undefined> {
    signal?.throwIfAborted()
    let entries: readonly RawEntry[]
    try {
      entries = (await this.sessions.context({ sessionID } as never)) as unknown as readonly RawEntry[]
    } catch (error) {
      if (isNotFound(error)) return undefined
      throw error
    }
    signal?.throwIfAborted()
    return entries.flatMap((entry) => toSessionMessage(entry) ?? [])
  }

  async info(sessionID: string, signal?: AbortSignal): Promise<SessionInfo | null> {
    const messages = await this.messages(sessionID, signal)
    if (messages === undefined || messages.length === 0) return null
    const agents = new Set<string>()
    let first: Date | undefined
    let last: Date | undefined
    for (const message of messages) {
      if (message.agent) agents.add(message.agent)
      if (!message.time?.created) continue
      const date = new Date(message.time.created)
      if (!first || date < first) first = date
      if (!last || date > last) last = date
    }
    const todos = await readSessionTodos(sessionID)
    const transcriptEntries = await readTranscriptEntries(sessionID)
    return {
      id: sessionID,
      message_count: messages.length,
      first_message: first,
      last_message: last,
      agents_used: [...agents],
      has_todos: todos.length > 0,
      has_transcript: transcriptEntries > 0,
      todos,
      transcript_entries: transcriptEntries,
    }
  }
}

/** The session's todos from the Claude Code todo file, as V1 reads them when OpenCode has none for the session. */
export async function readSessionTodos(sessionID: string): Promise<TodoItem[]> {
  const file = join(claudeConfigDir(), "todos", `${sessionID}.json`)
  if (!existsSync(file)) return []
  try {
    const data: unknown = JSON.parse(await readFile(file, "utf8"))
    if (!Array.isArray(data)) return []
    return data.map((item) => {
      const todo = record(item) ?? {}
      return {
        id: text(todo.id) || "",
        content: text(todo.content) || "",
        status: text(todo.status) || "pending",
        ...(text(todo.priority) === undefined ? {} : { priority: text(todo.priority) }),
      }
    })
  } catch {
    return []
  }
}

async function readTranscriptEntries(sessionID: string): Promise<number> {
  const file = join(claudeConfigDir(), "transcripts", `${sessionID}.jsonl`)
  if (!existsSync(file)) return 0
  try {
    return (await readFile(file, "utf8")).trim().split("\n").filter(Boolean).length
  } catch {
    return 0
  }
}
