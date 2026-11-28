import { describe, expect, test } from "bun:test"
import type { V2AgentFields } from "../compat/agent"
import { applyAgentState, catalogFromModels, registerAgents, type AgentState } from "./index"

type EditorAgent = Record<string, unknown> & { id: string; permissions: unknown[] }

const BASE_POLICY = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
]

// The editor contract `ctx.agent.transform` passes: `update` creates a missing agent from the default.
function fakeEditor(existing: EditorAgent[]) {
  const agents = new Map(existing.map((agent) => [agent.id, structuredClone(agent)]))
  let defaultAgent: string | undefined
  const editor = {
    list: () => [...agents.values()],
    get: (id: string) => agents.get(id),
    default: (id: string | undefined) => {
      defaultAgent = id
    },
    update: (id: string, update: (agent: EditorAgent) => void) => {
      const agent = agents.get(id) ?? { id, name: id, mode: "primary", hidden: false, permissions: [...BASE_POLICY] }
      update(agent)
      agents.set(id, agent)
    },
    remove: (id: string) => {
      agents.delete(id)
    },
  }
  return { editor: editor as never, agents, defaultAgent: () => defaultAgent }
}

const fields = (overrides: Partial<V2AgentFields> = {}): V2AgentFields => ({
  permissions: [],
  sampling: {},
  ...overrides,
})

const state = (agents: Record<string, V2AgentFields>, owned: string[], defaultAgent?: string): AgentState => ({
  agents: new Map(Object.entries(agents)),
  owned: new Set(owned),
  defaultAgent,
})

describe("applyAgentState", () => {
  test("#given a new omo agent #then it is created with its V2 fields", () => {
    const { editor, agents } = fakeEditor([])
    const deny = { action: "edit", resource: "*", effect: "deny" as const }

    applyAgentState(
      editor,
      state(
        {
          oracle: fields({
            name: "oracle",
            mode: "subagent",
            system: "You are Oracle.",
            model: { providerID: "openai", id: "gpt-6-sol", variant: "high" },
            permissions: [deny],
          }),
        },
        ["oracle"],
      ),
    )

    expect(agents.get("oracle")).toEqual({
      id: "oracle",
      name: "oracle",
      mode: "subagent",
      hidden: false,
      system: "You are Oracle.",
      model: { providerID: "openai", id: "gpt-6-sol", variant: "high" },
      permissions: [...BASE_POLICY, deny],
    })
  })

  test("#given omo takes over a shipped agent #then its permissions restart from the base policy", () => {
    const { editor, agents } = fakeEditor([
      { id: "explore", name: "Explore", permissions: [...BASE_POLICY, { action: "*", resource: "*", effect: "deny" }] },
    ])
    const rule = { action: "subagent", resource: "*", effect: "deny" as const }

    applyAgentState(editor, state({ explore: fields({ system: "omo explore", permissions: [rule] }) }, ["explore"]))

    expect(agents.get("explore")).toMatchObject({
      name: "Explore",
      system: "omo explore",
      permissions: [...BASE_POLICY, rule],
    })
  })

  test("#given an omo change with no permissions #then the agent keeps its own", () => {
    const own = [...BASE_POLICY, { action: "question", resource: "*", effect: "allow" }]
    const { editor, agents } = fakeEditor([{ id: "build", name: "Build", mode: "primary", permissions: own }])

    applyAgentState(editor, state({ build: fields({ mode: "subagent", hidden: true }) }, ["build"]))

    expect(agents.get("build")).toMatchObject({ mode: "subagent", hidden: true, permissions: own })
  })

  test("#given an agent OpenCode already loaded and omo does not define #then it is left alone", () => {
    const original = { id: "reviewer", name: "Reviewer", system: "native", permissions: [...BASE_POLICY] }
    const { editor, agents } = fakeEditor([original])

    applyAgentState(editor, state({ reviewer: fields({ system: "from V1" }), helper: fields({ system: "new" }) }, []))

    expect(agents.get("reviewer")).toEqual(original)
    expect(agents.get("helper")).toMatchObject({ system: "new" })
  })

  test("#given a disabled omo agent #then it does not exist, even when OpenCode ships one by that name", () => {
    const { editor, agents } = fakeEditor([{ id: "explore", name: "Explore", permissions: [...BASE_POLICY] }])

    applyAgentState(
      editor,
      state({ explore: fields({ disabled: true }), librarian: fields({ disabled: true, system: "x" }) }, [
        "explore",
        "librarian",
      ]),
    )

    expect(agents.has("explore")).toBe(false)
    expect(agents.has("librarian")).toBe(false)
  })

  test("#given V1's default agent #then it becomes the default only when it exists", () => {
    const present = fakeEditor([])
    applyAgentState(present.editor, state({ sisyphus: fields({ mode: "primary" }) }, ["sisyphus"], "sisyphus"))
    expect(present.defaultAgent()).toBe("sisyphus")

    const missing = fakeEditor([])
    applyAgentState(missing.editor, state({}, [], "sisyphus"))
    expect(missing.defaultAgent()).toBeUndefined()
  })
})

