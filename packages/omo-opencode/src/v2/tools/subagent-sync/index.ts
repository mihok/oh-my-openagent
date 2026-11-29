import type { Context } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { ModelCatalog } from "../../delegation/categories/resolve"
import type { CategoriesConfig } from "../../delegation/categories/types"
import { delegatedPermissions } from "../../delegation/permissions"
import { isPlanFamily, type ServedAgent } from "../../delegation/subagents"
import { waitForIdle } from "../../delegation/wait"
import { DEFAULT_TASK_CLEANUP_DELAY_MS, SESSION_METADATA_KEY } from "../../managers/background/limits"
import type { BackgroundManager } from "../../managers/background/manager"
import { formatDuration } from "../../managers/background/output"
import type { OmoTool } from "../index"
import { fetchSyncResult, lastAssistantError } from "../task/format"

/** The config and catalog `subagent_sync` reads. */
export type SubagentSyncSettings = {
  categories: CategoriesConfig
  catalog: ModelCatalog
  syncPollTimeoutMs?: number
  taskCleanupDelayMs?: number
}

const SYNC_INACTIVITY_MS = 30 * 60 * 1000
// OpenCode's own `subagent` opens a new child's prompt with this line.
const SUBAGENT_PREAMBLE = "You are a subagent spawned by another session."

const SUBAGENT_SYNC_DESCRIPTION = `Runs an agent in a child session and waits for its answer, which this call returns.

Use it only when the result gates your very next step; otherwise use the subagent tool, which runs the child in the background and keeps you working. New child sessions start with fresh context, so include all relevant context and instructions when you don't pass a sessionID. Pass a sessionID this tool returned to continue that child conversation and wait again.`

const input = z.object({
  agent: z.string().describe("The agent to run: a subagent, or a task category such as quick, deep-low, or writing."),
  description: z.string().describe("A short 3-5 word label for the task, displayed to the user"),
  prompt: z.string().describe("The task for the agent to perform"),
  model: z
    .string()
    .optional()
    .describe(
      'NEVER set this unless the user explicitly asks for a particular model or variant. Written as "providerID/modelID" or "providerID/modelID#variant".',
    ),
  sessionID: z.string().optional().describe("Continue a child session this tool returned. Omit to start a new one."),
})

type Model = { providerID: string; id: string; variant?: string }

const result = (content: string, metadata?: Record<string, unknown>) => (metadata ? { content, metadata } : { content })
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const escape = (value: string) => value.replaceAll('"', "'")

