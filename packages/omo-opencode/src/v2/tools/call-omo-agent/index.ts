import type { Context } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { SESSION_METADATA_KEY } from "../../managers/background/limits"
import { childSessionTitle, type BackgroundManager, type ModelRef } from "../../managers/background/manager"
import { consumeNewMessages, toOutputMessages } from "../../managers/background/output"
import type { OmoTool } from "../index"
import { CALL_OMO_AGENT_DESCRIPTION, WAIT_FOR_NOTIFICATION } from "../background/descriptions"

const ALLOWED_AGENTS = ["explore", "librarian"] as const

/** The config keys `call_omo_agent` reads. */
export type CallOmoAgentSettings = {
  agents: Record<string, { model?: string; variant?: string; category?: string } | undefined>
  categories: Record<string, { model?: string; variant?: string } | undefined>
  disabledAgents: readonly string[]
}

const SYNC_TIMEOUT_MS = 5 * 60 * 1000
const SESSION_WAIT_MS = 30_000
const SESSION_POLL_MS = 50

const input = z.object({
  description: z.string().describe("A short (3-5 words) description of the task"),
  prompt: z.string().describe("The task for the agent to perform"),
  subagent_type: z.string().describe("The agent to invoke. Only explore and librarian are allowed."),
  run_in_background: z
    .boolean()
    .describe(
      "REQUIRED. true: run asynchronously (use background_output to get results), false: run synchronously and wait for completion",
    ),
  session_id: z.string().optional().describe("Existing Task session to continue"),
})

const INVISIBLE = /[\u200B-\u200D\uFEFF\u2060]/g
const result = (content: string, metadata?: Record<string, unknown>) => (metadata ? { content, metadata } : { content })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const metadataBlock = (sessionID: string) => `\n\n<task_metadata>\nsession_id: ${sessionID}\n</task_metadata>`
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

function parseModel(value: string | undefined, variant: string | undefined): ModelRef | undefined {
  if (!value) return undefined
  const slash = value.indexOf("/")
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { providerID: value.slice(0, slash), id: value.slice(slash + 1), ...(variant ? { variant } : {}) }
}

/**
 * The model a user configured for the agent, directly or through its category, as V1 resolves it. Without one the child
 * runs on the agent's own model, which the config projection already resolved from V1's fallback chain against the
 * available models; V1 instead sent the chain's first entry unchecked and relied on its fallback hook (D-030).
 */
export function resolveCallOmoAgentModel(agent: string, settings: CallOmoAgentSettings): ModelRef | undefined {
  const override =
    settings.agents[agent] ?? Object.entries(settings.agents).find(([key]) => key.toLowerCase() === agent)?.[1]
  if (override?.model) return parseModel(override.model, override.variant)
  const category = override?.category ? settings.categories[override.category] : undefined
  return parseModel(category?.model, override?.variant ?? category?.variant)
}

