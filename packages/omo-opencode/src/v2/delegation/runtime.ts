import type { Context } from "@opencode/plugin/promise/plugin"
import { AGENT_MODEL_REQUIREMENTS, CATEGORY_MODEL_REQUIREMENTS, type FallbackEntry } from "@oh-my-opencode/model-core"
import { ConcurrencyPools } from "../managers/background/concurrency"
import { SESSION_METADATA_KEY, type BackgroundSettings } from "../managers/background/limits"
import { agentKey } from "./subagents"

const POLL_MS = 15_000
const DEFAULT_STALE_TIMEOUT_MS = 2_700_000
const DEFAULT_MAX_TOOL_CALLS = 4_000
const DEFAULT_CONSECUTIVE_THRESHOLD = 20

type SessionInfo = {
  id: string
  parentID?: string
  agent?: string
  metadata?: Record<string, unknown>
  time?: { created?: number; updated?: number }
  model?: { providerID: string; id: string }
}

type Tracked = {
  /** The session that started this child, undefined when OpenCode or a user started the session itself. */
  parentID?: string
  delegated: boolean
  started: number
  lastActivity: number
  acquired: boolean
  holdKey?: string
  nextModel?: { providerID: string; id: string; variant?: string }
  toolCalls: number
  signature?: string
  consecutive: number
  stalled: boolean
}

export type RuntimeSettings = {
  background: BackgroundSettings
  /** The model chain a session's agent retries down when its model fails, as V1's fallback chains define them. */
  chainFor: (agent: string) => readonly FallbackEntry[] | undefined
}

/** V1's fallback chain for an agent or category name. */
export function chainForAgentOrCategory(agent: string | undefined): readonly FallbackEntry[] | undefined {
  if (!agent) return undefined
  const key = agentKey(agent)
  return CATEGORY_MODEL_REQUIREMENTS[key]?.fallbackChain ?? AGENT_MODEL_REQUIREMENTS[key]?.fallbackChain
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined)
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

// V1's progress line while sibling background tasks are still running.
function progressLine(remaining: number): string {
  return `<background-result kind="subagent" state="running">\n${remaining} task${remaining === 1 ? "" : "s"} still in progress. You WILL be notified when ALL complete.\nDo NOT poll - continue productive work.\n</background-result>`
}

/**
 * What V1 built around delegated sessions, on OpenCode 2's hooks (D-032): per-model concurrency pools (`model.request`),
 * batched notices (the parent's `context` keeps intermediate results behind a progress line until its siblings finish),
 * a supervisor that interrupts stalled children and refuses tool-call loops (`execute.before`), and per-error fallback
 * chains (`retry`, then `switchModel` and a resuming message).
 */
export class SessionRuntime {
  private readonly tracked = new Map<string, Tracked>()
  private readonly children = new Map<string, Set<string>>()
  private readonly running = new Set<string>()
  private readonly held = new Map<string, { parentID: string; failed: boolean }>()
  private readonly pools: ConcurrencyPools
  private readonly controller = new AbortController()
  private poller: ReturnType<typeof setInterval> | undefined
  private subscription: Promise<void> | undefined

  constructor(
    private readonly ctx: Pick<Context, "session" | "event" | "tool">,
    private readonly settings: () => RuntimeSettings,
  ) {
    this.pools = new ConcurrencyPools(() => this.settings().background)
  }

  async start(): Promise<{ dispose: () => Promise<void> }> {
    const hooks = await Promise.all([
      this.ctx.session.hook("model.request", (input) => this.gate(input)),
      this.ctx.session.hook("context", (input) => this.batch(input)),
      this.ctx.session.hook("retry", (input) => this.decideRetry(input)),
      this.ctx.tool.hook("execute.before", (input) => this.refuse(input)),
    ])
    this.subscription = this.consume()
    this.poller = setInterval(() => void this.checkStalls(), POLL_MS)
    this.poller.unref?.()
    return {
      dispose: async () => {
        this.controller.abort()
        if (this.poller) clearInterval(this.poller)
        this.pools.clear()
        await this.subscription
        for (const hook of hooks) await hook.dispose()
      },
    }
  }

  private async info(sessionID: string): Promise<SessionInfo | undefined> {
    return (await this.ctx.session.get({ sessionID } as never).catch(() => undefined)) as SessionInfo | undefined
  }

