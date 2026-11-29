import { describe, expect, test } from "bun:test"
import type { AgentState } from "./agents"
import type { V2AgentFields } from "./compat/agent"
import type { ProviderDefinition } from "./compat/provider"
import { catalogFromModels, registerProjection, type ProjectionState } from "./projection"

const fields = (overrides: Partial<V2AgentFields> = {}): V2AgentFields => ({
  permissions: [],
  sampling: {},
  ...overrides,
})

const projection = (
  system: string,
  providers: readonly ProviderDefinition[] = [],
  disabled: readonly string[] = [],
): ProjectionState => ({
  agents: {
    agents: new Map([["oracle", fields({ system })]]),
    owned: new Set(["oracle"]),
    defaultAgent: undefined,
    globalRules: [],
  } satisfies AgentState,
  providers,
  tools: { disabled },
})

// A plugin context with only what the projection uses: provider and agent transforms with reload, and an event
// stream the test feeds by hand.
function fakeContext() {
  const transforms = {
    provider: [] as Array<(editor: never) => void>,
    agent: [] as Array<(editor: never) => void>,
    tool: [] as Array<(editor: never) => void>,
  }
  const reloads = { provider: 0, agent: 0, tool: 0 }
  let disposed = 0
  const queue: Array<{ type: string }> = []
  let wake: (() => void) | undefined
  const domain = (name: "provider" | "agent" | "tool") => ({
    transform: async (callback: (editor: never) => void) => {
      transforms[name].push(callback)
      return { dispose: async () => void disposed++ }
    },
    reload: async () => void reloads[name]++,
  })
  const ctx = {
    provider: domain("provider"),
    agent: domain("agent"),
    tool: domain("tool"),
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
  return {
    ctx: ctx as never,
    reloads,
    push: (event: { type: string }) => {
      queue.push(event)
      wake?.()
    },
    disposed: () => disposed,
    transforms,
  }
}

const settle = async (condition: () => boolean) => {
  for (let attempt = 0; attempt < 100 && !condition(); attempt++) await new Promise((resolve) => setTimeout(resolve, 5))
}

const provider = { info: { id: "opengateway" }, models: [] } as unknown as ProviderDefinition

describe("registerProjection", () => {
  test("#given a catalog change that changes the agents #then only the agents reload", async () => {
    const fake = fakeContext()
    const states = [projection("first"), projection("second")]
    let computed = 0
    const registration = await registerProjection(
      fake.ctx,
      async () => states[Math.min(computed++, 1)] as ProjectionState,
    )

    fake.push({ type: "model.updated" })
    await settle(() => fake.reloads.agent === 1)

    expect(fake.reloads).toEqual({ provider: 0, agent: 1, tool: 0 })
    expect(registration.state().agents.agents.get("oracle")?.system).toBe("second")
    await registration.dispose()
    expect(fake.disposed()).toBe(3)
  })

  test("#given a refresh that changes nothing #then nothing reloads, so a reload's own events settle", async () => {
    const fake = fakeContext()
    let computed = 0
    const registration = await registerProjection(fake.ctx, async () => {
      computed++
      return projection("same", [provider])
    })

    fake.push({ type: "provider.updated" })
    fake.push({ type: "config.updated" })
    await settle(() => computed === 3)
    // Disposing waits for the refresh in flight, so the reload decision has been made when it returns.
    await registration.dispose()

    expect(computed).toBe(3)
    expect(fake.reloads).toEqual({ provider: 0, agent: 0, tool: 0 })
  })

  test("#given a provider change #then the providers reload", async () => {
    const fake = fakeContext()
    let computed = 0
    const registration = await registerProjection(fake.ctx, async () =>
      computed++ === 0 ? projection("same") : projection("same", [provider]),
    )

    fake.push({ type: "config.updated" })
    await settle(() => fake.reloads.provider === 1)

    expect(fake.reloads).toEqual({ provider: 1, agent: 0, tool: 0 })
    await registration.dispose()
  })

  test("#given a disabled_tools change #then only the tools reload, and the transform applies the new selection", async () => {
    const fake = fakeContext()
    let computed = 0
    const tools = [{ name: "session_read" }, { name: "session_info" }] as never
    const registration = await registerProjection(
      fake.ctx,
      async () => (computed++ === 0 ? projection("same") : projection("same", [], ["session_info"])),
      tools,
    )

    fake.push({ type: "config.updated" })
    await settle(() => fake.reloads.tool === 1)
    const added: string[] = []
    for (const transform of fake.transforms.tool)
      transform({ add: (tool: { name: string }) => void added.push(tool.name) } as never)

    expect(fake.reloads).toEqual({ provider: 0, agent: 0, tool: 1 })
    expect(added).toEqual(["session_read"])
    await registration.dispose()
  })

  test("#given a failed refresh #then the previous projection stays", async () => {
    const fake = fakeContext()
    let calls = 0
    const registration = await registerProjection(fake.ctx, async () => {
      if (calls++ > 0) throw new Error("catalog unavailable")
      return projection("kept")
    })
    const errors: unknown[] = []
    const original = console.error
    console.error = (...args: unknown[]) => void errors.push(args)
    try {
      fake.push({ type: "provider.updated" })
      await settle(() => errors.length > 0)
    } finally {
      console.error = original
    }

    expect(registration.state().agents.agents.get("oracle")?.system).toBe("kept")
    expect(fake.reloads).toEqual({ provider: 0, agent: 0, tool: 0 })
    await registration.dispose()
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
