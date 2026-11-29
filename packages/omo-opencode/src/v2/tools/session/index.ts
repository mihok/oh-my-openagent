import type { Context } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { normalize, parse, sep } from "node:path"
import { z } from "zod"
import type { OmoTool } from "../index"
import {
  SESSION_INFO_DESCRIPTION,
  SESSION_LIST_DESCRIPTION,
  SESSION_READ_DESCRIPTION,
  SESSION_SEARCH_DESCRIPTION,
} from "./descriptions"
import {
  describeSessionError,
  formatSearchResults,
  formatSessionInfo,
  formatSessionMessages,
  formatSessionTable,
  formatSkippedSessions,
  matchMessage,
  type SearchResult,
  type SkippedSession,
} from "./format"
import { readSessionTodos, SessionStore, type SessionInfo } from "./store"

const SEARCH_TIMEOUT_MS = 60_000
const MAX_SESSIONS_TO_SCAN = 50

const listInput = z.object({
  limit: z.number().optional().describe("Maximum number of sessions to return"),
  from_date: z.string().optional().describe("Filter sessions from this date (ISO 8601 format)"),
  to_date: z.string().optional().describe("Filter sessions until this date (ISO 8601 format)"),
  project_path: z.string().optional().describe("Filter sessions by project path (default: current working directory)"),
})

const readInput = z.object({
  session_id: z.string().describe("Session ID to read"),
  include_todos: z.boolean().optional().describe("Include todo list if available (default: false)"),
  include_transcript: z.boolean().optional().describe("Include transcript log if available (default: false)"),
  limit: z.number().optional().describe("Maximum number of messages to return (default: all messages)"),
  from_end: z
    .boolean()
    .optional()
    .describe(
      "Read messages from the END of the session (default: false). Pass true to get the most-recent / final assistant message in the output. Recommended when you want the result of a completed task.",
    ),
})

const searchInput = z.object({
  query: z.string().describe("Search query string"),
  session_id: z.string().optional().describe("Search within specific session only (default: all sessions)"),
  case_sensitive: z.boolean().optional().describe("Case-sensitive search (default: false)"),
  limit: z.number().optional().describe("Maximum number of results to return (default: 20)"),
})

const infoInput = z.object({
  session_id: z.string().describe("Session ID to inspect"),
})

// In a multi-project server the plugin's directory is the filesystem root, which matches no session: list every
// session instead, as V1 does. Trailing separators are dropped so a path given with one still matches.
function projectFilter(directory: string): string | undefined {
  if (directory === "/") return undefined
  const normalized = normalize(directory)
  return normalized !== parse(normalized).root && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized
}