/** V1's `call_omo_agent`: explore or librarian, in the background or waited on. */
export function createCallOmoAgent(
  ctx: Pick<Context, "session">,
  manager: BackgroundManager,
  settings: () => CallOmoAgentSettings,
): OmoTool {
  const description = CALL_OMO_AGENT_DESCRIPTION.replace(
    "{agents}",
    ALLOWED_AGENTS.map((agent) => `- ${agent}: Specialized agent for ${agent} tasks`).join("\n"),
  )

  const runBackground = async (
    args: z.infer<typeof input>,
    agent: string,
    model: ModelRef | undefined,
    context: ToolContext,
  ) => {
    try {
      const task = await manager.launch({
        description: args.description,
        prompt: args.prompt,
        agent,
        parentSessionId: context.sessionID,
        ...(model ? { model } : {}),
      })
      const deadline = Date.now() + SESSION_WAIT_MS
      let current = manager.getTask(task.id) ?? task
      while (!current.sessionId && Date.now() < deadline && !context.signal.aborted) {
        if (current.status === "error" || current.status === "cancelled" || current.status === "interrupt") {
          return result(`Task failed to start (status: ${current.status}).\n\nTask ID: ${task.id}`)
        }
        await sleep(SESSION_POLL_MS)
        current = manager.getTask(task.id) ?? current
      }
      return result(
        `Background agent task launched successfully.

Task ID: ${task.id}
Session ID: ${current.sessionId ?? "pending"}
Description: ${task.description}
Agent: ${task.agent} (subagent)
Status: ${task.status}

${WAIT_FOR_NOTIFICATION}`,
        { sessionId: current.sessionId ?? "pending" },
      )
    } catch (error) {
      return result(`Failed to launch background agent task: ${messageOf(error)}`)
    }
  }

  const runSync = async (
    args: z.infer<typeof input>,
    agent: string,
    model: ModelRef | undefined,
    context: ToolContext,
  ) => {
    let sessionID: string
    let created = false
    let release: (() => void) | undefined
    if (args.session_id) {
      try {
        await ctx.session.get({ sessionID: args.session_id } as never)
      } catch (error) {
        throw new Error(`Failed to get existing session: ${messageOf(error)}`)
      }
      sessionID = args.session_id
    } else {
      try {
        const reservation = await manager.reserveSpawn(context.sessionID)
        release = reservation.release
        const parent = (await ctx.session.get({ sessionID: context.sessionID } as never).catch(() => undefined)) as
          { location?: { directory?: string } } | undefined
        // Unlinked, so OpenCode does not report the result to the parent a second time (D-030).
        const session = (await ctx.session.create({
          title: childSessionTitle(args.description, args.subagent_type),
          agent,
          ...(model ? { model } : {}),
          ...(parent?.location?.directory ? { location: { directory: parent.location.directory } } : {}),
          metadata: { [SESSION_METADATA_KEY]: { parentSessionID: context.sessionID } },
        } as never)) as unknown as { id?: string }
        if (!session?.id) throw new Error("Failed to create session: missing session data")
        sessionID = session.id
        created = true
      } catch (error) {
        release?.()
        const message = messageOf(error)
        if (/unauthorized/i.test(message)) {
          return result(`Error: Failed to create session (Unauthorized). This may be due to:
1. OAuth token restrictions (e.g., Claude Code credentials are restricted to Claude Code only)
2. Provider authentication issues
3. Session permission inheritance problems

Try using a different provider or API key authentication.

Original error: ${message}`)
        }
        return result(`Error: ${message}`)
      }
    }
    const metadata = { sessionId: sessionID }
    try {
      try {
        await ctx.session.prompt({
          sessionID,
          text: args.prompt,
          metadata: { [SESSION_METADATA_KEY]: { internal: true } },
        } as never)
      } catch (error) {
        const message = messageOf(error)
        const text =
          message.includes("agent.name") || message.includes("undefined")
            ? `Error: Agent "${agent}" not found. Make sure the agent is registered in your opencode.json or provided by a plugin.`
            : `Error: Failed to send prompt: ${message}`
        return result(text + metadataBlock(sessionID), metadata)
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined
      try {
        await Promise.race([
          ctx.session.wait({ sessionID } as never),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Agent task timed out after 5 minutes.")), SYNC_TIMEOUT_MS)
          }),
          new Promise<never>((_, reject) => {
            onAbort = () => reject(new Error("Task aborted."))
            if (context.signal.aborted) onAbort()
            else context.signal.addEventListener("abort", onAbort, { once: true })
          }),
        ])
      } catch (error) {
        await ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
        return result(`Error: ${messageOf(error)}`, metadata)
      } finally {
        clearTimeout(timer)
        if (onAbort) context.signal.removeEventListener("abort", onAbort)
      }
      const entries = (await ctx.session.context({ sessionID } as never)) as unknown as Array<Record<string, unknown>>
      const responses = toOutputMessages(entries).filter((message) => message.role === "assistant")
      if (responses.length === 0) return result("Error: No assistant or tool response found", metadata)
      const fresh = consumeNewMessages(sessionID, responses)
      const text =
        fresh.length === 0
          ? "No new output since last check."
          : fresh
              .flatMap((message) => message.parts)
              .filter((part) => (part.type === "text" || part.type === "reasoning") && part.text)
              .map((part) => part.text as string)
              .join("\n\n")
      return result(text + metadataBlock(sessionID), metadata)
    } finally {
      if (created) {
        release?.()
        void ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
      }
    }
  }

  return {
    name: "call_omo_agent",
    description,
    input,
    execute: async (raw: unknown, context: ToolContext) => {
      const args = input.parse(raw)
      if (typeof args.subagent_type !== "string" || args.subagent_type.trim().length === 0) {
        return result("Error: subagent_type is required.")
      }
      const agent = args.subagent_type.replace(INVISIBLE, "").trim().toLowerCase()
      if (!(ALLOWED_AGENTS as readonly string[]).includes(agent)) {
        return result(
          `Error: Invalid agent type "${args.subagent_type}". Only ${ALLOWED_AGENTS.join(", ")} are allowed.`,
        )
      }
      const current = settings()
      if (current.disabledAgents.some((disabled) => disabled.toLowerCase() === agent)) {
        return result(
          `Error: Agent "${agent}" is disabled via disabled_agents configuration. Remove it from disabled_agents in your .omo/omo.jsonc to use it.`,
        )
      }
      const model = resolveCallOmoAgentModel(agent, current)
      if (args.run_in_background) {
        if (args.session_id) {
          return result(
            "Error: session_id is not supported in background mode. Use run_in_background=false to continue an existing session.",
          )
        }
        return runBackground(args, agent, model, context)
      }
      return runSync(args, agent, model, context)
    },
  }
}
