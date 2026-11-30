import type { ConcurrencySettings } from "./concurrency"

/** The `background_task` keys the V2 background manager reads. */
export type BackgroundSettings = ConcurrencySettings & {
  maxDepth?: number
  maxLiveDescendantsPerRoot?: number
  taskCleanupDelayMs?: number
  syncPollTimeoutMs?: number
  staleTimeoutMs?: number
  maxToolCalls?: number
  circuitBreaker?: { enabled?: boolean; maxToolCalls?: number; consecutiveThreshold?: number }
}

export const DEFAULT_MAX_DEPTH = 3
export const DEFAULT_MAX_LIVE_DESCENDANTS_PER_ROOT = 24
export const DEFAULT_TASK_CLEANUP_DELAY_MS = 600_000

/** The metadata key under which oh-my-openagent records its own links on the sessions it creates. */
export const SESSION_METADATA_KEY = "oh-my-openagent"

export type SpawnContext = { rootSessionID: string; parentDepth: number; childDepth: number }

type SessionLookup = (
  sessionID: string,
) => Promise<{ parentID?: string; metadata?: Record<string, unknown> } | undefined>

// A session's parent: OpenCode's own link, or the one oh-my-openagent records on the unlinked sessions it creates.
function parentOf(session: { parentID?: string; metadata?: Record<string, unknown> }): string | undefined {
  if (session.parentID) return session.parentID
  const own = session.metadata?.[SESSION_METADATA_KEY]
  if (own === null || typeof own !== "object") return undefined
  const parent = (own as Record<string, unknown>).parentSessionID
  return typeof parent === "string" && parent.length > 0 ? parent : undefined
}

/** Where a new child of `parentSessionID` sits: its root session and depth, walking the parent chain as V1 does. */
export async function resolveSpawnContext(parentSessionID: string, lookup: SessionLookup): Promise<SpawnContext> {
  const visited = new Set<string>()
  let current = parentSessionID
  let parentDepth = 0
  for (;;) {
    if (visited.has(current)) throw new Error(`Detected a session parent cycle while resolving ${parentSessionID}`)
    visited.add(current)
    let parent: string | undefined
    try {
      const session = await lookup(current)
      if (session === undefined) throw new Error("No session data returned")
      parent = parentOf(session)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(
        `Subagent spawn blocked: failed to resolve session lineage for ${parentSessionID}, so background_task.maxDepth cannot be enforced safely. ${reason}`,
      )
    }
    if (parent === undefined) return { rootSessionID: current, parentDepth, childDepth: parentDepth + 1 }
    current = parent
    parentDepth += 1
  }
}

export function maxDepthError(context: SpawnContext, parentSessionID: string, maxDepth: number): Error {
  return new Error(
    `Subagent spawn blocked: child depth ${context.childDepth} exceeds background_task.maxDepth=${maxDepth}. Parent session: ${parentSessionID}. Root session: ${context.rootSessionID}. Continue in an existing subagent session instead of spawning another.`,
  )
}

export function maxDescendantsError(
  rootSessionID: string,
  count: number,
  maxDescendants: number,
  parentSessionID: string,
): Error {
  return new Error(
    `Subagent spawn blocked: root session ${rootSessionID} already has ${count} live descendants, reaching background_task.maxLiveDescendantsPerRoot=${maxDescendants}. Parent session: ${parentSessionID}.`,
  )
}
