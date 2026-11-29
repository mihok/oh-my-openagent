import { afterEach, describe, expect, test } from "bun:test"
import { fakeHost, settle, toolContext } from "../../managers/background/fake-host.test-helpers"
import { SESSION_METADATA_KEY } from "../../managers/background/limits"
import { BackgroundManager } from "../../managers/background/manager"
import { createCallOmoAgent, resolveCallOmoAgentModel, type CallOmoAgentSettings } from "./index"

const managers: BackgroundManager[] = []
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.dispose()
})

const SETTINGS: CallOmoAgentSettings = {
  agents: { explore: { model: "omo-qa-mock/mock-1", variant: "low" } },
  categories: {},
  disabledAgents: ["librarian"],
}

function setup(settings: CallOmoAgentSettings = SETTINGS, options: Parameters<typeof fakeHost>[0] = {}) {
  const host = fakeHost(options)
  host.add({ id: "ses_parent", location: { directory: "/work/project" } })
  const manager = new BackgroundManager({
    session: host.session,
    events: host.events,
    settings: () => ({}),
    log: () => {},
  })
  manager.start()
  managers.push(manager)
  const tool = createCallOmoAgent({ session: host.session }, manager, () => settings)
  const run = async (input: Record<string, unknown>) =>
    String((await tool.execute(input as never, toolContext()))?.content)
  return { host, manager, run, tool }
}

const args = (extra: Record<string, unknown> = {}) => ({
  description: "Find things",
  prompt: "find the marker",
  subagent_type: "explore",
  run_in_background: false,
  ...extra,
})

describe("call_omo_agent", () => {
  test("#given V1's description template #then the allowed agents are listed", () => {
    expect(setup().tool.description).toContain(
      "Allowed agents:\n- explore: Specialized agent for explore tasks\n- librarian: Specialized agent for librarian tasks",
    )
  })

  test("#given invalid, disabled, or background-continued calls #then V1's errors are returned", async () => {
    const { run } = setup()
    expect(await run(args({ subagent_type: "  " }))).toBe("Error: subagent_type is required.")
    expect(await run(args({ subagent_type: "oracle" }))).toBe(
      'Error: Invalid agent type "oracle". Only explore, librarian are allowed.',
    )
    expect(await run(args({ subagent_type: "Librarian" }))).toBe(
      'Error: Agent "librarian" is disabled via disabled_agents configuration. Remove it from disabled_agents in your .omo/omo.jsonc to use it.',
    )
    expect(await run(args({ run_in_background: true, session_id: "ses_x" }))).toBe(
      "Error: session_id is not supported in background mode. Use run_in_background=false to continue an existing session.",
    )
  })

  test("#given a sync call #then an unlinked child runs it and the reply comes back with its session id", async () => {
    const { host, run } = setup()
    const running = run(args())
    await settle(() => (host.created()[0]?.prompts.length ?? 0) === 1)
    const child = host.created()[0]
    host.reply(child?.id as string, "Found the marker.")

    expect(await running).toBe(`Found the marker.\n\n<task_metadata>\nsession_id: ${child?.id}\n</task_metadata>`)
    expect(child).toMatchObject({
      title: "Find things (@explore subagent)",
      agent: "explore",
      model: { providerID: "omo-qa-mock", id: "mock-1", variant: "low" },
      location: { directory: "/work/project" },
      metadata: { [SESSION_METADATA_KEY]: { parentSessionID: "ses_parent" } },
    })
    expect(child?.parentID).toBeUndefined()
    expect(host.interrupted).toContain(child?.id)
  })

  test("#given session_id #then the existing session continues and only its new reply is returned", async () => {
    const { host, run } = setup()
    host.add({ id: "ses_old" })
    host.reply("ses_old", "old reply")
    const first = run(args({ session_id: "ses_old" }))
    await settle(() => (host.sessions.get("ses_old")?.prompts.length ?? 0) === 1)
    host.reply("ses_old", "new reply")

    expect(await first).toBe("old reply\n\nnew reply\n\n<task_metadata>\nsession_id: ses_old\n</task_metadata>")
    await expect(run(args({ session_id: "ses_unknown" }))).rejects.toThrow("Failed to get existing session")
  })

  test("#given a background call #then a bg_ task is launched and V1's launch text names it", async () => {
    const { host, manager, run } = setup()
    const output = await run(args({ run_in_background: true }))
    const task = manager.descendantTasks("ses_parent")[0]

    expect(output).toBe(`Background agent task launched successfully.

Task ID: ${task?.id}
Session ID: ${task?.sessionId}
Description: Find things
Agent: explore (subagent)
Status: pending

Do NOT call background_output now. Wait for <background-result> notification first. The system will deliver the result when the task completes; you do not need to poll for it.`)
    expect(host.created()[0]?.parentID).toBe("ses_parent")
  })

  test("#given a prompt the host rejects #then V1's error and metadata block are returned", async () => {
    const { run } = setup(SETTINGS, { failPrompt: "provider unavailable" })
    expect(await run(args())).toMatch(
      /^Error: Failed to send prompt: provider unavailable\n\n<task_metadata>\nsession_id: ses_child\d+\n<\/task_metadata>$/,
    )
  })
})

test("#given agent overrides #then the configured or category model is used, else none", () => {
  expect(resolveCallOmoAgentModel("explore", SETTINGS)).toEqual({
    providerID: "omo-qa-mock",
    id: "mock-1",
    variant: "low",
  })
  expect(
    resolveCallOmoAgentModel("explore", {
      agents: { Explore: { category: "quick" } },
      categories: { quick: { model: "openai/gpt-6-luna-fast", variant: "low" } },
      disabledAgents: [],
    }),
  ).toEqual({ providerID: "openai", id: "gpt-6-luna-fast", variant: "low" })
  expect(resolveCallOmoAgentModel("librarian", SETTINGS)).toBeUndefined()
})