  // A child is delegated when it carries oh-my-openagent's link (an unlinked session we created) or has a parent.
  private async track(sessionID: string): Promise<Tracked | undefined> {
    const existing = this.tracked.get(sessionID)
    if (existing) return existing
    const session = await this.info(sessionID)
    if (!session) return undefined
    const own = record(session.metadata?.[SESSION_METADATA_KEY])
    const ownParent = text(own?.parentSessionID)
    const delegated = session.parentID !== undefined || ownParent !== undefined
    const tracked: Tracked = {
      ...((ownParent ?? session.parentID) ? { parentID: ownParent ?? session.parentID } : {}),
      delegated,
      started: session.time?.created ?? Date.now(),
      lastActivity: session.time?.updated ?? Date.now(),
      acquired: false,
      toolCalls: 0,
      consecutive: 0,
      stalled: false,
    }
    this.tracked.set(sessionID, tracked)
    if (tracked.parentID) {
      const siblings = this.children.get(tracked.parentID) ?? new Set<string>()
      siblings.add(sessionID)
      this.children.set(tracked.parentID, siblings)
    }
    return tracked
  }

  private async consume(): Promise<void> {
    try {
      for await (const event of this.ctx.event.subscribe({
        types: [
          "session.created",
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.deleted",
        ] as never,
        signal: this.controller.signal,
      })) {
        const type = (event as { type: string }).type
        const data = record((event as { data?: unknown }).data)
        const sessionID = text(data?.sessionID) ?? text(record(data?.info)?.id)
        if (!sessionID) continue
        await this.onEvent(type, sessionID)
      }
    } catch (error) {
      if (!this.controller.signal.aborted)
        console.error("[oh-my-openagent/v2] session runtime subscription ended", error)
    }
  }

  private async onEvent(type: string, sessionID: string): Promise<void> {
    if (type === "session.deleted") {
      this.finish(sessionID)
      return
    }
    const tracked = await this.track(sessionID)
    if (!tracked) return
    tracked.lastActivity = Date.now()
    if (type === "session.execution.started") {
      this.running.add(sessionID)
      return
    }
    if (type === "session.created") return
    this.running.delete(sessionID)
    const next = tracked.nextModel
    this.finish(sessionID)
    const failed = type === "session.execution.failed"
    if (tracked.parentID) {
      this.held.set(sessionID, { parentID: tracked.parentID, failed })
      const siblings = [...(this.children.get(tracked.parentID) ?? [])]
      if (failed || !siblings.some((sibling) => this.running.has(sibling))) {
        for (const [child, entry] of this.held) if (entry.parentID === tracked.parentID) this.held.delete(child)
      }
    }
    if (next) await this.fallback(sessionID, next)
  }

  private finish(sessionID: string): void {
    const tracked = this.tracked.get(sessionID)
    this.running.delete(sessionID)
    if (!tracked) return
    if (tracked.acquired) this.pools.release(tracked.holdKey as string)
    this.tracked.delete(sessionID)
  }

  // --- concurrency (V1's pools, keyed by the child's model) ---

  private async gate(input: {
    sessionID: string
    model: { providerID: string; id: string }
    kind?: string
  }): Promise<void> {
    if (input.kind !== undefined && input.kind !== "primary") return
    const tracked = await this.track(input.sessionID)
    if (!tracked?.delegated || tracked.acquired) return
    const key = `${input.model.providerID}/${input.model.id}`
    await this.pools.acquire(key, input.sessionID)
    const current = this.tracked.get(input.sessionID)
    if (!current) {
      this.pools.release(key)
      return
    }
    current.acquired = true
    current.holdKey = key
  }

  // --- batched notices (the parent sees a progress line until its last sibling finishes) ---

  private batch(input: { sessionID: string; messages: readonly unknown[] }): void {
    const pending = [...this.held.values()].filter((entry) => entry.parentID === input.sessionID)
    if (pending.length === 0) return
    const heldIDs = new Set([...this.held].filter(([, entry]) => entry.parentID === input.sessionID).map(([id]) => id))
    const siblings = this.children.get(input.sessionID) ?? new Set<string>()
    const remaining = [...siblings].filter((sibling) => this.running.has(sibling)).length
    for (const message of input.messages) {
      const entry = message as { metadata?: Record<string, unknown>; content?: unknown }
      const childID = text(entry.metadata?.childID)
      if (!childID || !heldIDs.has(childID) || entry.metadata?.source !== "subagent") continue
      const line = progressLine(Math.max(remaining, 1))
      if (Array.isArray(entry.content)) {
        for (const part of entry.content) {
          const textPart = part as { type?: string; text?: string }
          if (textPart.type === "text") textPart.text = line
        }
      }
    }
  }

