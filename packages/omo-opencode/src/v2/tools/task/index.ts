import type { Context } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import {
  isProviderExhaustionFallbackEligible,
  selectFallbackProvider,
  shouldRetryError,
  transformModelForProvider,
  type DelegatedModelConfig,
  type FallbackEntry,
} from "@oh-my-opencode/model-core"
import { z } from "zod"
import { resolveCategoryExecution, type ModelCatalog } from "../../delegation/categories/resolve"
import type { CategoriesConfig } from "../../delegation/categories/types"
import { buildPlanAgentSystemPrepend, buildTaskPrompt } from "../../delegation/plan"
import {
  listAvailableSkills,
  resolveSkillContent,
  type NativeSkill,
  type SkillResolutionOptions,
} from "../../delegation/skills"
import {
  agentKey,
  isPlanAgent,
  isPlanFamily,
  matchSubagent,
  resolveSubagentModel,
  subagentPreflightError,
  type AgentOverride,
  type ServedAgent,
} from "../../delegation/subagents"
import { buildSystemContent } from "../../delegation/system-content"
import type { DelegatedSystemText } from "../../delegation/system-hook"
import { DEFAULT_TASK_CLEANUP_DELAY_MS, SESSION_METADATA_KEY } from "../../managers/background/limits"
import {
  childSessionTitle,
  isTerminal,
  type BackgroundManager,
  type ModelRef,
  type PermissionRule,
} from "../../managers/background/manager"
import { formatDuration } from "../../managers/background/output"
import { WAIT_FOR_NOTIFICATION } from "../background/descriptions"
import type { OmoTool } from "../index"
import { createTaskPresentation } from "./description"
import {
  buildContinuationCompletion,
  buildSyncTaskCompletion,
  buildTaskMetadataBlock,
  fetchSyncResult,
  formatDetailedError,
  lastAssistantError,
} from "./format"

/** The config and catalog `task` reads. */
export type TaskSettings = {
  categories: CategoriesConfig
  agents: Record<string, AgentOverride | undefined>
  sisyphusAgent?: { planner_enabled?: boolean; replace_plan?: boolean; tdd?: boolean }
  catalog: ModelCatalog
  skills: Omit<SkillResolutionOptions, "targetAgent" | "nativeSkills">
  syncPollTimeoutMs?: number
  taskCleanupDelayMs?: number
}

const SYNC_INACTIVITY_MS = 30 * 60 * 1000
const ACTIVITY_POLL_MS = 2000
const SESSION_WAIT_MS = 60_000
const SESSION_POLL_MS = 100
const CATEGORY_AGENT_ID = "sisyphus-junior"

const input = z.object({
  load_skills: z
    .array(z.string())
    .optional()
    .describe(
      'Skill names to inject. Optional; defaults to [] when omitted. Pass an explicit array (e.g. ["git"]) for skill-specific tasks.',
    ),
  description: z
    .string()
    .optional()
    .describe("Short task description (3-5 words). Auto-generated from prompt if omitted."),
  prompt: z.string().describe("Full detailed prompt for the agent"),
  run_in_background: z
    .boolean()
    .optional()
    .describe(
      "true is the standard spawn: returns a background task ID `bg_...` at once; the completion notification delivers the result, which background_output reads. false blocks this response until the child finishes; use it only for a short child whose result gates your very next call. Omitted counts as false.",
    ),
  category: z
    .string()
    .optional()
    .describe("REQUIRED if subagent_type not provided. Do NOT provide both category and subagent_type."),
  subagent_type: z
    .string()
    .optional()
    .describe("REQUIRED if category not provided. Do NOT provide both category and subagent_type."),
  task_id: z
    .string()
    .optional()
    .describe("Continuation session id (`ses_...`) from task metadata; not a background task id (`bg_...`)."),
  command: z.string().optional().describe("The command that triggered this task"),
})

type Args = {
  prompt: string
  description: string
  descriptionSource: "explicit" | "generated"
  category?: string
  subagent_type?: string
  requested_subagent_type?: string
  task_id?: string
  command?: string
  run_in_background: boolean
  load_skills: string[]
}

const result = (content: string, metadata?: Record<string, unknown>) => (metadata ? { content, metadata } : { content })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const str = (value: unknown) => (typeof value === "string" ? value : undefined)

