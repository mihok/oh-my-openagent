import { describe, expect, test } from "bun:test"
import { parseModelRef, toV2AgentFields } from "./agent"

describe("parseModelRef", () => {
  test.each([
    ["anthropic/claude-opus-5", undefined, { providerID: "anthropic", id: "claude-opus-5" }],
    ["openai/gpt-6-sol", "medium", { providerID: "openai", id: "gpt-6-sol", variant: "medium" }],
    ["openrouter/vendor/model", "", { providerID: "openrouter", id: "vendor/model" }],
  ])("%s with variant %p", (model, variant, expected) => {
    expect(parseModelRef(model, variant)).toEqual(expected)
  })

  test.each([undefined, 42, "no-slash", "/model", "provider/"])("rejects %p", (model) => {
    expect(parseModelRef(model)).toBeUndefined()
  })
})

describe("toV2AgentFields", () => {
  test("#given V1 agent fields #then the V2 fields carry them, with prompt as system", () => {
    const fields = toV2AgentFields({
      name: "Sisyphus - ultraworker",
      description: "Orchestrator",
      mode: "primary",
      hidden: false,
      color: "#00CED1",
      maxSteps: 50,
      prompt: "You are Sisyphus.",
      model: "anthropic/claude-opus-5",
      variant: "max",
      order: 1,
    })

    expect(fields).toEqual({
      name: "Sisyphus - ultraworker",
      description: "Orchestrator",
      mode: "primary",
      hidden: false,
      color: "#00CED1",
      steps: 50,
      system: "You are Sisyphus.",
      model: { providerID: "anthropic", id: "claude-opus-5", variant: "max" },
      permissions: [],
      sampling: {},
    })
  })

  test.each([{ disable: true }, { disabled: true }])("#given %p #then the agent is marked disabled", (agent) => {
    expect(toV2AgentFields(agent).disabled).toBe(true)
  })

  test("#given invalid values #then they are left out", () => {
    expect(toV2AgentFields({ mode: "sidekick", steps: 2.5, prompt: "", name: "", model: "bad" })).toEqual({
      permissions: [],
      sampling: {},
    })
  })

  test("#given V1 tool names #then they use the V2 action names", () => {
    const { permissions } = toV2AgentFields({
      permission: { bash: "ask", task: "deny", write: "deny", patch: "deny", apply_patch: "deny", look_at: "allow" },
    })

    expect(permissions).toEqual([
      { action: "shell", resource: "*", effect: "ask" },
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "task", resource: "*", effect: "deny" },
      { action: "edit", resource: "*", effect: "deny" },
      { action: "edit", resource: "*", effect: "deny" },
      { action: "edit", resource: "*", effect: "deny" },
      { action: "look_at", resource: "*", effect: "allow" },
    ])
  })

  test("#given a catch-all and pattern maps #then the broad rules come first so the specific ones win", () => {
    const { permissions } = toV2AgentFields({
      permission: {
        read: "allow",
        "*": "deny",
        bash: { "git push *": "deny", git: "ask", "*": "allow" },
      },
    })

    expect(permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "allow" },
      { action: "shell", resource: "git", effect: "ask" },
      { action: "shell", resource: "git push *", effect: "deny" },
    ])
  })

  test("#given V1 tool switches #then disabled tools are denied and enabled ones allowed", () => {
    const { permissions } = toV2AgentFields({ permission: { edit: "allow" }, tools: { write: false, webfetch: true } })

    expect(permissions).toEqual([
      { action: "edit", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "deny" },
      { action: "webfetch", resource: "*", effect: "allow" },
    ])
  })

  test("#given unknown permission values #then they are ignored", () => {
    expect(
      toV2AgentFields({ permission: { edit: "maybe", bash: { ls: 1 } }, tools: { read: "yes" } }).permissions,
    ).toEqual([])
  })

  test("#given sampling settings and provider options #then they are kept for per-request use", () => {
    const { sampling } = toV2AgentFields({
      temperature: 0.1,
      maxTokens: 64000,
      thinking: { type: "enabled", budgetTokens: 32000 },
      options: { store: false },
    })

    expect(sampling).toEqual({
      temperature: 0.1,
      maxTokens: 64000,
      thinking: { type: "enabled", budgetTokens: 32000 },
      store: false,
    })
  })
})
