import { afterEach, describe, expect, test } from "bun:test"
import { fakeHost, settle, toolContext } from "../../managers/background/fake-host.test-helpers"
import { SESSION_METADATA_KEY } from "../../managers/background/limits"
import { BackgroundManager } from "../../managers/background/manager"
import { createSubagentSyncTool, type SubagentSyncSettings } from "./index"

const managers: BackgroundManager[] = []
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.dispose()
})

const AGENTS = [
  { id: "sisyphus", mode: "primary" },
  { id: "quick", mode: "subagent", model: { providerID: "mock", id: "one" } },
  { id: "shaky", mode: "subagent", model: { providerID: "mock", id: "one" } },
  { id: "explore", mode: "subagent", model: { providerID: "google", id: "gemini-4-argon" } },
]

function setup(options: { deny?: boolean } = {}) {
  const host = fakeHost()
  host.add({ id: "ses_parent", location: { directory: "/work" } })
  const manager = new BackgroundManager({
    session: host.session,
    events: host.events,
    settings: () => ({}),
    log: () => {},
  })
  manager.start()
  managers.push(manager)
  const asserted: unknown[] = []
  const settings: SubagentSyncSettings = {
    categories: { shaky: { is_unstable_agent: true } },
    catalog: {
      available: new Set(["mock/one", "mock/two"]),
      variants: (model) => (model === "mock/two" ? ["high"] : []),
    },
    taskCleanupDelayMs: 60_000,
  }
  const ctx = {
    session: host.session,
    agent: { list: async () => ({ data: AGENTS }) },
    permission: {
      assert: async (input: unknown) => {
        asserted.push(input)
        if (options.deny) throw new Error("denied by rule")
      },
    },
  }
  const tool = createSubagentSyncTool({ ctx: ctx as never, manager, settings: () => settings })
  const run = (input: Record<string, unknown>) =>
    tool.execute(input as never, toolContext()).then((out) => String(out.content))
  return { host, run, asserted, tool }
}

const child = (host: ReturnType<typeof fakeHost>, index = 0) => host.created()[index]

describe("subagent_sync", () => {
  test("#given an agent #then it runs in an unlinked child and the answer comes back in this call", async () => {
    const { host, run, asserted } = setup()
    const running = run({ agent: "quick", description: "Fix it", prompt: "fix the bug" })
    await settle(() => (child(host)?.prompts.length ?? 0) === 1)
    const created = child(host)
    host.reply(created?.id as string, "Fixed.", "quick")

    expect(await running).toBe(
      `<subagent-result sessionID="${created?.id}" agent="quick" state="completed" description="Fix it">\nFixed.\n</subagent-result>`,
    )
    expect(created).toMatchObject({
      title: "Fix it",
      agent: "quick",
      model: { providerID: "mock", id: "one" },
      location: { directory: "/work" },
      metadata: { [SESSION_METADATA_KEY]: { parentSessionID: "ses_parent" } },
    })
    expect(created?.parentID).toBeUndefined()
    expect(created?.prompts[0]).toMatchObject({ text: "You are a subagent spawned by another session.\nfix the bug" })
    expect((created?.permissions as Array<{ action: string }>).map((rule) => rule.action)).toContain("question")
    expect(asserted[0]).toMatchObject({
      sessionID: "ses_parent",
      action: "subagent",
      resources: ["quick"],
      save: ["quick"],
    })
  })

  test("#given a sessionID #then the caller's own child continues, on a requested model, and only its new answer returns", async () => {
    const { host, run } = setup()
    const first = run({ agent: "quick", description: "First", prompt: "first" })
    await settle(() => (child(host)?.prompts.length ?? 0) === 1)
    const id = child(host)?.id as string
    host.reply(id, "First answer.", "quick")
    await first
    const second = run({
      agent: "quick",
      description: "Second",
      prompt: "second",
      sessionID: id,
      model: "mock/two#high",
    })
    await settle(() => (host.sessions.get(id)?.prompts.length ?? 0) === 2)
    host.reply(id, "Second answer.", "quick")
    const output = await second

    expect(output).toContain("Second answer.")
    expect(output).not.toContain("First answer.")
    expect(host.sessions.get(id)?.model).toEqual({ providerID: "mock", id: "two", variant: "high" })
    expect(host.sessions.get(id)?.prompts[1]).toMatchObject({ text: "second" })
    host.add({ id: "ses_other" })
    expect(await run({ agent: "quick", description: "x", prompt: "x", sessionID: "ses_other" })).toBe(
      "Session ses_other is not a child of the current session",
    )
    expect(await run({ agent: "quick", description: "x", prompt: "x", sessionID: "ses_gone" })).toBe(
      "Subagent session not found: ses_gone",
    )
  })

  test("#given an unstable model #then V1's SUPERVISED output wraps the answer", async () => {
    const { host, run } = setup()
    const running = run({ agent: "explore", description: "Look", prompt: "look" })
    await settle(() => (child(host)?.prompts.length ?? 0) === 1)
    host.reply(child(host)?.id as string, "Seen.", "explore")
    const output = await running

    expect(output).toStartWith("SUPERVISED TASK COMPLETED SUCCESSFULLY")
    expect(output).toContain("This model (google/gemini-4-argon) is marked as unstable/experimental")
    expect(output).toContain('state="completed"')
  })

  test("#given a model error #then the error comes back in the result block", async () => {
    const { host, run } = setup()
    const running = run({ agent: "quick", description: "Fail", prompt: "fail" })
    await settle(() => (child(host)?.prompts.length ?? 0) === 1)
    host.fail(child(host)?.id as string, { name: "APIError", message: "boom" })

    expect(await running).toContain('state="error" description="Fail">\nAPIError: boom\n</subagent-result>')
  })

  test("#given invalid requests #then subagent's errors are returned", async () => {
    const { run } = setup()
    expect(await run({ agent: "nobody", description: "x", prompt: "x" })).toBe("Unknown agent: nobody")
    expect(await run({ agent: "sisyphus", description: "x", prompt: "x" })).toBe(
      "Agent sisyphus cannot run as a subagent",
    )
    expect(await run({ agent: "quick", description: "x", prompt: "x", model: "nonsense" })).toBe(
      'Invalid model "nonsense". Use "providerID/modelID" or "providerID/modelID#variant".',
    )
    expect(await run({ agent: "quick", description: "x", prompt: "x", model: "mock/one#max" })).toBe(
      'Model "mock/one" has no variants. Omit the variant.',
    )
    expect(await run({ agent: "quick", description: "x", prompt: "x", model: "mock/two#low" })).toBe(
      'Variant "low" is not available for "mock/two". Available: high.',
    )
    expect(await setup({ deny: true }).run({ agent: "quick", description: "x", prompt: "x" })).toBe(
      "Subagent denied: quick (denied by rule)",
    )
  })

  test("#given the tool #then it is gated by the subagent permission", () => {
    expect(setup().tool.options).toEqual({ permission: "subagent" })
  })
})
