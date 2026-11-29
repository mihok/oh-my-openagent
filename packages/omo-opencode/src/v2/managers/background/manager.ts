import type { Context } from "@opencode/plugin/promise/plugin"
import { randomUUID } from "node:crypto"
import { ConcurrencyPools } from "./concurrency"
import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_LIVE_DESCENDANTS_PER_ROOT,
  DEFAULT_TASK_CLEANUP_DELAY_MS,
  maxDepthError,
  maxDescendantsError,
  resolveSpawnContext,
  SESSION_METADATA_KEY,
  type BackgroundSettings,
  type SpawnContext,
} from "./limits"

export type TaskStatus = "pending" | "running" | "completed" | "error" | "cancelled" | "interrupt"

export type ModelRef = { providerID: string; id: string; variant?: string }

export type PermissionRule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

export type BackgroundTask = {
  id: string
  sessionId?: string
  rootSessionId: string
  parentSessionId: string
  spawnDepth: number
  description: string
  prompt: string
  agent: string
  category?: string
  model?: ModelRef
  status: TaskStatus
  queuedAt: Date
  startedAt?: Date
  completedAt?: Date
  error?: string
}

export type LaunchInput = {
  description: string
  prompt: string
  agent: string
  parentSessionId: string
  model?: ModelRef
  category?: string
  /** Session rules on top of the agent's, such as V1's denial of `question` in delegated sessions. */
  permissions?: readonly PermissionRule[]
  /**
   * False for a task whose caller waits for it, such as `task`'s monitored run of an unstable model: its child is not
   * linked to the parent, so OpenCode does not report the result a second time (D-030). Defaults to true.
   */
  linked?: boolean
  /** Called with the child session before the prompt is sent. */
  onSessionCreated?: (sessionID: string) => void | Promise<void>
}

export type ResumeInput = { sessionId: string; prompt: string; parentSessionId: string }

export type SpawnReservation = SpawnContext & { commit: () => void; rollback: () => void; release: () => void }

type Sessions = Pick<Context["session"], "create" | "prompt" | "get" | "interrupt" | "remove" | "context">

export type BackgroundManagerDeps = {
  session: Sessions
  events?: Context["event"]
  settings: () => BackgroundSettings
  log?: (message: string, error?: unknown) => void
}

const TERMINAL: ReadonlySet<TaskStatus> = new Set(["completed", "error", "cancelled", "interrupt"])
const EXECUTION_EVENTS = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]

export const isTerminal = (status: TaskStatus) => TERMINAL.has(status)

