import type { ToolContext } from "@opencode/plugin/promise/tool"

// An OpenCode 2 session domain and event stream with the operations the background manager and delegation tools use,
// behaving as OpenCode 2.4.2 does in script/qa/opencode-v2-background.ts.

export type FakeSession = {
  id: string
  parentID?: string
  title?: string
  agent?: string
  model?: unknown
  permissions?: unknown
  metadata?: Record<string, unknown>
  location?: { directory: string }
  time?: { created: number; updated: number }
  entries: Array<Record<string, unknown>>
  prompts: Array<Record<string, unknown>>
}

type Event = { type: string; data: { sessionID: string } }

// Session and message ids stay unique across hosts, as OpenCode's do: read cursors are keyed by session.
let counter = 0

export function fakeHost(options: { failPrompt?: string; failInterrupt?: boolean; failCreate?: string } = {}) {
  const sessions = new Map<string, FakeSession>()
  const interrupted: string[] = []
  const removed: string[] = []
  const synthetic: Array<{ sessionID: string; text: string }> = []
  const hooks = new Map<string, Array<(input: never) => unknown>>()
  const queue: Event[] = []
  let wake: (() => void) | undefined
  const waiters = new Map<string, Array<() => void>>()
  const notFound = () => Object.assign(new Error("Session not found"), { name: "NotFoundError" })

  const add = (session: Omit<FakeSession, "entries" | "prompts"> & Partial<FakeSession>) => {
    const full: FakeSession = { entries: [], prompts: [], ...session }
    sessions.set(full.id, full)
    return full
  }

  const emit = (type: string, sessionID: string) => {
    queue.push({ type, data: { sessionID } })
    wake?.()
  }

  // Finishes a session's turn with an assistant reply, as the host does when the model answers.
  const reply = (sessionID: string, text: string, agent = "explore") => {
    const session = sessions.get(sessionID)
    if (!session) throw new Error(`no session ${sessionID}`)
    session.entries.push({
      id: `msg_${++counter}`,
      type: "assistant",
      agent,
      content: [{ type: "text", text }],
      time: { created: Date.now() },
    })
    emit("session.execution.succeeded", sessionID)
    for (const resolve of waiters.get(sessionID) ?? []) resolve()
    waiters.delete(sessionID)
  }

  // Ends a session's turn on a model error, as the host does when the provider fails.
  const fail = (sessionID: string, error: Record<string, unknown>) => {
    const session = sessions.get(sessionID)
    if (!session) throw new Error(`no session ${sessionID}`)
    session.entries.push({
      id: `msg_${++counter}`,
      type: "assistant",
      error,
      content: [],
      time: { created: Date.now() },
    })
    emit("session.execution.failed", sessionID)
    for (const resolve of waiters.get(sessionID) ?? []) resolve()
    waiters.delete(sessionID)
  }

  const session = {
    create: async (input: Record<string, unknown>) => {
      if (options.failCreate) throw new Error(options.failCreate)
      const id = `ses_child${++counter}`
      add({
        id,
        ...(typeof input.parentID === "string" ? { parentID: input.parentID } : {}),
        title: input.title as string,
        agent: input.agent as string,
        model: input.model,
        permissions: input.permissions,
        metadata: input.metadata as Record<string, unknown>,
        ...(input.location ? { location: input.location as { directory: string } } : {}),
      })
      return { id }
    },
    get: async ({ sessionID }: { sessionID: string }) => {
      const found = sessions.get(sessionID)
      if (!found) throw notFound()
      return {
        id: found.id,
        parentID: found.parentID,
        agent: found.agent,
        metadata: found.metadata,
        location: found.location,
        time: found.time ?? { created: 0, updated: 0 },
      }
    },
    prompt: async (input: { sessionID: string; text: string }) => {
      if (options.failPrompt) throw new Error(options.failPrompt)
      const found = sessions.get(input.sessionID)
      if (!found) throw notFound()
      found.prompts.push(input)
      found.entries.push({ id: `msg_${++counter}`, type: "user", text: input.text, time: { created: Date.now() } })
      emit("session.execution.started", input.sessionID)
      return { id: "msg_prompt" }
    },
    interrupt: async ({ sessionID }: { sessionID: string }) => {
      if (options.failInterrupt) throw new Error("interrupt failed")
      interrupted.push(sessionID)
      emit("session.execution.interrupted", sessionID)
      for (const resolve of waiters.get(sessionID) ?? []) resolve()
      waiters.delete(sessionID)
      return { interrupted: true }
    },
    synthetic: async (input: { sessionID: string; text: string }) => {
      const found = sessions.get(input.sessionID)
      if (!found) throw notFound()
      found.entries.push({ id: `msg_${++counter}`, type: "synthetic", text: input.text, time: { created: Date.now() } })
      synthetic.push(input)
      return { id: "msg_synthetic" }
    },
    switchAgent: async ({ sessionID, agent }: { sessionID: string; agent: string }) => {
      const found = sessions.get(sessionID)
      if (!found) throw notFound()
      found.agent = agent
    },
    switchModel: async ({ sessionID, model }: { sessionID: string; model: unknown }) => {
      const found = sessions.get(sessionID)
      if (!found) throw notFound()
      found.model = model
    },
    remove: async ({ sessionID }: { sessionID: string }) => {
      removed.push(sessionID)
      sessions.delete(sessionID)
    },
    context: async ({ sessionID }: { sessionID: string }) => {
      const found = sessions.get(sessionID)
      if (!found) throw notFound()
      return found.entries
    },
    wait: ({ sessionID }: { sessionID: string }) =>
      new Promise<void>((resolve) => {
        const list = waiters.get(sessionID) ?? []
        list.push(resolve)
        waiters.set(sessionID, list)
      }),
  }

  const events = {
    subscribe: async function* (input: { types?: string[]; signal?: AbortSignal }) {
      while (!input.signal?.aborted) {
        const event = queue.shift()
        if (event) {
          if (!input.types || input.types.includes(event.type)) yield event
          continue
        }
        await new Promise<void>((resolve) => {
          wake = resolve
          input.signal?.addEventListener("abort", () => resolve(), { once: true })
        })
      }
    },
  }

  const registerHook = async (name: string, callback: (input: never) => unknown) => {
    hooks.set(name, [...(hooks.get(name) ?? []), callback])
    return { dispose: async () => {} }
  }

  return {
    session: { ...session, hook: registerHook } as never,
    tool: { hook: registerHook } as never,
    hooks,
    run: async (name: string, input: unknown) => {
      for (const callback of hooks.get(name) ?? []) await callback(input as never)
    },
    events: events as never,
    sessions,
    add,
    reply,
    fail,
    emit,
    interrupted,
    removed,
    synthetic,
    created: () => [...sessions.values()].filter((entry) => entry.id.startsWith("ses_child")),
  }
}

export const settle = async (condition: () => boolean) => {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) await new Promise((resolve) => setTimeout(resolve, 5))
}

export const toolContext = (sessionID = "ses_parent", signal = new AbortController().signal): ToolContext =>
  ({ sessionID, agent: "sisyphus", messageID: "msg_parent", id: "call_1", signal, progress: async () => {} }) as never