  // --- per-error fallback chains ---

  private async decideRetry(input: {
    sessionID: string
    agent?: string
    model: { providerID: string; id: string }
    error: unknown
    decision: { retry: boolean }
  }): Promise<void> {
    const tracked = await this.track(input.sessionID)
    if (!tracked) return
    const chain = this.settings().chainFor(input.agent ?? "")
    if (!chain || chain.length === 0) return
    const next = this.nextEntry(chain, input.model.providerID, input.model.id)
    if (!next) return
    input.decision.retry = false
    tracked.nextModel = next
  }

  // The first chain rung after the current model: its own provider when it lists one, else its first provider.
  private nextEntry(chain: readonly FallbackEntry[], providerID: string, modelID: string) {
    const same = (model: string) =>
      model.toLowerCase().replaceAll(".", "-") === modelID.toLowerCase().replaceAll(".", "-")
    for (const [index, entry] of chain.entries()) {
      const provider = entry.providers.includes(providerID) ? providerID : entry.providers[0]
      if (provider === undefined) continue
      if (index === 0 && provider === providerID && same(entry.model)) continue
      return { providerID: provider, id: entry.model, ...(entry.variant ? { variant: entry.variant } : {}) }
    }
    return undefined
  }

  private async fallback(sessionID: string, next: { providerID: string; id: string; variant?: string }): Promise<void> {
    await this.ctx.session.switchModel({ sessionID, model: next } as never).catch(() => undefined)
    await this.ctx.session
      .synthetic({
        sessionID,
        text: `The previous model failed; continue the task from where it stopped, now on ${next.providerID}/${next.id}.`,
        delivery: "steer",
        resume: true,
        metadata: { [SESSION_METADATA_KEY]: { internal: true } },
      } as never)
      .catch(() => undefined)
  }

  // --- supervisor: stalled children and tool-call loops ---

  private async checkStalls(): Promise<void> {
    const staleTimeout = this.settings().background.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS
    const now = Date.now()
    for (const [sessionID, tracked] of [...this.tracked]) {
      if (!tracked.delegated || tracked.stalled || !this.running.has(sessionID)) continue
      const session = await this.info(sessionID)
      const updated = session?.time?.updated ?? tracked.lastActivity
      if (updated > tracked.lastActivity) tracked.lastActivity = updated
      if (now - Math.max(tracked.lastActivity, tracked.started) < staleTimeout) continue
      tracked.stalled = true
      console.error(
        `[oh-my-openagent/v2] subagent session ${sessionID} produced no activity for ${staleTimeout}ms; interrupting it`,
      )
      await this.ctx.session.interrupt({ sessionID } as never).catch(() => undefined)
    }
  }

  private async refuse(input: { sessionID: string; tool: string; input: unknown }): Promise<void> {
    const tracked = await this.track(input.sessionID)
    if (!tracked?.delegated) return
    const { maxToolCalls, consecutiveThreshold } = this.loopSettings()
    tracked.toolCalls += 1
    if (maxToolCalls > 0 && tracked.toolCalls > maxToolCalls) {
      throw new Error(
        `Subagent exceeded maximum tool call limit (${maxToolCalls}). This usually indicates an infinite loop. The task was automatically cancelled to prevent excessive token usage.`,
      )
    }
    const signature = `${input.tool}::${JSON.stringify(input.input ?? null)}`
    if (signature === tracked.signature) tracked.consecutive += 1
    else {
      tracked.signature = signature
      tracked.consecutive = 1
    }
    if (consecutiveThreshold > 0 && tracked.consecutive >= consecutiveThreshold) {
      throw new Error(
        `Subagent called ${input.tool} ${tracked.consecutive} consecutive times (threshold: ${consecutiveThreshold}). This usually indicates an infinite loop. The task was automatically cancelled to prevent excessive token usage.`,
      )
    }
  }

  private loopSettings(): { maxToolCalls: number; consecutiveThreshold: number } {
    const breaker = record(this.settings().background.circuitBreaker)
    return {
      maxToolCalls:
        (typeof breaker?.maxToolCalls === "number" ? breaker.maxToolCalls : this.settings().background.maxToolCalls) ??
        DEFAULT_MAX_TOOL_CALLS,
      consecutiveThreshold:
        (typeof breaker?.consecutiveThreshold === "number" ? breaker.consecutiveThreshold : undefined) ??
        DEFAULT_CONSECUTIVE_THRESHOLD,
    }
  }
}
