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
import { filterDisabledTools } from "../shared/disabled-tools"
import { trimToolsToCap } from "../plugin/tool-registry-trimming"
import {
  formatSearchResults as v1FormatSearchResults,
  formatSessionInfo as v1FormatSessionInfo,
  formatSessionMessages as v1FormatSessionMessages,
} from "../tools/session-manager/session-formatter"
import { applyToolState } from "./tools"
import {
  ALLOWED_AGENTS as V1_ALLOWED_AGENTS,
  CALL_OMO_AGENT_DESCRIPTION as V1_CALL_OMO_AGENT_DESCRIPTION,
} from "../tools/call-omo-agent/constants"
import { formatTaskStatus as v1FormatTaskStatus } from "../tools/background-task/task-status-format"
import { fakeHost, settle, toolContext as backgroundToolContext } from "./managers/background/fake-host.test-helpers"
import { BackgroundManager } from "./managers/background/manager"
import { createBackgroundTools } from "./tools/background"
import { createCallOmoAgent } from "./tools/call-omo-agent"
import { createDelegateTaskPresentation } from "../tools/delegate-task/tool-description"
import { resolveCategoryExecution as v1ResolveCategory } from "../tools/delegate-task/category-resolver"
import { resolveCategoryExecution } from "./delegation/categories/resolve"
import { createTaskPresentation } from "./tools/task/description"
import { createSessionTools } from "./tools/session"
import { assistant, fakeSessions, toolContext, user } from "./tools/session/fake-sessions.test-helpers"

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

// Session tools over one recorded OpenCode 2 session, against V1's formatter on the same conversation. Real-host
// evidence: `bun run qa:opencode-v2:session-tools`.
const SESSION_T0 = Date.UTC(2026, 10, 20, 10, 30)
const sessionTool = async (name: string, input: Record<string, unknown>) => {
  const { ctx } = fakeSessions([
    {
      id: "ses_parity",
      updated: SESSION_T0 + 1000,
      entries: [
        user("msg_1", SESSION_T0, "Where is the parity marker?"),
        assistant("msg_2", SESSION_T0 + 1000, "oracle", [{ type: "text", text: "The parity marker is here." }]),
      ],
    },
  ])
  const tool = createSessionTools(ctx).find((candidate) => candidate.name === name)
  return String((await tool?.execute(input as never, toolContext()))?.content)
}
const parityMessages = [
  {
    id: "msg_1",
    role: "user" as const,
    time: { created: SESSION_T0 },
    parts: [{ id: "", type: "text", text: "Where is the parity marker?" }],
  },
  {
    id: "msg_2",
    role: "assistant" as const,
    agent: "oracle",
    time: { created: SESSION_T0 + 1000 },
    parts: [{ id: "", type: "text", text: "The parity marker is here." }],
  },
]

// Background tasks over a fake OpenCode 2 session domain that behaves as the host does in
// `bun run qa:opencode-v2:background` (the real-host evidence).
async function withBackground<T>(
  run: (setup: { host: ReturnType<typeof fakeHost>; manager: BackgroundManager }) => Promise<T>,
): Promise<T> {
  const host = fakeHost()
  host.add({ id: "ses_parent" })
  const manager = new BackgroundManager({
    session: host.session,
    events: host.events,
    settings: () => ({ defaultConcurrency: 1 }),
    log: () => {},
  })
  manager.start()
  try {
    return await run({ host, manager })
  } finally {
    await manager.dispose()
  }
}
const runTool = async (
  tool: { execute: (input: never, context: never) => Promise<{ content?: unknown }> } | undefined,
  input: unknown,
) => String((await tool?.execute(input as never, backgroundToolContext() as never))?.content)