// V1's argument preparation: a category always runs on Sisyphus-Junior, a missing description is the prompt's first
// four words, and `run_in_background` is true only when it is exactly true.
function prepareArgs(raw: Record<string, unknown>): Args {
  const prompt = str(raw.prompt) ?? ""
  const category = str(raw.category)
  const requested = str(raw.subagent_type)
  const explicit = str(raw.description)?.trim()
  const generated = prompt.trim().split(/\s+/).filter(Boolean).slice(0, 4).join(" ") || "Delegated task"
  let skills: unknown = raw.load_skills
  if (skills === null)
    throw new Error("Invalid arguments: load_skills=null is not allowed. Pass [] if no skills needed.")
  if (typeof skills === "string") {
    try {
      skills = JSON.parse(skills)
    } catch {
      skills = []
    }
  }
  return {
    prompt,
    description: explicit || generated,
    descriptionSource: explicit ? "explicit" : "generated",
    ...(category ? { category, subagent_type: "Sisyphus-Junior" } : requested ? { subagent_type: requested } : {}),
    ...(category && requested ? { requested_subagent_type: requested } : {}),
    ...(str(raw.task_id) ? { task_id: str(raw.task_id) } : {}),
    ...(str(raw.command) ? { command: str(raw.command) } : {}),
    run_in_background: raw.run_in_background === true,
    load_skills: Array.isArray(skills) ? skills.filter((skill): skill is string => typeof skill === "string") : [],
  }
}

/**
 * Rules V1 put on a delegated session: no `question`, no further `task` (unless a plan-family agent), the agent's own
 * tool restrictions, and the category's denied tools. V1's `task` maps to OpenCode's `subagent` too (D-027).
 */
export function delegatedPermissions(
  agent: string,
  options: { allowTask: boolean; tools?: Record<string, boolean> },
): PermissionRule[] {
  const denied = new Set<string>(["question"])
  if (!options.allowTask) denied.add("task")
  const key = agentKey(agent)
  if (["explore", "librarian", "oracle"].includes(key))
    for (const tool of ["write", "edit", "task", "call_omo_agent"]) denied.add(tool)
  if (["metis", "momus"].includes(key)) for (const tool of ["write", "edit"]) denied.add(tool)
  if (key === "sisyphus-junior") denied.add("task")
  for (const [tool, allowed] of Object.entries(options.tools ?? {})) if (allowed === false) denied.add(tool)
  if (denied.has("task")) denied.add("subagent")
  return [...denied].map((action) => ({ action, resource: "*", effect: "deny" as const }))
}

const toModelRef = (model: DelegatedModelConfig | undefined): ModelRef | undefined =>
  model
    ? { providerID: model.providerID, id: model.modelID, ...(model.variant ? { variant: model.variant } : {}) }
    : undefined

// The next fallback model a provider in the catalog serves, skipping entries that would change nothing.
function nextFallback(
  chain: readonly FallbackEntry[],
  start: number,
  current: DelegatedModelConfig | undefined,
  catalog: ModelCatalog,
): { index: number; model: DelegatedModelConfig } | undefined {
  const connected = new Set([...catalog.available].map((model) => model.split("/")[0]))
  const same = (model: string) => model.toLowerCase().replaceAll(".", "-")
  for (let index = start; index < chain.length; index += 1) {
    const entry = chain[index] as FallbackEntry
    const providers = entry.providers.filter((provider) => connected.has(provider))
    if (providers.length === 0) continue
    const provider = selectFallbackProvider(providers, current?.providerID)
    const modelID = transformModelForProvider(provider, entry.model)
    if (current && provider === current.providerID && same(modelID) === same(current.modelID)) continue
    return {
      index,
      model: {
        providerID: provider,
        modelID,
        ...(entry.variant ? { variant: entry.variant } : {}),
        ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
        ...(entry.temperature !== undefined ? { temperature: entry.temperature } : {}),
        ...(entry.top_p !== undefined ? { top_p: entry.top_p } : {}),
        ...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
        ...(entry.thinking ? { thinking: entry.thinking } : {}),
      },
    }
  }
  return undefined
}

type Deps = {
  ctx: Pick<Context, "session" | "agent" | "skill" | "location">
  manager: BackgroundManager
  system: DelegatedSystemText
  settings: () => TaskSettings
}

