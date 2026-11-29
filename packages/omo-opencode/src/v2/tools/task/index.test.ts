import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DelegatedSystemText } from "../../delegation/system-hook"
import { fakeHost, settle, toolContext } from "../../managers/background/fake-host.test-helpers"
import { SESSION_METADATA_KEY } from "../../managers/background/limits"
import { BackgroundManager } from "../../managers/background/manager"
import { delegatedPermissions } from "../../delegation/permissions"
import { createTaskTool, type TaskSettings } from "./index"

let root: string
let previousHome: string | undefined
const managers: BackgroundManager[] = []
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-v2-task-"))
  previousHome = process.env.HOME
  process.env.HOME = root
})
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.dispose()
  process.env.HOME = previousHome
  rmSync(root, { recursive: true, force: true })
})

const AGENTS = [
  { id: "sisyphus-junior", name: "Sisyphus-Junior", mode: "subagent" },
  { id: "explore", name: "Explore", mode: "subagent" },
]

function setup(overrides: Partial<TaskSettings> = {}, hostOptions: Parameters<typeof fakeHost>[0] = {}) {
  const host = fakeHost(hostOptions)
  host.add({ id: "ses_parent", location: { directory: root } })
  const manager = new BackgroundManager({
    session: host.session,
    events: host.events,
    settings: () => ({}),
    log: () => {},
  })
  manager.start()
  managers.push(manager)
  const system = new DelegatedSystemText()
  const settings: TaskSettings = {
    categories: {
      quick: { model: "mock/one", prompt_append: "CATEGORY-APPEND", fallback_models: ["mock/two"] },
      shaky: { model: "mock/one", is_unstable_agent: true },
    },
    agents: { explore: { model: "mock/one" } },
    catalog: { available: new Set(["mock/one", "mock/two"]), variants: () => undefined },
    skills: { directory: root },
    taskCleanupDelayMs: 60_000,
    ...overrides,
  }
  const ctx = {
    session: host.session,
    agent: { list: async () => ({ data: AGENTS }) },
    skill: { list: async () => ({ data: [] }) },
    location: { directory: root },
  }
  const tool = createTaskTool({ ctx: ctx as never, manager, system, settings: () => settings })
  const run = (input: Record<string, unknown>) =>
    tool.execute(input as never, toolContext()).then((result) => String(result.content))
  return { host, manager, system, run, tool }
}

const childAt = (host: ReturnType<typeof fakeHost>, index: number) => host.created()[index]

