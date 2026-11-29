import { afterEach, describe, expect, test } from "bun:test"
import { fakeHost, settle } from "./fake-host.test-helpers"
import { SESSION_METADATA_KEY, type BackgroundSettings } from "./limits"
import { BackgroundManager } from "./manager"

const managers: BackgroundManager[] = []
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.dispose()
})

function setup(settings: BackgroundSettings = {}, options: Parameters<typeof fakeHost>[0] = {}) {
  const host = fakeHost(options)
  host.add({ id: "ses_parent" })
  const manager = new BackgroundManager({
    session: host.session,
    events: host.events,
    settings: () => settings,
    log: () => {},
  })
  manager.start()
  managers.push(manager)
  return { host, manager }
}

const launch = (manager: BackgroundManager, prompt = "work", extra: Record<string, unknown> = {}) =>
  manager.launch({ description: "Find things", prompt, agent: "explore", parentSessionId: "ses_parent", ...extra })

describe("BackgroundManager", () => {
  test("#given a launch #then it returns a pending bg_ task at once and runs it in a child linked to the parent", async () => {
    const { host, manager } = setup()

    const task = await launch(manager, "find the marker", {
      model: { providerID: "omo-qa-mock", id: "mock-1" },
      category: "quick",
      permissions: [{ action: "question", resource: "*", effect: "deny" }],
    })
    expect(task).toMatchObject({ status: "pending", agent: "explore", spawnDepth: 1, rootSessionId: "ses_parent" })
    expect(task.id).toMatch(/^bg_[0-9a-f]{8}$/)
    await settle(() => manager.getTask(task.id)?.status === "running")

    const child = host.created()[0]
    expect(child).toMatchObject({
      parentID: "ses_parent",
      title: "[quick] Find things (@explore subagent)",
      agent: "explore",
      model: { providerID: "omo-qa-mock", id: "mock-1" },
      permissions: [{ action: "question", resource: "*", effect: "deny" }],
      metadata: { [SESSION_METADATA_KEY]: { parentSessionID: "ses_parent", backgroundTaskID: task.id } },
    })
    expect(child?.prompts[0]).toMatchObject({ text: "find the marker" })
    expect(manager.getTaskBySession(child?.id as string)?.id).toBe(task.id)
  })

  test("#given the child finishes or fails #then the task completes or errors with the session's error", async () => {
    const { host, manager } = setup()
    const done = await launch(manager)
    const failed = await launch(manager)
    await settle(() => host.created().length === 2)
    const [doneChild, failedChild] = host.created()

    host.reply(doneChild?.id as string, "found it")
    failedChild?.entries.push({
      id: "msg_x",
      type: "assistant",
      error: { name: "ProviderError", data: { message: "rate limited" } },
    })
    host.emit("session.execution.failed", failedChild?.id as string)
    await settle(() => manager.getTask(failed.id)?.status === "error")

    expect(manager.getTask(done.id)).toMatchObject({ status: "completed" })
    expect(manager.getTask(failed.id)).toMatchObject({ status: "error", error: "ProviderError: rate limited" })
  })

  test("#given a full pool #then the next task waits pending, and starts when the slot frees", async () => {
    const { host, manager } = setup({ defaultConcurrency: 1 })
    const first = await launch(manager)
    const second = await launch(manager)
    await settle(() => host.created().length === 1)

    expect(manager.getTask(second.id)?.status).toBe("pending")
    host.reply(host.created()[0]?.id as string, "first done")
    await settle(() => manager.getTask(second.id)?.status === "running")

    expect(manager.getTask(first.id)?.status).toBe("completed")
    expect(host.created()).toHaveLength(2)
  })

  test("#given a cancel #then a pending task leaves the queue and a running one's session is interrupted", async () => {
    const { host, manager } = setup({ defaultConcurrency: 1 })
    const running = await launch(manager)
    const pending = await launch(manager)
    await settle(() => manager.getTask(running.id)?.status === "running")

    expect(await manager.cancel(pending.id)).toBe(true)
    expect(await manager.cancel(running.id)).toBe(true)
    expect(manager.getTask(pending.id)?.status).toBe("cancelled")
    expect(manager.getTask(running.id)?.status).toBe("cancelled")
    expect(host.interrupted).toEqual([host.created()[0]?.id])
    expect(await manager.cancel(running.id)).toBe(false)
    expect(host.created()).toHaveLength(1)
  })

  test("#given an interrupt that fails #then the task keeps running and cancel returns false, as in V1", async () => {
    const { manager } = setup({}, { failInterrupt: true })
    const task = await launch(manager)
    await settle(() => manager.getTask(task.id)?.status === "running")

    expect(await manager.cancel(task.id)).toBe(false)
    expect(manager.getTask(task.id)?.status).toBe("running")
  })

  test("#given a prompt that fails for an unknown agent #then the task is interrupted with V1's message", async () => {
    const { manager } = setup({}, { failPrompt: "agent.name is undefined" })
    const task = await launch(manager)
    await settle(() => manager.getTask(task.id)?.status === "interrupt")

    expect(manager.getTask(task.id)?.error).toBe(
      'Agent "explore" not found. Make sure the agent is registered in your opencode.json or provided by a plugin.',
    )
  })

  test("#given V1's agent validation #then empty agent names are refused", async () => {
    const { manager } = setup()
    await expect(launch(manager, "x", { agent: "  " })).rejects.toThrow("Agent parameter is required")
    await expect(launch(manager, "x", { agent: "//" })).rejects.toThrow(
      "Agent parameter is required after sanitization",
    )
    expect((await launch(manager, "x", { agent: '"explore"' })).agent).toBe("explore")
  })

  test("#given maxDepth and maxLiveDescendantsPerRoot #then spawns past them are blocked and finished tasks free a slot", async () => {
    const { host, manager } = setup({ maxDepth: 1, maxLiveDescendantsPerRoot: 1 })
    host.add({ id: "ses_nested_parent", parentID: "ses_parent" })

    await expect(
      manager.launch({ description: "d", prompt: "p", agent: "explore", parentSessionId: "ses_nested_parent" }),
    ).rejects.toThrow("child depth 2 exceeds background_task.maxDepth=1")
    const first = await launch(manager)
    await expect(launch(manager)).rejects.toThrow("already has 1 live descendants")
    await settle(() => host.created().length === 1)
    host.reply(host.created()[0]?.id as string, "done")
    await settle(() => manager.getTask(first.id)?.status === "completed")

    expect((await launch(manager)).status).toBe("pending")
  })

  test("#given a finished task #then it is forgotten and its session deleted after taskCleanupDelayMs", async () => {
    const { host, manager } = setup({ taskCleanupDelayMs: 20 })
    const task = await launch(manager)
    await settle(() => host.created().length === 1)
    const child = host.created()[0]?.id as string
    host.reply(child, "done")

    await settle(() => host.removed.length === 1)
    expect(host.removed).toEqual([child])
    expect(manager.getTask(task.id)).toBeUndefined()
  })

  test("#given sync children #then they share the background pools", async () => {
    const { manager } = setup({ defaultConcurrency: 1 })
    await manager.acquireSync("explore")
    let acquired = false
    const waiting = manager.acquireSync("explore").then(() => void (acquired = true))
    await settle(() => false)
    expect(acquired).toBe(false)
    manager.releaseSync("explore")
    await waiting
    expect(acquired).toBe(true)
  })

  test("#given tasks launched from a child's session #then descendantTasks finds them too", async () => {
    const { host, manager } = setup()
    const top = await launch(manager)
    await settle(() => manager.getTask(top.id)?.sessionId !== undefined)
    const nested = await manager.launch({
      description: "nested",
      prompt: "p",
      agent: "explore",
      parentSessionId: manager.getTask(top.id)?.sessionId as string,
    })

    expect(manager.descendantTasks("ses_parent").map((task) => task.id)).toEqual([top.id, nested.id])
    expect(host.created().length).toBeGreaterThan(0)
  })
})
