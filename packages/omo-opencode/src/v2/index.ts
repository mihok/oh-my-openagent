import * as Plugin from "@opencode/plugin/promise/plugin"
import type { Rpc } from "@opencode/plugin"
import { createHash } from "node:crypto"
import { z } from "zod"
import type { AgentState } from "./agents"
import { BackgroundManager } from "./managers/background/manager"
import { registerProjection, toModelCatalog, type DelegationSettings, type ProjectionRegistration } from "./projection"
import { createBackgroundTools } from "./tools/background"
import { createCallOmoAgent } from "./tools/call-omo-agent"
import { createSessionTools } from "./tools/session"
import { chainForAgentOrCategory, SessionRuntime } from "./delegation/runtime"
import { DelegatedSystemText } from "./delegation/system-hook"
import { createTaskTool, type TaskSettings } from "./tools/task"
import { createSubagentSyncTool } from "./tools/subagent-sync"

export const PLUGIN_ID = "oh-my-openagent"
export const BOOTSTRAP_STAGE = "bootstrap"

const statusOutputSchema = z.object({
  ok: z.boolean(),
  stage: z.string(),
  plugin: z.string(),
})

type StatusOutput = z.infer<typeof statusOutputSchema>

const agentSummarySchema = z.object({
  id: z.string(),
  disabled: z.boolean().optional(),
  name: z.string().optional(),
  mode: z.string().optional(),
  hidden: z.boolean().optional(),
  model: z.string().optional(),
  systemSha256: z.string().optional(),
  permissions: z.number(),
})

const agentsOutputSchema = z.object({
  defaultAgent: z.string().optional(),
  agents: z.array(agentSummarySchema),
})

type AgentsOutput = z.infer<typeof agentsOutputSchema>

const omoRpc = {
  id: "omo",
  methods: {
    status: {
      input: z.object({}),
      output: statusOutputSchema,
    },
    agents: {
      input: z.object({}),
      output: agentsOutputSchema,
    },
  },
  events: {},
} satisfies Rpc.PortableDefinition

export async function statusHandler(): Promise<StatusOutput> {
  return {
    ok: true,
    stage: BOOTSTRAP_STAGE,
    plugin: PLUGIN_ID,
  }
}

// What the host registered, so a real-host check can compare it with what OpenCode serves.
function summarizeAgents(state: AgentState | undefined): AgentsOutput {
  if (state === undefined) return { agents: [] }
  // The RPC encoder rejects keys holding `undefined`, so absent fields are left out.
  const defined = <T extends Record<string, unknown>>(value: T): T =>
    Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T
  return defined({
    defaultAgent: state.defaultAgent,
    agents: [...state.agents].map(([id, fields]) =>
      defined({
        id,
        disabled: fields.disabled,
        name: fields.name,
        mode: fields.mode,
        hidden: fields.hidden,
        model: fields.model ? `${fields.model.providerID}/${fields.model.id}` : undefined,
        systemSha256: fields.system ? createHash("sha256").update(fields.system).digest("hex") : undefined,
        permissions: fields.permissions.length,
      }),
    ),
  })
}

type Cleanup = () => Promise<void> | void

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(context): Promise<Cleanup> {
    const cleanups: Cleanup[] = []
    let agentState: (() => AgentState) | undefined
    let projection: ProjectionRegistration | undefined
    const delegation = (): DelegationSettings =>
      projection?.state().delegation ?? {
        background: {},
        agents: {},
        categories: {},
        disabledAgents: [],
        disabledSkills: [],
        teamModeEnabled: false,
        catalog: { available: [], variants: {} },
      }
    const taskSettings = (): TaskSettings => {
      const current = delegation()
      return {
        categories: current.categories,
        agents: current.agents,
        ...(current.sisyphusAgent ? { sisyphusAgent: current.sisyphusAgent } : {}),
        catalog: toModelCatalog(current.catalog),
        skills: {
          directory: context.location.directory,
          ...(current.browserProvider ? { browserProvider: current.browserProvider } : {}),
          disabledSkills: new Set(current.disabledSkills),
          teamModeEnabled: current.teamModeEnabled,
          ...(current.gitMaster ? { gitMasterConfig: current.gitMaster as never } : {}),
        },
        ...(current.background.syncPollTimeoutMs ? { syncPollTimeoutMs: current.background.syncPollTimeoutMs } : {}),
        ...(current.background.taskCleanupDelayMs ? { taskCleanupDelayMs: current.background.taskCleanupDelayMs } : {}),
      }
    }
    const system = new DelegatedSystemText()
    const systemHook = await system.register(context)
    cleanups.push(() => systemHook.dispose())
    const runtime = await new SessionRuntime(context, () => ({
      background: delegation().background,
      chainFor: chainForAgentOrCategory,
    })).start()
    cleanups.push(runtime.dispose)
    const background = new BackgroundManager({
      session: context.session,
      events: context.event,
      settings: () => delegation().background,
    })
    background.start()
    cleanups.push(() => background.dispose())
    const tools = [
      ...createSessionTools(context),
      ...createBackgroundTools(context, background),
      createCallOmoAgent(context, background, delegation),
      createTaskTool({ ctx: context, manager: background, system, settings: taskSettings }),
      createSubagentSyncTool({ ctx: context, manager: background, settings: taskSettings }),
    ]
    try {
      projection = await registerProjection(context, undefined, tools)
      const registered = projection
      agentState = () => registered.state().agents
      cleanups.push(registered.dispose)
    } catch (error) {
      console.error("[oh-my-openagent/v2] config projection failed", error)
    }
    const rpc = await context.rpc.register(omoRpc, {
      status: statusHandler,
      agents: async () => summarizeAgents(agentState?.()),
    })
    cleanups.push(() => rpc.dispose())

    return async (): Promise<void> => {
      for (const cleanup of cleanups.reverse()) {
        try {
          await cleanup()
        } catch (error) {
          console.error("[oh-my-openagent/v2] cleanup failed", error)
        }
      }
    }
  },
})