/** V1's `task` tool on OpenCode 2 (D-030, D-031). */
export function createTaskTool({ ctx, manager, system, settings }: Deps): OmoTool {
  const syncChildren = new Set<string>()
  const removals = new Map<string, ReturnType<typeof setTimeout>>()

  const scheduleRemoval = (sessionID: string) => {
    const existing = removals.get(sessionID)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      removals.delete(sessionID)
      syncChildren.delete(sessionID)
      system.delete(sessionID)
      void ctx.session.remove({ sessionID } as never).catch(() => undefined)
    }, settings().taskCleanupDelayMs ?? DEFAULT_TASK_CLEANUP_DELAY_MS)
    timer.unref?.()
    removals.set(sessionID, timer)
  }

  const entries = async (sessionID: string) =>
    (await ctx.session.context({ sessionID } as never)) as unknown as Array<Record<string, unknown>>

  // Waits for the child to go idle. The window is V1's inactivity window: it restarts whenever the session updates.
  const waitIdle = async (
    sessionID: string,
    signal: AbortSignal,
    windowMs: number,
  ): Promise<"idle" | "aborted" | "timeout"> => {
    let settled = false
    const idle = ctx.session.wait({ sessionID } as never).then(() => {
      settled = true
      return "idle" as const
    })
    let lastUpdate = 0
    let deadline = Date.now() + windowMs
    while (!settled) {
      if (signal.aborted) return "aborted"
      if (Date.now() >= deadline) return "timeout"
      const tick = await Promise.race([idle, sleep(ACTIVITY_POLL_MS).then(() => "tick" as const)])
      if (tick === "idle") return "idle"
      const info = (await ctx.session.get({ sessionID } as never).catch(() => undefined)) as
        { time?: { updated?: number } } | undefined
      const updated = info?.time?.updated ?? 0
      if (updated > lastUpdate) {
        lastUpdate = updated
        deadline = Date.now() + windowMs
      }
    }
    return "idle"
  }

  const parentInfo = async (sessionID: string) =>
    (await ctx.session.get({ sessionID } as never).catch(() => undefined)) as
      { model?: { providerID: string; id: string }; location?: { directory?: string } } | undefined

  const runSync = async (
    args: Args,
    context: ToolContext,
    target: {
      agentId: string
      agentToUse: string
      model?: DelegatedModelConfig
      fallbackChain?: FallbackEntry[]
      tools?: Record<string, boolean>
    },
    systemContent: string | undefined,
  ) => {
    const current = settings()
    const isPlan = isPlanAgent(target.agentToUse)
    const concurrencyKey = target.model ? `${target.model.providerID}/${target.model.modelID}` : target.agentToUse
    const parentIsChild =
      syncChildren.has(context.sessionID) || manager.getTaskBySession(context.sessionID) !== undefined
    let acquired = false
    let reservation: Awaited<ReturnType<BackgroundManager["reserveSpawn"]>> | undefined
    let sessionID: string | undefined
    const parent = await parentInfo(context.sessionID)
    const parentModel = parent?.model ? { providerID: parent.model.providerID, modelID: parent.model.id } : undefined
    try {
      if (!parentIsChild) {
        await manager.acquireSync(concurrencyKey)
        acquired = true
      }
      reservation = await manager.reserveSpawn(context.sessionID)
      let model = target.model
      let fallbackIndex = 0
      const startTime = new Date()
      const create = async () => {
        try {
          const created = (await ctx.session.create({
            title: childSessionTitle(args.description, target.agentToUse, args.category),
            agent: target.agentId,
            ...(model ? { model: toModelRef(model) } : {}),
            ...(parent?.location?.directory ? { location: { directory: parent.location.directory } } : {}),
            permissions: delegatedPermissions(target.agentToUse, {
              allowTask: isPlanFamily(target.agentToUse),
              tools: target.tools,
            }),
            metadata: { [SESSION_METADATA_KEY]: { parentSessionID: context.sessionID } },
          } as never)) as unknown as { id?: string }
          if (!created?.id) return { error: "Failed to create session: missing session data" }
          return { id: created.id }
        } catch (error) {
          return { error: `Failed to create session: ${messageOf(error)}` }
        }
      }
      for (;;) {
        const created = await create()
        if ("error" in created) {
          reservation.rollback()
          return result(created.error as string)
        }
        sessionID = created.id as string
        syncChildren.add(sessionID)
        system.set(sessionID, systemContent)
        const send = async () => {
          await ctx.session.prompt({
            sessionID,
            text: buildTaskPrompt(args.prompt, isPlan, current.sisyphusAgent?.tdd),
            metadata: { [SESSION_METADATA_KEY]: { internal: true } },
          } as never)
        }
        try {
          await send()
        } catch (error) {
          const message = messageOf(error)
          if (message.includes("agent.name") || message.includes("undefined")) {
            return result(
              formatDetailedError(
                new Error(
                  `Agent "${target.agentToUse}" not found. Make sure the agent is registered in your opencode.json or provided by a plugin.`,
                ),
                {
                  operation: "Send prompt to agent",
                  args,
                  sessionID,
                  agent: target.agentToUse,
                  category: args.category,
                },
              ),
            )
          }
          return result(
            formatDetailedError(error, {
              operation: "Send prompt",
              args,
              sessionID,
              agent: target.agentToUse,
              category: args.category,
            }),
          )
        }
        const outcome = await waitIdle(sessionID, context.signal, current.syncPollTimeoutMs ?? SYNC_INACTIVITY_MS)
        if (outcome === "aborted") {
          await ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
          return result(`Task aborted.\n\nSession ID: ${sessionID}`)
        }
        if (outcome === "timeout") {
          await ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
          return result(
            `Poll inactivity timeout reached after ${current.syncPollTimeoutMs ?? SYNC_INACTIVITY_MS}ms without active OpenCode status for session ${sessionID}`,
          )
        }
        const history = await entries(sessionID)
        const failure = lastAssistantError(history)
        if (failure) {
          const retryable =
            shouldRetryError({ message: failure }) || isProviderExhaustionFallbackEligible({ message: failure })
          const next =
            retryable && target.fallbackChain
              ? nextFallback(target.fallbackChain, fallbackIndex, model, current.catalog)
              : undefined
          if (next) {
            fallbackIndex = next.index + 1
            model = next.model
            continue
          }
          return result(failure)
        }
        const fetched = fetchSyncResult(history, sessionID, { deliverableTag: isPlan ? "plan" : undefined })
        if (!fetched.ok) return result(fetched.error)
        return result(
          buildSyncTaskCompletion({
            sessionId: sessionID,
            agent: target.agentToUse,
            category: args.category,
            model: model ?? parentModel,
            parentModel,
            startTime,
            text: fetched.text,
          }),
          {
            sessionId: sessionID,
            taskId: sessionID,
            agent: target.agentToUse,
            sync: true,
            ...(args.category ? { category: args.category } : {}),
          },
        )
      }
    } catch (error) {
      reservation?.rollback()
      return result(
        formatDetailedError(error, {
          operation: "Execute task",
          args,
          sessionID,
          agent: target.agentToUse,
          category: args.category,
        }),
      )
    } finally {
      // Settled before returning, so a late interrupt cannot end a continuation the caller starts next.
      if (sessionID) {
        await ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
        scheduleRemoval(sessionID)
      }
      reservation?.release()
      if (acquired) manager.releaseSync(concurrencyKey)
    }
  }

  const waitForSession = async (taskId: string, signal: AbortSignal) => {
    const deadline = Date.now() + SESSION_WAIT_MS
    let task = manager.getTask(taskId)
    while (task && !task.sessionId && Date.now() < deadline && !signal.aborted) {
      if (task.status === "error" || task.status === "cancelled" || task.status === "interrupt") break
      await sleep(SESSION_POLL_MS)
      task = manager.getTask(taskId)
    }
    return task
  }

  const runBackground = async (
    args: Args,
    context: ToolContext,
    target: { agentId: string; agentToUse: string; model?: DelegatedModelConfig; tools?: Record<string, boolean> },
    systemContent: string | undefined,
  ) => {
    try {
      const task = await manager.launch({
        description: args.descriptionSource === "generated" ? `${target.agentToUse} background task` : args.description,
        prompt: buildTaskPrompt(args.prompt, isPlanAgent(target.agentToUse), settings().sisyphusAgent?.tdd),
        agent: target.agentId,
        parentSessionId: context.sessionID,
        ...(target.model ? { model: toModelRef(target.model) } : {}),
        ...(args.category ? { category: args.category } : {}),
        permissions: delegatedPermissions(target.agentToUse, { allowTask: false, tools: target.tools }),
        onSessionCreated: (sessionID) => system.set(sessionID, systemContent),
      })
      const current = await waitForSession(task.id, context.signal)
      if (
        current &&
        !current.sessionId &&
        (current.status === "error" || current.status === "cancelled" || current.status === "interrupt")
      ) {
        return result(`Task failed to start (status: ${current.status}).\n\nTask ID: ${task.id}`)
      }
      const block = current?.sessionId
        ? `\n\n${buildTaskMetadataBlock({ sessionId: current.sessionId, backgroundTaskId: task.id, agent: target.agentToUse, category: args.category })}`
        : ""
      return result(
        `Background task launched.

Background Task ID: ${task.id}
Description: ${task.description}
Agent: ${target.agentToUse}${args.category ? ` (category: ${args.category})` : ""}
Status: ${task.status}

${WAIT_FOR_NOTIFICATION}${block}`,
        {
          backgroundTaskId: task.id,
          agent: target.agentToUse,
          ...(args.category ? { category: args.category } : {}),
          ...(current?.sessionId ? { sessionId: current.sessionId, taskId: current.sessionId } : {}),
        },
      )
    } catch (error) {
      return result(
        formatDetailedError(error, {
          operation: "Launch background task",
          args,
          agent: target.agentToUse,
          category: args.category,
        }),
      )
    }
  }

  // V1's monitored run for an unstable model called synchronously: a background task the caller waits on. Its child
  // is not linked to the parent, so the result reaches the parent once, in this output (D-030).
  const runUnstable = async (
    args: Args,
    context: ToolContext,
    target: {
      agentId: string
      agentToUse: string
      model?: DelegatedModelConfig
      actualModel?: string
      tools?: Record<string, boolean>
    },
    systemContent: string | undefined,
  ) => {
    const startTime = new Date()
    const agentLine = `Agent: ${target.agentToUse}${args.category ? ` (category: ${args.category})` : ""}`
    let taskId: string | undefined
    try {
      const task = await manager.launch({
        description: args.descriptionSource === "generated" ? `${target.agentToUse} background task` : args.description,
        prompt: buildTaskPrompt(args.prompt, false, settings().sisyphusAgent?.tdd),
        agent: target.agentId,
        parentSessionId: context.sessionID,
        ...(target.model ? { model: toModelRef(target.model) } : {}),
        ...(args.category ? { category: args.category } : {}),
        permissions: delegatedPermissions(target.agentToUse, { allowTask: false, tools: target.tools }),
        linked: false,
        onSessionCreated: (sessionID) => system.set(sessionID, systemContent),
      })
      taskId = task.id
      const started = await waitForSession(task.id, context.signal)
      if (context.signal.aborted) {
        await manager.cancel(task.id)
        return result(`Task aborted while waiting for session to start.\n\nTask ID: ${task.id}`)
      }
      const sessionID = started?.sessionId
      if (!sessionID) {
        await manager.cancel(task.id)
        return result(
          formatDetailedError(
            new Error(`Task failed to start within timeout (30s). Task ID: ${task.id}, Status: ${started?.status}`),
            {
              operation: "Launch monitored background task",
              args,
              agent: target.agentToUse,
              category: args.category,
            },
          ),
        )
      }
      const block = buildTaskMetadataBlock({
        sessionId: sessionID,
        backgroundTaskId: task.id,
        agent: target.agentToUse,
        category: args.category,
      })
      const budget = settings().syncPollTimeoutMs ?? SYNC_INACTIVITY_MS
      const deadline = Date.now() + budget
      let current = manager.getTask(task.id)
      while (current && !isTerminal(current.status) && Date.now() < deadline) {
        if (context.signal.aborted) {
          await manager.cancel(task.id)
          return result(`Task aborted (was running in background mode).\n\nSession ID: ${sessionID}`)
        }
        await sleep(Math.min(1000, Math.max(0, deadline - Date.now())))
        current = manager.getTask(task.id)
      }
      const duration = formatDuration(startTime)
      if (!current || !isTerminal(current.status)) {
        await manager.cancel(task.id)
        return result(`SUPERVISED TASK TIMED OUT

Task did not reach a stable completion signal within the monitored timeout budget.
Timeout budget: ${budget}ms

Duration: ${duration}
${agentLine}
Model: ${target.actualModel}

The task session may still contain partial results.

${block}`)
      }
      if (current.status !== "completed") {
        return result(`SUPERVISED TASK FAILED (${current.status})

Task was interrupted/failed while running in monitored background mode.
${current.error ? `Error: ${current.error}` : ""}

Duration: ${duration}
${agentLine}
Model: ${target.actualModel}

The task session may contain partial results.

${block}`)
      }
      const fetched = fetchSyncResult(await entries(sessionID), sessionID)
      if (!fetched.ok)
        return result(`No assistant response found (task ran in background mode).\n\nSession ID: ${sessionID}`)
      return result(`SUPERVISED TASK COMPLETED SUCCESSFULLY

IMPORTANT: This model (${target.actualModel}) is marked as unstable/experimental.
Your run_in_background=false was automatically converted to background mode for reliability monitoring.

Duration: ${duration}
${agentLine}

MONITORING INSTRUCTIONS:
- The task was monitored and completed successfully
- If you observe this agent behaving erratically in future calls, actively monitor its progress
- Use background_cancel(task_id="...") to abort if the agent seems stuck or producing garbage output
- Do NOT retry automatically if you see this message - the task already succeeded

---

RESULT:

${fetched.text || "(No text output)"}

${block}`)
    } catch (error) {
      if (taskId) await manager.cancel(taskId)
      return result(
        formatDetailedError(error, {
          operation: "Launch monitored background task",
          args,
          agent: target.agentToUse,
          category: args.category,
        }),
      )
    }
  }

  const continueSync = async (args: Args, context: ToolContext, systemContent: string | undefined) => {
    const sessionID = args.task_id as string
    try {
      await ctx.session.get({ sessionID } as never)
    } catch {
      return result(
        `Error: Session ${sessionID} no longer exists, so this task cannot be continued. Completed sync task sessions are deleted after background_task.taskCleanupDelayMs (default 10 minutes). Start a new task with subagent_type or category instead of passing this task_id.`,
      )
    }
    const pending = removals.get(sessionID)
    if (pending) clearTimeout(pending)
    removals.delete(sessionID)
    const before = [...(await entries(sessionID))]
    const anchor = before.length
    const lastAssistant = [...before].reverse().find((entry) => entry.type === "assistant") as
      { agent?: string } | undefined
    const resumeAgent = lastAssistant?.agent
    system.set(sessionID, systemContent)
    const startTime = new Date()
    const owned = syncChildren.has(sessionID)
    try {
      try {
        await ctx.session.prompt({
          sessionID,
          text: buildTaskPrompt(args.prompt, isPlanAgent(resumeAgent), settings().sisyphusAgent?.tdd),
        } as never)
      } catch (error) {
        return result(`Failed to send continuation prompt: ${messageOf(error)}\n\nTask ID: ${sessionID}`)
      }
      const windowMs = settings().syncPollTimeoutMs ?? SYNC_INACTIVITY_MS
      const outcome = await waitIdle(sessionID, context.signal, windowMs)
      if (outcome === "aborted") {
        await ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
        return result(`Task aborted.\n\nSession ID: ${sessionID}`)
      }
      if (outcome === "timeout") {
        await ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
        return result(
          `Poll inactivity timeout reached after ${windowMs}ms without active OpenCode status for session ${sessionID}`,
        )
      }
      const history = await entries(sessionID)
      const failure = lastAssistantError(history.slice(anchor))
      if (failure) return result(failure)
      const fetched = fetchSyncResult(history, sessionID, {
        anchor,
        deliverableTag: isPlanAgent(resumeAgent) ? "plan" : undefined,
      })
      if (!fetched.ok) return result(fetched.error)
      return result(
        buildContinuationCompletion({
          sessionId: sessionID,
          agent: resumeAgent,
          category: args.category,
          startTime,
          text: fetched.text,
        }),
        { sessionId: sessionID, taskId: sessionID, sync: true, ...(resumeAgent ? { agent: resumeAgent } : {}) },
      )
    } finally {
      if (owned) {
        await ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
        scheduleRemoval(sessionID)
      }
    }
  }

  const continueBackground = async (args: Args, context: ToolContext, systemContent: string | undefined) => {
    const sessionID = args.task_id as string
    try {
      const task = await manager.resume({
        sessionId: sessionID,
        prompt: systemContent ? `${systemContent}\n\n${args.prompt}` : args.prompt,
        parentSessionId: context.sessionID,
      })
      return result(
        `Background task continued.

Background Task ID: ${task.id}
Description: ${task.description}
Agent: ${task.agent}
Status: ${task.status}

Agent continues with full previous context preserved.
${WAIT_FOR_NOTIFICATION}

${buildTaskMetadataBlock({ sessionId: sessionID, backgroundTaskId: task.id, agent: task.agent, category: task.category })}`,
        { backgroundTaskId: task.id, sessionId: sessionID, taskId: sessionID, agent: task.agent },
      )
    } catch (error) {
      return result(formatDetailedError(error, { operation: "Continue background task", args, sessionID }))
    }
  }

  return {
    name: "task",
    get description() {
      return createTaskPresentation(settings().categories).description
    },
    input,
    execute: async (raw: unknown, context: ToolContext) => {
      input.parse(raw)
      const args = prepareArgs(raw as Record<string, unknown>)
      const current = settings()
      const presentation = createTaskPresentation(current.categories)
      const nativeSkills = async () => ((await ctx.skill.list()) as unknown as { data: NativeSkill[] }).data
      const skills = await resolveSkillContent(args.load_skills, {
        ...current.skills,
        ...(args.subagent_type ? { targetAgent: args.subagent_type } : {}),
        nativeSkills,
      })
      if (skills.error) return result(skills.error)
      if (args.task_id) {
        const continuation = buildSystemContent({ skillContents: skills.contents })
        return args.run_in_background
          ? continueBackground(args, context, continuation)
          : continueSync(args, context, continuation)
      }
      if (!args.category && !args.subagent_type)
        return result("Invalid arguments: Must provide either category or subagent_type.")

      let target: {
        agentId: string
        agentToUse: string
        model?: DelegatedModelConfig
        fallbackChain?: FallbackEntry[]
        actualModel?: string
        tools?: Record<string, boolean>
      }
      let categoryPromptAppend: string | undefined
      let maxPromptTokens: number | undefined
      let unstable = false
      if (args.category) {
        const resolution = resolveCategoryExecution({
          category: args.category,
          categories: current.categories,
          ...(current.agents["sisyphus-junior"]?.model
            ? { sisyphusJuniorModel: current.agents["sisyphus-junior"]?.model }
            : {}),
          catalog: current.catalog,
        })
        if (resolution.error) return result(resolution.error)
        target = {
          agentId: CATEGORY_AGENT_ID,
          agentToUse: resolution.agentToUse,
          ...(resolution.categoryModel ? { model: resolution.categoryModel } : {}),
          ...(resolution.fallbackChain ? { fallbackChain: resolution.fallbackChain } : {}),
          ...(resolution.actualModel ? { actualModel: resolution.actualModel } : {}),
          ...(resolution.categoryModel?.tools ? { tools: resolution.categoryModel.tools } : {}),
        }
        categoryPromptAppend = resolution.categoryPromptAppend
        maxPromptTokens = resolution.maxPromptTokens
        unstable = resolution.isUnstableAgent && !args.run_in_background
      } else {
        const preflight = subagentPreflightError(args.subagent_type, context.agent, presentation.categoryExamples)
        if (preflight) return result(preflight)
        try {
          const agents = ((await ctx.agent.list()) as unknown as { data: ServedAgent[] }).data
          const match = matchSubagent(args.subagent_type as string, agents, current.sisyphusAgent)
          if ("error" in match) return result(match.error)
          const resolved = resolveSubagentModel({
            agentToUse: match.agentToUse,
            agent: match.agent,
            agents: current.agents,
            categories: current.categories,
            catalog: current.catalog,
          })
          target = {
            agentId: match.agent.id,
            agentToUse: match.agentToUse,
            ...(resolved.categoryModel ? { model: resolved.categoryModel } : {}),
            ...(resolved.fallbackChain ? { fallbackChain: resolved.fallbackChain } : {}),
          }
        } catch (error) {
          return result(`Failed to delegate to agent "${args.subagent_type}": ${messageOf(error)}`)
        }
      }
      const isPlan = isPlanAgent(target.agentToUse)
      const systemContent = buildSystemContent({
        ...(isPlan
          ? {
              agentsContext: buildPlanAgentSystemPrepend(
                presentation.availableCategories,
                await listAvailableSkills({ ...current.skills, nativeSkills }),
              ),
            }
          : {}),
        skillContents: skills.contents,
        ...(categoryPromptAppend ? { categoryPromptAppend } : {}),
        ...(maxPromptTokens !== undefined ? { maxPromptTokens } : {}),
        ...(target.model ? { model: target.model } : {}),
      })
      if (unstable) return runUnstable(args, context, target, systemContent)
      if (args.run_in_background) return runBackground(args, context, target, systemContent)
      return runSync(args, context, target, systemContent)
    },
  }
}