// V1 strips wrapper characters an agent name may arrive with.
const sanitizeAgent = (agent: string) =>
  agent
    .trim()
    .replace(/^[\\/"']+|[\\/"']+$/g, "")
    .trim()

/** The title V1 gives a delegated session. */
export function childSessionTitle(description: string, agent: string, category?: string): string {
  return `${category ? `[${category}] ` : ""}${description} (@${agent} subagent)`
}

function agentNotFound(message: string, agent: string): string {
  return message.includes("agent.name") || message.includes("undefined") || /agent not found/i.test(message)
    ? `Agent "${agent}" not found. Make sure the agent is registered in your opencode.json or provided by a plugin.`
    : message
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * oh-my-openagent's background tasks on OpenCode 2. A task gets a `bg_` id at once and waits in a first-in-first-out
 * queue for a slot in its concurrency pool; it then runs in a child session linked to its parent, so OpenCode reports
 * the result to the parent itself (D-030). The manager tracks status from the child's execution events, releases the
 * slot, enforces V1's spawn depth and live-descendant limits, and deletes the child session after
 * `taskCleanupDelayMs`, as V1 does.
 */
export class BackgroundManager {
  private readonly tasks = new Map<string, BackgroundTask>()
  private readonly bySession = new Map<string, string>()
  private readonly queues = new Map<string, string[]>()
  private readonly processing = new Set<string>()
  private readonly descendants = new Map<string, number>()
  private readonly reservations = new Map<string, SpawnReservation>()
  private readonly removals = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly cancelling = new Set<string>()
  private readonly permissions = new Map<string, readonly PermissionRule[]>()
  private readonly launches = new Map<string, Pick<LaunchInput, "linked" | "onSessionCreated">>()
  private readonly pools: ConcurrencyPools
  private readonly controller = new AbortController()
  private subscription: Promise<void> | undefined

  constructor(private readonly deps: BackgroundManagerDeps) {
    this.pools = new ConcurrencyPools(deps.settings)
  }

  /** Follows child sessions' execution events until `dispose`. */
  start(): void {
    const events = this.deps.events
    if (events === undefined || this.subscription !== undefined) return
    this.subscription = (async () => {
      try {
        for await (const event of events.subscribe({
          types: EXECUTION_EVENTS as never,
          signal: this.controller.signal,
        })) {
          const sessionID = (event as { data?: { sessionID?: string } }).data?.sessionID
          if (sessionID) await this.handleExecution((event as { type: string }).type, sessionID)
        }
      } catch (error) {
        if (!this.controller.signal.aborted) this.log("[background] event subscription ended", error)
      }
    })()
  }

  getTask(id: string): BackgroundTask | undefined {
    return this.tasks.get(id)
  }

  getTaskBySession(sessionID: string): BackgroundTask | undefined {
    const id = this.bySession.get(sessionID)
    return id === undefined ? undefined : this.tasks.get(id)
  }

  /** Every task launched from `parentSessionID` or from one of its descendant tasks' sessions. */
  descendantTasks(parentSessionID: string): BackgroundTask[] {
    const found: BackgroundTask[] = []
    const queue = [parentSessionID]
    const seen = new Set<string>()
    while (queue.length > 0) {
      const parent = queue.shift() as string
      if (seen.has(parent)) continue
      seen.add(parent)
      for (const task of this.tasks.values()) {
        if (task.parentSessionId !== parent) continue
        found.push(task)
        if (task.sessionId) queue.push(task.sessionId)
      }
    }
    return found
  }

  /** Checks V1's spawn limits for a new child of `parentSessionID` and holds a live-descendant slot for it. */
  async reserveSpawn(parentSessionID: string): Promise<SpawnReservation> {
    const settings = this.deps.settings()
    const context = await resolveSpawnContext(parentSessionID, async (sessionID) => {
      const session = (await this.deps.session.get({ sessionID } as never)) as unknown as {
        parentID?: string
        metadata?: Record<string, unknown>
      }
      return session ?? undefined
    })
    const maxDepth = settings.maxDepth ?? DEFAULT_MAX_DEPTH
    if (context.childDepth > maxDepth) throw maxDepthError(context, parentSessionID, maxDepth)
    const maxDescendants = settings.maxLiveDescendantsPerRoot ?? DEFAULT_MAX_LIVE_DESCENDANTS_PER_ROOT
    const count = this.descendants.get(context.rootSessionID) ?? 0
    if (maxDescendants !== 0 && count >= maxDescendants) {
      throw maxDescendantsError(context.rootSessionID, count, maxDescendants, parentSessionID)
    }
    this.descendants.set(context.rootSessionID, count + 1)
    let held = true
    const free = () => {
      if (!held) return
      held = false
      const current = this.descendants.get(context.rootSessionID) ?? 0
      if (current <= 1) this.descendants.delete(context.rootSessionID)
      else this.descendants.set(context.rootSessionID, current - 1)
    }
    return { ...context, commit: () => {}, rollback: free, release: free }
  }

  /** A slot in the same pools background tasks use, for a sync child (V1 shares them). */
  acquireSync(raw: string): Promise<void> {
    return this.pools.acquire(raw, `sync_${randomUUID().slice(0, 8)}`)
  }

  releaseSync(raw: string): void {
    this.pools.release(raw)
  }

  async launch(input: LaunchInput): Promise<BackgroundTask> {
    if (!input.agent || input.agent.trim().length === 0) throw new Error("Agent parameter is required")
    const agent = sanitizeAgent(input.agent)
    if (agent.length === 0) throw new Error("Agent parameter is required after sanitization")
    const reservation = await this.reserveSpawn(input.parentSessionId)
    const task: BackgroundTask = {
      id: `bg_${randomUUID().slice(0, 8)}`,
      rootSessionId: reservation.rootSessionID,
      parentSessionId: input.parentSessionId,
      spawnDepth: reservation.childDepth,
      description: input.description,
      prompt: input.prompt,
      agent,
      ...(input.category ? { category: input.category } : {}),
      ...(input.model ? { model: input.model } : {}),
      status: "pending",
      queuedAt: new Date(),
    }
    this.tasks.set(task.id, task)
    this.reservations.set(task.id, reservation)
    if (input.permissions && input.permissions.length > 0) this.permissions.set(task.id, input.permissions)
    this.launches.set(task.id, { linked: input.linked, onSessionCreated: input.onSessionCreated })
    const raw = this.rawKey(task)
    const queue = this.queues.get(raw) ?? []
    queue.push(task.id)
    this.queues.set(raw, queue)
    reservation.commit()
    void this.process(raw)
    return { ...task }
  }

  /**
   * Continues a finished task's session with a new prompt, as V1's `task_id` in the background does: the task waits for
   * a slot in its pool again and runs under the new parent. A running task or an unknown session is refused with V1's
   * message.
   */
  async resume(input: ResumeInput): Promise<BackgroundTask> {
    const task = this.getTaskBySession(input.sessionId)
    if (task === undefined) throw new Error(`Task not found for session: ${input.sessionId}`)
    if (!task.sessionId) throw new Error(`Task has no sessionID: ${task.id}`)
    if (task.status === "running") {
      throw new Error(
        `Task ${task.id} is currently running and cannot accept a continuation prompt. Wait for it to complete before resuming it with task_id.`,
      )
    }
    if (task.status === "pending") {
      throw new Error(
        `Task ${task.id} already has a continuation queued for admission and cannot accept another one. Wait for it to start and complete before resuming it with task_id.`,
      )
    }
    const removal = this.removals.get(task.id)
    if (removal) clearTimeout(removal)
    this.removals.delete(task.id)
    task.status = "pending"
    task.parentSessionId = input.parentSessionId
    task.prompt = input.prompt
    delete task.error
    delete task.completedAt
    const raw = this.rawKey(task)
    await this.pools.acquire(raw, task.id)
    task.status = "running"
    task.startedAt = new Date()
    try {
      await this.deps.session.prompt({
        sessionID: task.sessionId,
        text: input.prompt,
        metadata: { [SESSION_METADATA_KEY]: { internal: true, backgroundTaskID: task.id } },
      } as never)
    } catch (error) {
      this.finish(task, "interrupt", agentNotFound(messageOf(error), task.agent), true)
    }
    return { ...task }
  }

  /**
   * Cancels a pending or running task. A running task's session is interrupted first; if that fails the task keeps
   * running and this returns false, as in V1. OpenCode reports the interruption to the parent itself.
   */
  async cancel(id: string, options: { abortSession?: boolean; reason?: string } = {}): Promise<boolean> {
    const task = this.tasks.get(id)
    if (task === undefined || (task.status !== "pending" && task.status !== "running")) return false
    const raw = this.rawKey(task)
    if (task.status === "pending") {
      const queue = this.queues.get(raw)
      if (queue)
        this.queues.set(
          raw,
          queue.filter((queued) => queued !== id),
        )
      this.pools.cancelWaiter(raw, id)
      this.finish(task, "cancelled", options.reason, false)
      return true
    }
    if (options.abortSession !== false && task.sessionId) {
      this.cancelling.add(id)
      try {
        await this.deps.session.interrupt({ sessionID: task.sessionId } as never)
      } catch (error) {
        this.cancelling.delete(id)
        this.log(`[background] failed to interrupt ${task.sessionId}`, error)
        return false
      }
    }
    if (task.status !== "running") return false
    this.finish(task, "cancelled", options.reason, true)
    return true
  }

  async dispose(): Promise<void> {
    this.controller.abort()
    for (const timer of this.removals.values()) clearTimeout(timer)
    this.removals.clear()
    const running = [...this.tasks.values()].filter((task) => task.status === "running" && task.sessionId)
    await Promise.allSettled(running.map((task) => this.deps.session.interrupt({ sessionID: task.sessionId } as never)))
    this.pools.clear()
    await this.subscription
  }

  private rawKey(task: BackgroundTask): string {
    return task.model ? `${task.model.providerID}/${task.model.id}` : task.agent
  }

  private async process(raw: string): Promise<void> {
    if (this.processing.has(raw)) return
    this.processing.add(raw)
    try {
      for (;;) {
        const queue = this.queues.get(raw) ?? []
        const id = queue.shift()
        if (id === undefined) break
        const task = this.tasks.get(id)
        if (task === undefined) continue
        try {
          await this.pools.acquire(raw, id)
        } catch {
          continue
        }
        if (task.status !== "pending") {
          this.pools.release(raw)
          continue
        }
        try {
          await this.startTask(task, this.permissions.get(id) ?? [])
        } catch (error) {
          if (task.status === "pending" || task.status === "running") this.finish(task, "error", messageOf(error), true)
        }
      }
    } finally {
      this.processing.delete(raw)
    }
  }

  private async startTask(task: BackgroundTask, permissions: readonly PermissionRule[]): Promise<void> {
    const launch = this.launches.get(task.id)
    const linked = launch?.linked !== false
    const parent = linked
      ? undefined
      : ((await this.deps.session.get({ sessionID: task.parentSessionId } as never).catch(() => undefined)) as
          { location?: { directory?: string } } | undefined)
    const session = (await this.deps.session.create({
      ...(linked ? { parentID: task.parentSessionId } : {}),
      ...(parent?.location?.directory ? { location: { directory: parent.location.directory } } : {}),
      title: childSessionTitle(task.description, task.agent, task.category),
      agent: task.agent,
      ...(task.model ? { model: task.model } : {}),
      ...(permissions.length > 0 ? { permissions } : {}),
      metadata: { [SESSION_METADATA_KEY]: { parentSessionID: task.parentSessionId, backgroundTaskID: task.id } },
    } as never)) as unknown as { id?: string }
    if (!session?.id) throw new Error("Failed to create background session: API returned no session ID")
    if (task.status !== "pending") {
      await this.deps.session.interrupt({ sessionID: session.id } as never).catch(() => undefined)
      this.pools.release(this.rawKey(task))
      return
    }
    task.sessionId = session.id
    task.status = "running"
    task.startedAt = new Date()
    this.bySession.set(session.id, task.id)
    try {
      await launch?.onSessionCreated?.(session.id)
      await this.deps.session.prompt({
        sessionID: session.id,
        text: task.prompt,
        metadata: { [SESSION_METADATA_KEY]: { internal: true, backgroundTaskID: task.id } },
      } as never)
    } catch (error) {
      if (task.status !== "running") return
      this.finish(task, "interrupt", agentNotFound(messageOf(error), task.agent), true)
      await this.deps.session.interrupt({ sessionID: session.id } as never).catch(() => undefined)
    }
  }

  private async handleExecution(type: string, sessionID: string): Promise<void> {
    const task = this.getTaskBySession(sessionID)
    if (task === undefined || task.status !== "running") return
    if (type === "session.execution.interrupted" && this.cancelling.has(task.id)) return
    if (type === "session.execution.failed") {
      this.finish(task, "error", await this.lastError(sessionID), true)
      return
    }
    // V1 completes a task whose session was interrupted from outside, as well as one that finished.
    this.finish(task, "completed", undefined, true)
  }

  private async lastError(sessionID: string): Promise<string> {
    try {
      const entries = (await this.deps.session.context({ sessionID } as never)) as unknown as Array<{
        type?: string
        error?: { message?: string; data?: { message?: string }; name?: string; _tag?: string }
      }>
      const failed = [...entries].reverse().find((entry) => entry.type === "assistant" && entry.error)
      const error = failed?.error
      const message = error?.data?.message ?? error?.message
      const name = error?.name ?? error?._tag
      if (message) return name ? `${name}: ${message}` : message
    } catch (error) {
      this.log(`[background] could not read the error of ${sessionID}`, error)
    }
    return "Session error"
  }

  private finish(task: BackgroundTask, status: TaskStatus, error: string | undefined, holdsSlot: boolean): void {
    task.status = status
    task.completedAt = new Date()
    if (error !== undefined) task.error = error
    this.cancelling.delete(task.id)
    if (holdsSlot) this.pools.release(this.rawKey(task))
    this.reservations.get(task.id)?.release()
    this.reservations.delete(task.id)
    this.permissions.delete(task.id)
    this.launches.delete(task.id)
    this.scheduleRemoval(task)
  }

  // V1 keeps a finished task readable for `taskCleanupDelayMs`, then forgets it and deletes its session.
  private scheduleRemoval(task: BackgroundTask): void {
    const delay = this.deps.settings().taskCleanupDelayMs ?? DEFAULT_TASK_CLEANUP_DELAY_MS
    const existing = this.removals.get(task.id)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.removals.delete(task.id)
      this.tasks.delete(task.id)
      if (!task.sessionId) return
      this.bySession.delete(task.sessionId)
      void this.deps.session
        .remove({ sessionID: task.sessionId } as never)
        .catch((error: unknown) => this.log(`[background] failed to delete ${task.sessionId}`, error))
    }, delay)
    timer.unref?.()
    this.removals.set(task.id, timer)
  }

  private log(message: string, error?: unknown): void {
    if (this.deps.log) this.deps.log(message, error)
    else console.error(`[oh-my-openagent/v2] ${message}`, error ?? "")
  }
}
