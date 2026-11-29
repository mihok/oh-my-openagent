import type { ToolContext } from "@opencode/plugin/promise/tool"

// An OpenCode 2 session domain with the list, get, and context operations the session tools use, holding entries in
// the shapes OpenCode 2.4.2 returns (captured by script/qa/opencode-v2-session-tools.ts).

export type FakeSession = {
  id: string
  parentID?: string
  directory?: string
  updated: number
  entries: Array<Record<string, unknown>>
}

export const user = (id: string, created: number, text: string) => ({ id, type: "user", text, time: { created } })

export const assistant = (id: string, created: number, agent: string, content: Array<Record<string, unknown>>) => ({
  id,
  type: "assistant",
  agent,
  model: { providerID: "omo-qa-mock", id: "mock-1" },
  content,
  time: { created },
})

export const idle = (id: string, created: number) => ({ id, type: "idle", outcome: "succeeded", time: { created } })

export function fakeSessions(sessions: FakeSession[], directory = "/work/project") {
  const listCalls: Array<Record<string, unknown>> = []
  const notFound = () => Object.assign(new Error("Session not found"), { name: "NotFoundError" })
  const session = {
    list: async (input: Record<string, unknown> = {}) => {
      listCalls.push(input)
      const sorted = sessions
        .filter((entry) => input.parentID !== null || entry.parentID === undefined)
        .filter((entry) => input.directory === undefined || (entry.directory ?? directory) === input.directory)
        .sort((a, b) => b.updated - a.updated)
      const start = typeof input.cursor === "number" ? input.cursor : 0
      const limit = typeof input.limit === "number" ? input.limit : sorted.length
      const page = sorted.slice(start, start + limit)
      const data = page.map((entry) => ({
        id: entry.id,
        ...(entry.parentID ? { parentID: entry.parentID } : {}),
        time: { created: 0, updated: entry.updated },
        location: { directory: entry.directory ?? directory },
      }))
      return { data, cursor: start + limit < sorted.length ? { next: start + limit } : {} }
    },
    get: async ({ sessionID }: { sessionID: string }) => {
      const found = sessions.find((entry) => entry.id === sessionID)
      if (!found) throw notFound()
      return { id: found.id }
    },
    context: async ({ sessionID }: { sessionID: string }) => {
      const found = sessions.find((entry) => entry.id === sessionID)
      if (!found) throw notFound()
      return found.entries
    },
  }
  return { ctx: { session, location: { directory } } as never, listCalls }
}

export const toolContext = (signal = new AbortController().signal): ToolContext =>
  ({
    sessionID: "ses_caller",
    agent: "build",
    messageID: "msg_caller",
    id: "call_1",
    signal,
    progress: async () => {},
  }) as never