function parseModel(value: string, catalog: ModelCatalog): Model | { error: string } {
  const match = /^([^/#\s]+)\/([^#\s]+)(?:#([^\s]+))?$/.exec(value.trim())
  if (!match) return { error: `Invalid model "${value}". Use "providerID/modelID" or "providerID/modelID#variant".` }
  const [, providerID = "", id = "", variant] = match
  if (!catalog.available.has(`${providerID}/${id}`)) {
    return { error: `Model "${providerID}/${id}" is not available. Use the models tool to see what is available.` }
  }
  if (variant !== undefined) {
    const variants = catalog.variants(`${providerID}/${id}`) ?? []
    if (!variants.includes(variant)) {
      return {
        error:
          variants.length === 0
            ? `Model "${providerID}/${id}" has no variants. Omit the variant.`
            : `Variant "${variant}" is not available for "${providerID}/${id}". Available: ${variants.join(", ")}.`,
      }
    }
  }
  return { providerID, id, ...(variant ? { variant } : {}) }
}

// V1 runs a model it treats as unstable under watch: a category marked `is_unstable_agent`, or a Gemini or MiniMax model.
function isUnstable(agentID: string, model: Model | undefined, categories: CategoriesConfig): boolean {
  const marked = categories[agentID]?.is_unstable_agent
  if (marked !== undefined) return marked
  const name = model ? `${model.providerID}/${model.id}`.toLowerCase() : ""
  return name.includes("gemini") || name.includes("minimax")
}

type Deps = {
  ctx: Pick<Context, "session" | "agent" | "permission">
  manager: BackgroundManager
  settings: () => SubagentSyncSettings
}

/**
 * `subagent_sync`: OpenCode 2's `subagent`, waited on (D-032). It takes `subagent`'s arguments, checks the same
 * `subagent` permission for the agent, and returns the child's answer instead of a background notice. The child is not
 * linked to the caller, so OpenCode does not report it a second time (D-030); oh-my-openagent records the caller in its
 * metadata, which the spawn limits and a later `sessionID` follow-up read.
 */
export function createSubagentSyncTool({ ctx, manager, settings }: Deps): OmoTool {
  const removals = new Map<string, ReturnType<typeof setTimeout>>()

  // V1 deletes a finished sync child after `taskCleanupDelayMs`; a follow-up restarts the clock.
  const scheduleRemoval = (sessionID: string) => {
    const existing = removals.get(sessionID)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      removals.delete(sessionID)
      void ctx.session.remove({ sessionID } as never).catch(() => undefined)
    }, settings().taskCleanupDelayMs ?? DEFAULT_TASK_CLEANUP_DELAY_MS)
    timer.unref?.()
    removals.set(sessionID, timer)
  }

  return {
    name: "subagent_sync",
    description: SUBAGENT_SYNC_DESCRIPTION,
    input,
    options: { permission: "subagent" },
    execute: async (raw: unknown, context: ToolContext) => {
      const args = input.parse(raw)
      const current = settings()
      const agents = ((await ctx.agent.list()) as unknown as { data: ServedAgent[] }).data
      const agent = agents.find((candidate) => candidate.id === args.agent)
      if (!agent) return result(`Unknown agent: ${args.agent}`)
      if (agent.mode === "primary") return result(`Agent ${args.agent} cannot run as a subagent`)
      try {
        await ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          action: "subagent",
          resources: [agent.id],
          save: [agent.id],
          source: { type: "tool", messageID: context.messageID, id: context.id },
        } as never)
      } catch (error) {
        return result(
          `Subagent denied: ${agent.id}${error instanceof Error && error.message ? ` (${error.message})` : ""}`,
        )
      }
      const requested = args.model === undefined ? undefined : parseModel(args.model, current.catalog)
      if (requested && "error" in requested) return result(requested.error)

      let sessionID: string
      let release: (() => void) | undefined
      let anchor = 0
      const startTime = new Date()
      if (args.sessionID) {
        const existing = (await ctx.session.get({ sessionID: args.sessionID } as never).catch(() => undefined)) as
          | {
              id: string
              parentID?: string
              agent?: string
              metadata?: Record<string, { parentSessionID?: string } | undefined>
            }
          | undefined
        if (!existing) return result(`Subagent session not found: ${args.sessionID}`)
        const parent = existing.parentID ?? existing.metadata?.[SESSION_METADATA_KEY]?.parentSessionID
        if (parent !== context.sessionID) return result(`Session ${existing.id} is not a child of the current session`)
        sessionID = existing.id
        const pending = removals.get(sessionID)
        if (pending) clearTimeout(pending)
        removals.delete(sessionID)
        if (existing.agent !== agent.id) await ctx.session.switchAgent({ sessionID, agent: agent.id } as never)
        if (requested) await ctx.session.switchModel({ sessionID, model: requested } as never)
        anchor = ((await ctx.session.context({ sessionID } as never)) as unknown as unknown[]).length
      } else {
        try {
          const reservation = await manager.reserveSpawn(context.sessionID)
          release = reservation.release
          const parent = (await ctx.session.get({ sessionID: context.sessionID } as never).catch(() => undefined)) as
            { location?: { directory?: string } } | undefined
          const model = requested ?? agent.model
          const created = (await ctx.session.create({
            title: args.description,
            agent: agent.id,
            ...(model ? { model } : {}),
            ...(parent?.location?.directory ? { location: { directory: parent.location.directory } } : {}),
            permissions: delegatedPermissions(agent.id, { allowTask: isPlanFamily(agent.id) }),
            metadata: { [SESSION_METADATA_KEY]: { parentSessionID: context.sessionID } },
          } as never)) as unknown as { id?: string }
          if (!created?.id) throw new Error("Failed to create session: missing session data")
          sessionID = created.id
        } catch (error) {
          release?.()
          return result(messageOf(error))
        }
      }

      const model = requested ?? agent.model
      const unstable = isUnstable(agent.id, model, current.categories)
      const windowMs = current.syncPollTimeoutMs ?? SYNC_INACTIVITY_MS
      const header = (state: string) =>
        `<subagent-result sessionID="${sessionID}" agent="${agent.id}" state="${state}" description="${escape(args.description)}">`
      try {
        try {
          await ctx.session.prompt({
            sessionID,
            text: args.sessionID ? args.prompt : `${SUBAGENT_PREAMBLE}\n${args.prompt}`,
            metadata: { [SESSION_METADATA_KEY]: { internal: true } },
          } as never)
        } catch (error) {
          return result(`${header("error")}\nFailed to prompt subagent: ${messageOf(error)}\n</subagent-result>`, {
            sessionID,
          })
        }
        const outcome = await waitForIdle(ctx.session, sessionID, context.signal, windowMs)
        if (outcome === "aborted") {
          await ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
          return result(`${header("cancelled")}\nSubagent cancelled\n</subagent-result>`, { sessionID })
        }
        if (outcome === "timeout") {
          await ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
          const timedOut = `Poll inactivity timeout reached after ${windowMs}ms without active OpenCode status for session ${sessionID}`
          if (unstable) {
            return result(
              `SUPERVISED TASK TIMED OUT

Task did not reach a stable completion signal within the monitored timeout budget.
Timeout budget: ${windowMs}ms

Duration: ${formatDuration(startTime)}
Agent: ${agent.id}
Model: ${model ? `${model.providerID}/${model.id}` : "(agent default)"}

The task session may still contain partial results.

${header("error")}\n${timedOut}\n</subagent-result>`,
              { sessionID },
            )
          }
          return result(`${header("error")}\n${timedOut}\n</subagent-result>`, { sessionID })
        }
        const history = (await ctx.session.context({ sessionID } as never)) as unknown as Array<Record<string, unknown>>
        const failure = lastAssistantError(history.slice(anchor))
        if (failure) {
          if (unstable) {
            return result(
              `SUPERVISED TASK FAILED (error)

Task failed while running in monitored mode.
Error: ${failure}

Duration: ${formatDuration(startTime)}
Agent: ${agent.id}
Model: ${model ? `${model.providerID}/${model.id}` : "(agent default)"}

The task session may contain partial results.

${header("error")}\n${failure}\n</subagent-result>`,
              { sessionID },
            )
          }
          return result(`${header("error")}\n${failure}\n</subagent-result>`, { sessionID })
        }
        const fetched = fetchSyncResult(history, sessionID, args.sessionID ? { anchor } : {})
        const text = fetched.ok ? fetched.text : "Subagent completed without a text response."
        const block = `${header("completed")}\n${text}\n</subagent-result>`
        if (unstable) {
          return result(
            `SUPERVISED TASK COMPLETED SUCCESSFULLY

IMPORTANT: This model (${model ? `${model.providerID}/${model.id}` : agent.id}) is marked as unstable/experimental and was monitored while it ran.

Duration: ${formatDuration(startTime)}
Agent: ${agent.id}

MONITORING INSTRUCTIONS:
- The task was monitored and completed successfully
- If you observe this agent behaving erratically in future calls, actively monitor its progress
- Do NOT retry automatically if you see this message - the task already succeeded

---

RESULT:

${block}`,
            { sessionID },
          )
        }
        return result(block, { sessionID, agent: agent.id })
      } finally {
        // Settled before returning, so a late interrupt cannot end a follow-up the caller starts next.
        await ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
        scheduleRemoval(sessionID)
        release?.()
      }
    },
  }
}