describe("task", () => {
  test("#given a sync category task #then Sisyphus-Junior answers in an unlinked child with the category's system text", async () => {
    const { host, system, run } = setup()
    const running = run({ category: "quick", description: "Fix it", prompt: "fix the bug" })
    await settle(() => (childAt(host, 0)?.prompts.length ?? 0) === 1)
    const child = childAt(host, 0)
    expect(system.get(child?.id as string)).toContain("CATEGORY-APPEND")
    host.reply(child?.id as string, "Fixed.", "sisyphus-junior")
    const output = await running

    expect(output).toStartWith("Task completed in ")
    expect(output).toContain("Agent: Sisyphus-Junior (category: quick)\nModel: mock/one (category: quick)")
    expect(output).toContain(`---\n\nFixed.\n\n<task_metadata>\nsession_id: ${child?.id}\ntask_id: ${child?.id}`)
    expect(child).toMatchObject({
      title: "[quick] Fix it (@Sisyphus-Junior subagent)",
      agent: "sisyphus-junior",
      model: { providerID: "mock", id: "one" },
      metadata: { [SESSION_METADATA_KEY]: { parentSessionID: "ses_parent" } },
    })
    expect(child?.parentID).toBeUndefined()
    expect(child?.prompts[0]).toMatchObject({ text: "fix the bug" })
  })

  test("#given a retryable model error #then the task retries on the next fallback model in a new child", async () => {
    const { host, run } = setup()
    const running = run({ category: "quick", prompt: "fix" })
    await settle(() => (childAt(host, 0)?.prompts.length ?? 0) === 1)
    const first = childAt(host, 0)
    host.fail(first?.id as string, { name: "APIError", message: "429 rate limit exceeded" })
    await settle(() => (childAt(host, 1)?.prompts.length ?? 0) === 1)
    host.reply(childAt(host, 1)?.id as string, "Fixed on fallback.", "sisyphus-junior")

    expect(await running).toContain("Fixed on fallback.")
    expect(childAt(host, 1)?.model).toEqual({ providerID: "mock", id: "two" })
  })

  test("#given a background subagent task #then a linked child is launched and V1's launch text names it", async () => {
    const { host, run } = setup()
    const output = await run({
      subagent_type: "explore",
      description: "Look around",
      prompt: "explore",
      run_in_background: true,
    })

    expect(output).toStartWith("Background task launched.\n\nBackground Task ID: bg_")
    expect(output).toContain("Agent: explore\nStatus: pending")
    expect(output).toContain("Wait for <background-result> notification first.")
    expect(childAt(host, 0)?.parentID).toBe("ses_parent")
  })

  test("#given task_id #then the sync child continues and only its new answer is returned", async () => {
    const { host, run } = setup()
    const first = run({ category: "quick", prompt: "first" })
    await settle(() => (childAt(host, 0)?.prompts.length ?? 0) === 1)
    const child = childAt(host, 0)?.id as string
    host.reply(child, "First answer.", "sisyphus-junior")
    await first
    const continued = run({ task_id: child, prompt: "second" })
    await settle(() => (host.sessions.get(child)?.prompts.length ?? 0) === 2)
    host.reply(child, "Second answer.", "sisyphus-junior")
    const output = await continued

    expect(output).toStartWith("Task continued and completed in ")
    expect(output).toContain("Second answer.")
    expect(output).not.toContain("First answer.")
    expect(await run({ task_id: "ses_gone", prompt: "x" })).toStartWith("Error: Session ses_gone no longer exists")
  })

  test("#given an unstable category called synchronously #then it runs as a monitored, unlinked background task", async () => {
    const { host, run } = setup()
    const running = run({ category: "shaky", prompt: "risky" })
    await settle(() => (childAt(host, 0)?.prompts.length ?? 0) === 1)
    host.reply(childAt(host, 0)?.id as string, "Survived.", "sisyphus-junior")
    const output = await running

    expect(output).toStartWith("SUPERVISED TASK COMPLETED SUCCESSFULLY")
    expect(output).toContain("RESULT:\n\nSurvived.")
    expect(childAt(host, 0)?.parentID).toBeUndefined()
  })

  test("#given invalid requests #then V1's errors are returned", async () => {
    const { run } = setup()
    expect(await run({ prompt: "x" })).toBe("Invalid arguments: Must provide either category or subagent_type.")
    expect(await run({ category: "nonsense", prompt: "x" })).toStartWith('Unknown category: "nonsense". Available: ')
    expect(await run({ subagent_type: "nobody", prompt: "x" })).toBe(
      'Unknown agent: "nobody". Available agents: explore, sisyphus-junior',
    )
    expect(await run({ category: "quick", prompt: "x", load_skills: ["nope"] })).toStartWith("Skills not found: nope.")
  })
})

test("#given delegated agents #then the child sessions get V1's tool restrictions as deny rules", () => {
  const actions = (agent: string, allowTask = false) =>
    delegatedPermissions(agent, { allowTask }).map((rule) => rule.action)
  expect(actions("Sisyphus-Junior")).toEqual(["question", "task", "subagent", "subagent_sync"])
  expect(actions("explore")).toEqual([
    "question",
    "task",
    "write",
    "edit",
    "call_omo_agent",
    "subagent",
    "subagent_sync",
  ])
  expect(actions("plan", true)).toEqual(["question"])
  expect(
    delegatedPermissions("oracle", { allowTask: true, tools: { webfetch: false } }).map((rule) => rule.action),
  ).toContain("webfetch")
})
