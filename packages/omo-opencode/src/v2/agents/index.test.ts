import { describe, expect, test } from "bun:test"
import type { V2AgentFields } from "../compat/agent"
import { applyAgentState, type AgentState } from "./index"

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

const state = (
  agents: Record<string, V2AgentFields>,
  owned: string[],
  defaultAgent?: string,
  globalRules: AgentState["globalRules"] = [],
): AgentState => ({
  agents: new Map(Object.entries(agents)),
  owned: new Set(owned),
  defaultAgent,
  globalRules,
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

  test("#given V1's config-level rules #then every agent gets them after its base policy and before its own rules", () => {
    const shipped = { action: "question", resource: "*", effect: "allow" as const }
    const own = { action: "subagent", resource: "*", effect: "allow" as const }
    const global = [
      { action: "subagent", resource: "*", effect: "deny" as const },
      { action: "teammate", resource: "*", effect: "deny" as const },
    ]
    const custom = [{ action: "edit", resource: "*", effect: "deny" }]
    const { editor, agents } = fakeEditor([
      { id: "build", name: "Build", permissions: [...BASE_POLICY, shipped] },
      { id: "reviewer", name: "Reviewer", permissions: custom },
    ])

    applyAgentState(editor, state({ sisyphus: fields({ permissions: [own] }) }, ["sisyphus"], undefined, global))

    expect(agents.get("build")?.permissions).toEqual([...BASE_POLICY, ...global, shipped])
    expect(agents.get("sisyphus")?.permissions).toEqual([...BASE_POLICY, ...global, own])
    expect(agents.get("reviewer")?.permissions).toEqual([...global, ...custom])
  })
})