const PROOFS: Record<string, () => void | Promise<void>> = {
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
  "hook points: tool": () => {
    const names = ["task", "session_list", "session_read", "session_search", "session_info", "look_at", "skill"]
    const selection = { disabled: ["session_info"], maxTools: 4 }
    const v1 = filterDisabledTools(Object.fromEntries(names.map((name) => [name, {}])) as never, selection.disabled)
    trimToolsToCap(v1, selection.maxTools)
    const added: Array<{ name: string; options?: { codemode?: boolean } }> = []
    applyToolState(
      { add: (tool: (typeof added)[number]) => void added.push(tool) } as never,
      names.map((name) => ({ name })) as never,
      selection,
    )

    expect(added.map((tool) => tool.name)).toEqual(Object.keys(v1))
    expect(added.every((tool) => tool.options?.codemode === false)).toBe(true)
  },
  "tools: session_read": async () =>
    expect(await sessionTool("session_read", { session_id: "ses_parity" })).toBe(
      v1FormatSessionMessages(parityMessages),
    ),
  "tools: session_info": async () =>
    expect(await sessionTool("session_info", { session_id: "ses_parity" })).toBe(
      v1FormatSessionInfo({
        id: "ses_parity",
        message_count: 2,
        first_message: new Date(SESSION_T0),
        last_message: new Date(SESSION_T0 + 1000),
        agents_used: ["oracle"],
        has_todos: false,
        has_transcript: false,
        todos: [],
        transcript_entries: 0,
      }),
    ),
  "tools: session_search": async () =>
    expect(await sessionTool("session_search", { query: "PARITY MARKER" })).toBe(
      v1FormatSearchResults([
        {
          session_id: "ses_parity",
          message_id: "msg_2",
          role: "assistant",
          excerpt: "The parity marker is here.",
          match_count: 1,
          timestamp: SESSION_T0 + 1000,
        },
        {
          session_id: "ses_parity",
          message_id: "msg_1",
          role: "user",
          excerpt: "Where is the parity marker?",
          match_count: 1,
          timestamp: SESSION_T0,
        },
      ]),
    ),
  "tools: session_list": async () =>
    expect((await sessionTool("session_list", {})).split("\n")).toEqual([
      "| Session ID | Messages | First      | Last       | Agents |",
      "|------------|----------|------------|------------|--------|",
      "| ses_parity | 2        | 2026-11-20 | 2026-11-20 | oracle |",
    ]),
  "tools: call_omo_agent": () =>
    withBackground(async ({ host, manager }) => {
      const tool = createCallOmoAgent({ session: host.session }, manager, () => ({
        agents: {},
        categories: {},
        disabledAgents: [],
      }))
      expect(tool.description).toBe(
        V1_CALL_OMO_AGENT_DESCRIPTION.replace(
          "{agents}",
          V1_ALLOWED_AGENTS.map((name) => `- ${name}: Specialized agent for ${name} tasks`).join("\n"),
        ),
      )
      const running = runTool(tool, {
        description: "d",
        prompt: "p",
        subagent_type: "explore",
        run_in_background: false,
      })
      await settle(() => (host.created()[0]?.prompts.length ?? 0) === 1)
      const child = host.created()[0]?.id as string
      host.reply(child, "explored")
      expect(await running).toBe(`explored\n\n<task_metadata>\nsession_id: ${child}\n</task_metadata>`)
    }),
  "tools: background_output": () =>
    withBackground(async ({ host, manager }) => {
      const task = await manager.launch({
        description: "d",
        prompt: "p",
        agent: "explore",
        parentSessionId: "ses_parent",
      })
      await settle(() => manager.getTask(task.id)?.status === "running")
      const output = createBackgroundTools({ session: host.session }, manager).find(
        (tool) => tool.name === "background_output",
      )
      expect(await runTool(output, { task_id: task.id })).toBe(v1FormatTaskStatus(manager.getTask(task.id) as never))
    }),
  "tools: background_cancel": () =>
    withBackground(async ({ host, manager }) => {
      const task = await manager.launch({
        description: "d",
        prompt: "p",
        agent: "explore",
        parentSessionId: "ses_parent",
      })
      await settle(() => manager.getTask(task.id)?.status === "running")
      const cancel = createBackgroundTools({ session: host.session }, manager).find(
        (tool) => tool.name === "background_cancel",
      )
      expect(await runTool(cancel, { taskId: task.id })).toBe(
        `Task cancelled successfully\n\nTask ID: ${task.id}\nDescription: d\nSession ID: ${manager.getTask(task.id)?.sessionId}\nStatus: cancelled`,
      )
      expect(host.interrupted).toHaveLength(1)
    }),
  // `task` describes itself and resolves categories exactly as V1; its runs are proven on the real host by
  // `bun run qa:opencode-v2:task` and in tools/task/index.test.ts.
  "tools: task": () => {
    const userCategories = { research: { model: "opencode/big-pickle", description: "Look things up" } }
    expect(createTaskPresentation(userCategories).description).toBe(
      createDelegateTaskPresentation({ userCategories } as never).description,
    )
  },
  "config keys: categories": async () => {
    const categories = { research: { model: "opencode/big-pickle", prompt_append: "Cite sources." } }
    const v1 = await v1ResolveCategory(
      { category: "research", prompt: "p", description: "d", load_skills: [], run_in_background: false } as never,
      { client: {}, userCategories: categories } as never,
      undefined,
      "opencode/big-pickle",
    )
    const v2 = resolveCategoryExecution({
      category: "research",
      categories,
      catalog: {
        available: new Set(["opencode/big-pickle"]),
        variants: () => undefined,
        systemDefaultModel: "opencode/big-pickle",
      },
    })
    expect(JSON.parse(JSON.stringify(v2))).toEqual(JSON.parse(JSON.stringify(v1)))
    expect(v2.categoryPromptAppend).toBe("Cite sources.")
  },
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