describe("catalogFromModels", () => {
  test("#given V2 models #then enabled ones are grouped by provider in V1's metadata shape", () => {
    const catalog = catalogFromModels([
      {
        id: "gpt-6-sol",
        providerID: "openai",
        name: "GPT-6 Sol",
        limit: { context: 400000, output: 128000 },
        capabilities: { input: ["text", "image"], output: ["text"], tools: true, temperature: false },
        variants: [{ id: "high", settings: { reasoningEffort: "high" } }],
      },
      { id: "gpt-old", providerID: "openai", enabled: false },
      { id: "big-pickle", providerID: "opencode" },
    ])

    expect(catalog).toEqual([
      {
        id: "openai",
        models: {
          "gpt-6-sol": {
            id: "gpt-6-sol",
            name: "GPT-6 Sol",
            limit: { context: 400000, output: 128000 },
            modalities: { input: ["text", "image"], output: ["text"] },
            tool_call: true,
            temperature: false,
            variants: { high: { reasoningEffort: "high" } },
          },
        },
      },
      {
        id: "opencode",
        models: {
          "big-pickle": {
            id: "big-pickle",
            modalities: { input: [], output: [] },
            tool_call: false,
            temperature: false,
            variants: {},
          },
        },
      },
    ])
  })
})

describe("registerAgents", () => {
  // A plugin context with only what agent registration uses: an agent transform, reload, and an event stream the
  // test feeds by hand.
  function fakeContext() {
    const transforms: Array<(editor: never) => void> = []
    let reloads = 0
    let disposed = false
    const queue: Array<{ type: string }> = []
    let wake: (() => void) | undefined
    const push = (event: { type: string }) => {
      queue.push(event)
      wake?.()
    }
    const ctx = {
      agent: {
        transform: async (callback: (editor: never) => void) => {
          transforms.push(callback)
          return { dispose: async () => void (disposed = true) }
        },
        reload: async () => void reloads++,
      },
      event: {
        subscribe: async function* (options: { types: string[]; signal: AbortSignal }) {
          while (!options.signal.aborted) {
            const event = queue.shift()
            if (event !== undefined) {
              if (options.types.includes(event.type)) yield event
              continue
            }
            await new Promise<void>((resolve) => {
              wake = resolve
              options.signal.addEventListener("abort", () => resolve(), { once: true })
            })
          }
        },
      },
    }
    return { ctx: ctx as never, transforms, push, reloads: () => reloads, disposed: () => disposed }
  }

  const waitFor = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !condition(); attempt++)
      await new Promise((resolve) => setTimeout(resolve, 5))
  }

  test("#given a model catalog change #then agents are recomputed and the transform reloaded", async () => {
    const fake = fakeContext()
    const states = [
      state({ oracle: fields({ system: "first" }) }, ["oracle"]),
      state({ oracle: fields({ system: "second" }) }, ["oracle"]),
    ]
    let computed = 0
    const registration = await registerAgents(fake.ctx, async () => states[Math.min(computed++, 1)] as AgentState)

    fake.push({ type: "model.updated" })
    await waitFor(() => fake.reloads() === 1)

    expect(computed).toBe(2)
    expect(fake.reloads()).toBe(1)
    expect(registration.state().agents.get("oracle")?.system).toBe("second")
    const { editor, agents } = fakeEditor([])
    fake.transforms[0]?.(editor)
    expect(agents.get("oracle")).toMatchObject({ system: "second" })
    await registration.dispose()
    expect(fake.disposed()).toBe(true)
  })

  test("#given a failed recompute #then the previous agents stay registered", async () => {
    const fake = fakeContext()
    let calls = 0
    const registration = await registerAgents(fake.ctx, async () => {
      if (calls++ > 0) throw new Error("catalog unavailable")
      return state({ oracle: fields({ system: "kept" }) }, ["oracle"])
    })
    const errors: unknown[] = []
    const original = console.error
    console.error = (...args: unknown[]) => void errors.push(args)
    try {
      fake.push({ type: "provider.updated" })
      await waitFor(() => errors.length > 0)
    } finally {
      console.error = original
    }

    expect(registration.state().agents.get("oracle")?.system).toBe("kept")
    expect(fake.reloads()).toBe(0)
    await registration.dispose()
  })
})
