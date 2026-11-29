import { afterEach, describe, expect, test } from "bun:test"
import { fakeHost, settle, toolContext } from "../../managers/background/fake-host.test-helpers"
import { BackgroundManager } from "../../managers/background/manager"
import { createBackgroundTools } from "./index"

const managers: BackgroundManager[] = []
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.dispose()
})

function setup(settings = {}) {
  const host = fakeHost()
  host.add({ id: "ses_parent" })
  const manager = new BackgroundManager({
    session: host.session,
    events: host.events,
    settings: () => settings,
    log: () => {},
  })
  manager.start()
  managers.push(manager)
  const tools = createBackgroundTools({ session: host.session }, manager)
  const run = async (name: string, input: Record<string, unknown>) =>
    String((await tools.find((tool) => tool.name === name)?.execute(input as never, toolContext()))?.content)
  return { host, manager, run }
}

const launch = (manager: BackgroundManager, description = "Find things") =>
  manager.launch({ description, prompt: "work", agent: "explore", parentSessionId: "ses_parent" })

describe("background_output", () => {
  test("#given a finished task #then its result is read by task id or by its session id", async () => {
    const { host, manager, run } = setup()
    const task = await launch(manager)
    await settle(() => host.created().length === 1)
    const child = host.created()[0]?.id as string
    host.reply(child, "Found it.")
    await settle(() => manager.getTask(task.id)?.status === "completed")

    expect(await run("background_output", { task_id: task.id })).toEndWith("---\n\nFound it.")
    expect(await run("background_output", { task_id: child })).toContain("(No new output since last check)")
  })

  test("#given block #then it waits for the task to finish, or reports the timeout", async () => {
    const { host, manager, run } = setup()
    const task = await launch(manager)
    await settle(() => host.created().length === 1)
    const waiting = run("background_output", { task_id: task.id, block: true, timeout: 5000 })
    host.reply(host.created()[0]?.id as string, "late answer")
    expect(await waiting).toEndWith("late answer")

    const slow = await launch(manager, "Slow")
    await settle(() => manager.getTask(slow.id)?.status === "running")
    expect(await run("background_output", { task_id: slow.id, block: true, timeout: 150 })).toContain(
      "> **Timed out waiting** after 150ms. Task is still running; showing latest available output.",
    )
  })

  test("#given unknown ids #then V1's not-found texts are returned", async () => {
    const { run } = setup()
    expect(await run("background_output", { task_id: "bg_missing" })).toBe("Task not found: bg_missing")
    expect(await run("background_output", { task_id: "ses_missing" })).toContain(
      'To inspect this session directly, use `session_read(session_id="ses_missing")`',
    )
  })
})

describe("background_cancel", () => {
  test("#given one task #then it is cancelled with V1's texts and errors", async () => {
    const { manager, run } = setup({ defaultConcurrency: 1 })
    const running = await launch(manager)
    const pending = await launch(manager, "Queued")
    await settle(() => manager.getTask(running.id)?.status === "running")

    expect(await run("background_cancel", {})).toBe(
      "[ERROR] Invalid arguments: Either provide a taskId or set all=true to cancel all running tasks.",
    )
    expect(await run("background_cancel", { taskId: "bg_nope" })).toBe("[ERROR] Task not found: bg_nope")
    expect(await run("background_cancel", { taskId: pending.id })).toBe(
      `Pending task cancelled successfully\n\nTask ID: ${pending.id}\nDescription: Queued\nStatus: cancelled`,
    )
    expect(await run("background_cancel", { taskId: running.id })).toStartWith("Task cancelled successfully")
    expect(await run("background_cancel", { taskId: running.id })).toBe(
      '[ERROR] Cannot cancel task: current status is "cancelled".\nOnly running or pending tasks can be cancelled.',
    )
  })

  test("#given all=true #then every live descendant task is cancelled and listed", async () => {
    const { manager, run } = setup({ defaultConcurrency: 1 })
    const running = await launch(manager)
    const pending = await launch(manager, "Queued")
    await settle(() => manager.getTask(running.id)?.status === "running")
    const sessionID = manager.getTask(running.id)?.sessionId

    const output = await run("background_cancel", { all: true })

    expect(output).toStartWith("Cancelled 2 background task(s):")
    expect(output).toContain(`| \`${running.id}\` | Find things | running | \`${sessionID}\` |`)
    expect(output).toContain(`| \`${pending.id}\` | Queued | pending | (not started) |`)
    expect(output).toContain(`Continuable sessions:\n- \`${sessionID}\` (Find things)`)
    expect(await run("background_cancel", { all: true })).toBe("No running or pending background tasks to cancel.")
  })
})
