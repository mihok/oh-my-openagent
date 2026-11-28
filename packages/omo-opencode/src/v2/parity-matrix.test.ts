import { afterAll, beforeAll, describe, expect, it, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import v1Plugin from "../index"
import { _resetMemCacheForTesting } from "../shared/connected-providers-cache"
import { applyAgentState, type AgentState } from "./agents"
import { toV2AgentFields } from "./compat/agent"
import { computeV1Config, publishModelCatalog } from "./compat/v1-config"
import v2Plugin, { BOOTSTRAP_STAGE, PLUGIN_ID, statusHandler } from "./index"
import { INVENTORY, type Category } from "./parity/inventory"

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
  registered = agentRegistry({
    agents: new Map([...v1.agents].map(([id, agent]) => [id, toV2AgentFields(agent)])),
    owned: v1.owned,
    defaultAgent: v1.defaultAgent,
  })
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

const PROOFS: Record<string, () => void> = {
  ...Object.fromEntries(Object.keys(INVENTORY.agents).map((id) => [`agents: ${id}`, agentRow(id)])),
  "features: claude-code-agent-loader": () => {
    expect(registered.get("reviewer")).toMatchObject({ description: expect.stringContaining("Reviews") })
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
    Record<string, { slice: string; status: string }>,
  ][]) {
    for (const [surface, row] of Object.entries(rows)) {
      const name = `${row.slice} / ${category}: ${surface}`
      const proof = PROOFS[`${category}: ${surface}`]
      if (row.status === "passing" && proof !== undefined) test(name, proof)
      else test.todo(name)
    }
  }
})
