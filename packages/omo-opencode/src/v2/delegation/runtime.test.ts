import { afterEach, describe, expect, test } from "bun:test"
import { fakeHost, settle } from "../managers/background/fake-host.test-helpers"
import { chainForAgentOrCategory, SessionRuntime, type RuntimeSettings } from "./runtime"

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})

const LINK = { "oh-my-openagent": { parentSessionID: "ses_parent" } }
const NOW = Date.now()

function setup(background: RuntimeSettings["background"] = {}) {
  const host = fakeHost()
  host.add({ id: "ses_parent", time: { created: NOW, updated: NOW } })
  const runtime = new SessionRuntime({ session: host.session, event: host.events, tool: host.tool } as never, () => ({
    background,
    chainFor: chainForAgentOrCategory,
  }))
  const started = runtime.start()
  disposers.push(async () => void (await started).dispose())
  const hook = async (name: string, input: unknown) => {
    await started
    await host.run(name, input)
  }
  return { host, hook }
}

const child = (host: ReturnType<typeof fakeHost>, id: string, agent = "explore") =>
  host.add({
    id,
    agent,
    metadata: LINK,
    model: { providerID: "mock", id: "one" },
    time: { created: NOW, updated: NOW },
  })

describe("SessionRuntime", () => {
  test("#given one slot per model #then a second child's model call waits until the first finishes", async () => {
    const { host, hook } = setup({ defaultConcurrency: 1 })
    child(host, "ses_a")
    child(host, "ses_b")
    await hook("model.request", { sessionID: "ses_a", model: { providerID: "mock", id: "one" }, kind: "primary" })
    let released = false
    const second = hook("model.request", {
      sessionID: "ses_b",
      model: { providerID: "mock", id: "one" },
      kind: "primary",
    }).then(() => void (released = true))
    await settle(() => false)
    expect(released).toBe(false)

    host.emit("session.execution.succeeded", "ses_a")
    await settle(() => released)
    expect(released).toBe(true)
    await second
  })

  test("#given a failing sibling while others run #then the parent sees a progress line until the last finishes", async () => {
    const { host, hook } = setup()
    child(host, "ses_a")
    child(host, "ses_b")
    host.emit("session.execution.started", "ses_a")
    host.emit("session.execution.started", "ses_b")
    await settle(() => false)
    host.emit("session.execution.succeeded", "ses_a")
    await settle(() => false)

    const messages = (text: string) => [
      { metadata: { source: "subagent", childID: "ses_a" }, content: [{ type: "text", text }] },
    ]
    const first = messages('<background-result kind="subagent">secret answer</background-result>')
    await hook("context", { sessionID: "ses_parent", messages: first })
    expect(JSON.stringify(first)).toContain("1 task still in progress")
    expect(JSON.stringify(first)).not.toContain("secret answer")

    host.emit("session.execution.succeeded", "ses_b")
    await settle(() => false)
    const second = messages('<background-result kind="subagent">secret answer</background-result>')
    await hook("context", { sessionID: "ses_parent", messages: second })
    expect(JSON.stringify(second)).toContain("secret answer")
  })

  test("#given a child repeating one tool call #then the loop is refused with V1's text", async () => {
    const { host, hook } = setup()
    child(host, "ses_a")
    const call = { sessionID: "ses_a", tool: "read", input: { path: "a.ts" } }
    for (let index = 0; index < 19; index++) await hook("execute.before", call)
    await expect(hook("execute.before", call)).rejects.toThrow(
      "Subagent called read 20 consecutive times (threshold: 20). This usually indicates an infinite loop.",
    )
    await hook("execute.before", { ...call, tool: "grep" })
    await hook("execute.before", call)
  })

  test("#given a failing model #then the session moves to the next fallback model and resumes", async () => {
    const { host, hook } = setup()
    child(host, "ses_a")
    const decision = { retry: true }
    await hook("retry", {
      sessionID: "ses_a",
      agent: "explore",
      model: { providerID: "mock", id: "one" },
      error: {},
      decision,
    })

    expect(decision.retry).toBe(false)
    host.emit("session.execution.failed", "ses_a")
    await settle(() => host.synthetic.length === 1)
    expect(host.synthetic[0]?.text).toContain("The previous model failed; continue the task")
    expect(host.sessions.get("ses_a")?.model).toMatchObject({ providerID: expect.any(String), id: expect.any(String) })
  })
})
