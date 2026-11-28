import { afterAll, beforeAll, describe, expect, it, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import v1Plugin from "../index"
import { _resetMemCacheForTesting } from "../shared/connected-providers-cache"
import { applyAgentState, type AgentState } from "./agents"
import { computeV1Config, publishModelCatalog } from "./compat/v1-config"
import v2Plugin, { BOOTSTRAP_STAGE, PLUGIN_ID, statusHandler } from "./index"
import { INVENTORY, type Category } from "./parity/inventory"
import { projectV1Config, type ProjectionState } from "./projection"
import type { V1ConfigResult } from "./compat/v1-config"

// A V2 agent editor: `update` creates a missing agent, as `ctx.agent.transform` does on 2.4.x (D-006).
function agentRegistry(state: AgentState): Map<string, Record<string, unknown>> {
  const agents = new Map<string, Record<string, unknown>>()
  const editor = {
    list: () => [...agents.values()],
    get: (id: string) => agents.get(id),
    default: () => {},
    update: (id: string, update: (agent: Record<string, unknown>) => void) => {
      const agent = agents.get(id) ?? { id, name: id, mode: "primary", hidden: false, permissions: [] }
      update(agent)
      agents.set(id, agent)
    },
    remove: (id: string) => void agents.delete(id),
  }
  applyAgentState(editor as never, state)
  return agents
}

// The V2 agents oh-my-openagent registers for a project with every V1 agent available: a catalog with the GPT models
// Hephaestus needs and a Claude Code agent in the project. Real-host evidence: `bun run qa:opencode-v2:agents`.
let project: string
let previousHome: string | undefined
let registered: Map<string, Record<string, unknown>>
let v1Agents: Map<string, Record<string, unknown>>

// A second project that sets every config-slice key in its `[opencode]` block, with OpenGateway's key in the
// environment. Real-host evidence: `bun run qa:opencode-v2:config`.
const CONFIGURED = {
  $schema: "https://raw.githubusercontent.com/code-yeongyu/oh-my-openagent/dev/assets/omo.schema.json",
  _migrations: ["2026-07-opencode-config-unification"],
  agent_order: ["oracle", "librarian"],
  agents: {
    sisyphus: { prompt_append: "OMO-V2-PARITY-APPEND" },
    oracle: { model: "openai/gpt-6-sol", fallback_models: ["opencode/big-pickle"] },
  },
  default_mode: { ultrawork: true },
  disabled_agents: ["momus"],
  disabled_hooks: ["think-mode"],
  disabled_providers: ["openai"],
  disabled_tools: ["look_at"],
  experimental: { task_system: true },
  i18n: { locale: "ko" },
  model_capabilities: { enabled: false },
  sisyphus: { tasks: { claude_code_compat: true } },
  sisyphus_agent: { planner_enabled: false, default_builder_enabled: true },
}
let configured: V1ConfigResult
let configuredProjection: ProjectionState

beforeAll(async () => {
  project = mkdtempSync(join(tmpdir(), "omo-v2-parity-"))
  // Other test files share this process's home and may leave a user config in it.
  previousHome = process.env.HOME
  process.env.HOME = join(project, ".test-home")
  mkdirSync(join(project, ".claude", "agents"), { recursive: true })
  writeFileSync(
    join(project, ".claude", "agents", "reviewer.md"),
    "---\nname: reviewer\ndescription: Reviews\n---\nReview.\n",
  )
  _resetMemCacheForTesting()
  await publishModelCatalog([
    { id: "opencode", models: { "big-pickle": { id: "big-pickle" } } },
    { id: "openai", models: { "gpt-6-sol": { id: "gpt-6-sol" }, "gpt-5.6-sol": { id: "gpt-5.6-sol" } } },
  ])
  const v1 = await computeV1Config({ directory: project, model: "opencode/big-pickle" })
  v1Agents = v1.agents
  registered = agentRegistry(projectV1Config(v1).agents)

  const configuredProject = join(project, "configured")
  mkdirSync(join(configuredProject, ".omo"), { recursive: true })
  writeFileSync(
    join(configuredProject, "custom-reviewer.md"),
    "---\nname: custom-reviewer\ndescription: Custom\n---\nReview.\n",
  )
  writeFileSync(
    join(configuredProject, ".omo", "omo.jsonc"),
    JSON.stringify({
      "[opencode]": { ...CONFIGURED, agent_definitions: [join(configuredProject, "custom-reviewer.md")] },
    }),
  )
  const previousKey = process.env.OPENGATEWAY_API_KEY
  process.env.OPENGATEWAY_API_KEY = "og-parity-placeholder"
  try {
    configured = await computeV1Config({ directory: configuredProject, model: "opencode/big-pickle" })
    configuredProjection = projectV1Config(configured)
  } finally {
    if (previousKey === undefined) delete process.env.OPENGATEWAY_API_KEY
    else process.env.OPENGATEWAY_API_KEY = previousKey
  }
})

afterAll(() => {
  process.env.HOME = previousHome
  rmSync(project, { recursive: true, force: true })
  _resetMemCacheForTesting()
})

// The behavior test for each passing row, keyed `<category>: <surface>`.
const agentRow = (id: string) => () => {
  const agent = registered.get(id)
  expect(agent).toBeDefined()
  expect(agent?.system).toBe(v1Agents.get(id)?.prompt)
}

// A config key loads exactly as V1 loads it.
const loaded = (key: keyof typeof CONFIGURED) => () => {
  expect(configured.pluginConfig[key as keyof typeof configured.pluginConfig]).toMatchObject(
    CONFIGURED[key] as Record<string, unknown>,
  )
}
const configuredIds = () => [...configuredProjection.agents.agents.keys()]

const PROOFS: Record<string, () => void> = {
  ...Object.fromEntries(Object.keys(INVENTORY.agents).map((id) => [`agents: ${id}`, agentRow(id)])),
  "features: claude-code-agent-loader": () => {
    expect(registered.get("reviewer")).toMatchObject({ description: expect.stringContaining("Reviews") })
  },
  "hook points: config": () => {
    expect(configuredProjection.agents.globalRules).toContainEqual({
      action: "subagent",
      resource: "*",
      effect: "deny",
    })
    expect(configuredProjection.agents.agents.get("sisyphus")?.permissions).toContainEqual({
      action: "subagent",
      resource: "*",
      effect: "allow",
    })
  },
  "features: opengateway-provider": () => {
    const gateway = configuredProjection.providers.find((provider) => provider.info.id === "opengateway")
    expect(gateway?.info.settings).toMatchObject({ apiKey: "og-parity-placeholder" })
    expect(gateway?.models.length).toBeGreaterThan(0)
  },
  "config keys: $schema": () => expect(configured.pluginConfig.$schema).toBe(CONFIGURED.$schema),
  "config keys: _migrations": loaded("_migrations"),
  "config keys: agent_definitions": () => expect(configuredIds()).toContain("custom-reviewer"),
  "config keys: agent_order": () =>
    expect(configuredIds().indexOf("oracle")).toBeLessThan(configuredIds().indexOf("librarian")),
  "config keys: agents": () =>
    expect(configuredProjection.agents.agents.get("sisyphus")?.system).toContain("OMO-V2-PARITY-APPEND"),
  "config keys: default_mode": loaded("default_mode"),
  "config keys: disabled_agents": () => expect(configuredIds()).not.toContain("momus"),
  "config keys: disabled_hooks": loaded("disabled_hooks"),
  "config keys: disabled_providers": () =>
    expect(configuredProjection.agents.agents.get("oracle")?.model).toEqual({
      providerID: "opencode",
      id: "big-pickle",
    }),
  "config keys: disabled_tools": loaded("disabled_tools"),
  "config keys: experimental": loaded("experimental"),
  "config keys: i18n": loaded("i18n"),
  "config keys: model_capabilities": loaded("model_capabilities"),
  "config keys: sisyphus": loaded("sisyphus"),
  "config keys: sisyphus_agent": () => {
    expect(configuredIds()).not.toContain("prometheus")
    expect(configuredIds()).toContain("OpenCode-Builder")
  },
}

describe("OpenCode V2 parity matrix", () => {
  it("keeps the V1 server entry available", () => {
    // given
    const server = v1Plugin.server

    // when
    const serverType = typeof server

    // then
    expect(serverType).toBe("function")
  })

  it("exposes the V2 id and setup entry", () => {
    // given
    const definition = v2Plugin

    // when
    const id = definition.id
    const setupType = typeof definition.setup

    // then
    expect(id).toBe(PLUGIN_ID)
    expect(setupType).toBe("function")
  })

  it("returns the bootstrap status response", async () => {
    // given
    const expected = { ok: true, stage: BOOTSTRAP_STAGE, plugin: PLUGIN_ID }

    // when
    const result = await statusHandler()

    // then
    expect(result).toEqual(expected)
  })

  it("gives every out-of-scope row a reason", () => {
    const unexplained = Object.entries(INVENTORY).flatMap(([category, rows]) =>
      Object.entries(rows as Record<string, { status: string; reason?: string }>)
        .filter(([, row]) => row.status === "out-of-scope" && !row.reason)
        .map(([surface]) => `${category}: ${surface}`),
    )
    expect(unexplained).toEqual([])
  })

  it("has a behavior test for every passing row, and every behavior test names a passing row", () => {
    const passing = Object.entries(INVENTORY).flatMap(([category, rows]) =>
      Object.entries(rows)
        .filter(([, row]) => row.status === "passing")
        .map(([surface]) => `${category}: ${surface}`),
    )

    expect([...passing].sort()).toEqual(Object.keys(PROOFS).sort())
  })

  // One row per V1 surface: a behavior test once its slice flips it to passing, a todo until then.
  for (const [category, rows] of Object.entries(INVENTORY) as [
    Category,
    Record<string, { slice: string; status: string; reason?: string }>,
  ][]) {
    for (const [surface, row] of Object.entries(rows)) {
      const name = `${row.slice} / ${category}: ${surface}`
      const proof = PROOFS[`${category}: ${surface}`]
      if (row.status === "passing" && proof !== undefined) test(name, proof)
      else if (row.status === "out-of-scope") test.skip(`${name} (out of scope: ${row.reason})`, () => {})
      else test.todo(name)
    }
  }
})
