import type { Context } from "@opencode/plugin/promise/plugin"

const ACTIVITY_POLL_MS = 2000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Waits for a delegated session to go idle within V1's inactivity window, which restarts whenever the session updates.
 * Stops early when the caller's call is aborted.
 */
export async function waitForIdle(
  sessions: Pick<Context["session"], "wait" | "get">,
  sessionID: string,
  signal: AbortSignal,
  windowMs: number,
): Promise<"idle" | "aborted" | "timeout"> {
  let settled = false
  const idle = sessions.wait({ sessionID } as never).then(() => {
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
    const info = (await sessions.get({ sessionID } as never).catch(() => undefined)) as
      { time?: { updated?: number } } | undefined
    const updated = info?.time?.updated ?? 0
    if (updated > lastUpdate) {
      lastUpdate = updated
      deadline = Date.now() + windowMs
    }
  }
  return "idle"
}