async function withTimeout<T>(operation: (signal: AbortSignal) => Promise<T>, caller: AbortSignal): Promise<T> {
  const controller = new AbortController()
  const signal = AbortSignal.any([caller, controller.signal])
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Search timed out after ${SEARCH_TIMEOUT_MS}ms`)
      controller.abort(error)
      reject(error)
    }, SEARCH_TIMEOUT_MS)
  })
  const running = operation(signal)
  running.catch(() => undefined)
  try {
    return await Promise.race([running, timedOut])
  } finally {
    clearTimeout(timer)
  }
}

const result = (content: string) => ({ content })

/** V1's session tools (`session_list`, `session_read`, `session_search`, `session_info`) over OpenCode 2's sessions. */
export function createSessionTools(ctx: Pick<Context, "session" | "location">): OmoTool[] {
  const store = new SessionStore(ctx.session)

  const lastActive = async (ids: readonly string[], signal: AbortSignal) => {
    const infos: SessionInfo[] = []
    const skipped: SkippedSession[] = []
    const reads = await Promise.all(
      ids.map((id) =>
        store.info(id, signal).catch((error: unknown) => {
          signal.throwIfAborted()
          skipped.push({ id, reason: describeSessionError(error) })
          return null
        }),
      ),
    )
    for (const info of reads) if (info !== null) infos.push(info)
    return { infos, skipped }
  }

  const searchSession = async (
    sessionID: string,
    query: string,
    caseSensitive: boolean,
    limit: number,
    signal: AbortSignal,
  ): Promise<SearchResult[]> => {
    const messages = (await store.messages(sessionID, signal)) ?? []
    const results: SearchResult[] = []
    for (let index = messages.length - 1; index >= 0 && results.length < limit; index--) {
      const message = messages[index]
      const match = message ? matchMessage(sessionID, message, query, caseSensitive) : null
      if (match) results.push(match)
    }
    return results
  }

  const session_list: OmoTool = {
    name: "session_list",
    description: SESSION_LIST_DESCRIPTION,
    input: listInput,
    execute: async (raw: unknown, context: ToolContext) => {
      const args = listInput.parse(raw)
      try {
        const directory = projectFilter(args.project_path ?? ctx.location.directory)
        const dated = Boolean(args.from_date || args.to_date)
        const limit = args.limit && args.limit > 0 ? args.limit : undefined
        const sessions = await store.list({ roots: true, directory, limit: dated ? undefined : limit })
        let ids = sessions.map((session) => session.id)
        if (ids.length === 0) return result("No sessions found.")
        if (dated) {
          const from = args.from_date ? new Date(args.from_date) : null
          const to = args.to_date ? new Date(args.to_date) : null
          const kept: string[] = []
          for (const id of ids) {
            context.signal.throwIfAborted()
            const last = (await store.info(id, context.signal))?.last_message
            if (!last || (from && last < from) || (to && last > to)) continue
            kept.push(id)
          }
          ids = kept
        }
        if (limit) ids = ids.slice(0, limit)
        if (ids.length === 0) return result("No sessions found.")
        const { infos, skipped } = await lastActive(ids, context.signal)
        return result(formatSessionTable(infos, skipped))
      } catch (error) {
        return result(`Error: ${describeSessionError(error)}`)
      }
    },
  }

  const session_read: OmoTool = {
    name: "session_read",
    description: SESSION_READ_DESCRIPTION,
    input: readInput,
    execute: async (raw: unknown, context: ToolContext) => {
      const args = readInput.parse(raw)
      try {
        const all = await store.messages(args.session_id, context.signal)
        if (all === undefined || all.length === 0) return result(`Session not found: ${args.session_id}`)
        const limit = args.limit && args.limit > 0 ? args.limit : undefined
        const messages = limit === undefined ? all : args.from_end ? all.slice(-limit) : all.slice(0, limit)
        const todos = args.include_todos ? await readSessionTodos(args.session_id) : undefined
        return result(formatSessionMessages(messages, args.include_todos, todos))
      } catch (error) {
        return result(`Error: ${describeSessionError(error)}`)
      }
    },
  }

  const session_search: OmoTool = {
    name: "session_search",
    description: SESSION_SEARCH_DESCRIPTION,
    input: searchInput,
    execute: async (raw: unknown, context: ToolContext) => {
      const args = searchInput.parse(raw)
      try {
        const limit = args.limit && args.limit > 0 ? args.limit : 20
        const caseSensitive = args.case_sensitive ?? false
        const skipped: SkippedSession[] = []
        const results = await withTimeout(async (signal) => {
          if (args.session_id) return searchSession(args.session_id, args.query, caseSensitive, limit, signal)
          const sessions = await store.list({ limit: MAX_SESSIONS_TO_SCAN })
          const found: SearchResult[] = []
          for (const session of sessions) {
            signal.throwIfAborted()
            if (found.length >= limit) break
            try {
              found.push(...(await searchSession(session.id, args.query, caseSensitive, limit - found.length, signal)))
            } catch (error) {
              signal.throwIfAborted()
              skipped.push({ id: session.id, reason: describeSessionError(error) })
            }
          }
          return found.slice(0, limit)
        }, context.signal)
        return result(formatSearchResults(results) + formatSkippedSessions(skipped))
      } catch (error) {
        return result(`Error: ${describeSessionError(error)}`)
      }
    },
  }

  const session_info: OmoTool = {
    name: "session_info",
    description: SESSION_INFO_DESCRIPTION,
    input: infoInput,
    execute: async (raw: unknown, context: ToolContext) => {
      const args = infoInput.parse(raw)
      try {
        const info = await store.info(args.session_id, context.signal)
        return result(info ? formatSessionInfo(info) : `Session not found: ${args.session_id}`)
      } catch (error) {
        return result(`Error: ${describeSessionError(error)}`)
      }
    },
  }

  return [session_list, session_read, session_search, session_info]
}
