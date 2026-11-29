// Real-host check for the background manager and its tools: `call_omo_agent` in the background runs in a child session
// linked to the parent, whose result OpenCode reports to the parent itself; `background_output` reads it in V1's format;
// a sync call runs unlinked, so the parent hears of it once; a second task waits for its concurrency slot; and
// `background_cancel` stops a running task. The local mock model drives every turn, so no request leaves the machine.
import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { startMockModel } from "./opencode-v2-mock-model"
import {
  callRpc,
  createSandbox,
  hostVersion,
  removeSandbox,
  startServer,
  stopServer,
  waitForPlugin,
  type RealHostServer,
} from "./opencode-v2-real-host"

type Part = { type: string; name?: string; text?: string; state?: { content?: Array<{ text?: string }> } }
type Entry = { type: string; text?: string; content?: Part[]; metadata?: { childID?: string; state?: string } }

const MOCK = { providerID: "omo-qa-mock", id: "mock-1" }

async function session<T>(server: RealHostServer, op: string, input: unknown): Promise<T> {
  const output = (await callRpc(server, "omo-qa", "session", { op, input })) as { json: string }
  return JSON.parse(output.json) as T
}

async function callTool(server: RealHostServer, sessionID: string, tool: string, input: unknown): Promise<string> {
  await session(server, "prompt", { sessionID, text: `[[tool:${tool} ${JSON.stringify(input)}]]` })
  await session(server, "wait", { sessionID })
  const entries = await session<Entry[]>(server, "context", { sessionID })
  const calls = entries
    .flatMap((entry) => entry.content ?? [])
    .filter((part) => part.type === "tool" && part.name === tool)
  return (calls.at(-1)?.state?.content ?? []).map((part) => part.text ?? "").join("")
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await Bun.sleep(250)
  }
  return false
}

const taskId = (text: string) => /Task ID: (bg_[\w-]+)/.exec(text)?.[1] ?? ""
const sessionId = (text: string) => /Session ID: (ses_[\w-]+)/.exec(text)?.[1] ?? ""

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dir, "..", "..")
  const evidenceArg = process.argv.indexOf("--evidence-dir")
  const evidenceDir = evidenceArg === -1 ? undefined : resolve(process.argv[evidenceArg + 1] ?? "")
  const mock = startMockModel()
  const sandbox = await createSandbox([
    join(repoRoot, "dist", "v2"),
    join(import.meta.dir, "fixtures", "mock-model-plugin"),
  ])
  sandbox.env.OMO_QA_MOCK_MODEL_URL = mock.url
  await mkdir(join(sandbox.env.HOME ?? "", ".omo"), { recursive: true })
  await writeFile(
    join(sandbox.env.HOME ?? "", ".omo", "omo.jsonc"),
    JSON.stringify({
      "[opencode]": {
        agents: { explore: { model: "omo-qa-mock/mock-1" }, librarian: { model: "omo-qa-mock/mock-1" } },
        disabled_agents: ["librarian"],
        background_task: { defaultConcurrency: 1 },
      },
    }),
  )

  let server: RealHostServer | undefined
  try {
    server = await startServer(sandbox)
    await waitForPlugin(server, "oh-my-openagent")
    await waitForPlugin(server, "omo-qa-mock")
    const problems: string[] = []
    const parent = await session<{ id: string }>(server, "create", { model: MOCK, agent: "build", title: "parent" })
    const context = () => session<Entry[]>(server as RealHostServer, "context", { sessionID: parent.id })

    // Background: launched at once, linked child, OpenCode's notice reaches the parent with the child's reply.
    const launched = await callTool(server, parent.id, "call_omo_agent", {
      description: "Find the marker",
      prompt: "[[delay:800]] background work ALPHA",
      subagent_type: "explore",
      run_in_background: true,
    })
    const bgTask = taskId(launched)
    if (!launched.startsWith("Background agent task launched successfully.") || !bgTask) {
      problems.push(`background launch: ${launched.slice(0, 300)}`)
    }
    const notified = await waitFor(async () =>
      (await context()).some((entry) => entry.type === "synthetic" && entry.text?.includes("background work ALPHA")),
    )
    if (!notified) problems.push("background: no <background-result> reached the parent")
    const notice = (await context()).find((entry) => entry.type === "synthetic" && entry.text?.includes("ALPHA"))
    const child = notice?.metadata?.childID
    const childInfo = child
      ? await session<{ parentID?: string; agent?: string }>(server, "get", { sessionID: child })
      : {}
    if (childInfo.parentID !== parent.id) problems.push(`background child not linked: ${JSON.stringify(childInfo)}`)
    const output = await callTool(server, parent.id, "background_output", { task_id: bgTask })
    if (!output.startsWith("Task Result") || !output.includes("MOCK-REPLY: [[delay:800]] background work ALPHA")) {
      problems.push(`background_output: ${output.slice(0, 300)}`)
    }
    const bySession = await callTool(server, parent.id, "background_output", { task_id: child })
    if (!bySession.startsWith("Task Result")) problems.push(`background_output by session: ${bySession.slice(0, 200)}`)

    // Sync: the result comes back in the tool output; the unlinked child sends the parent no second copy.
    const before = (await context()).filter((entry) => entry.type === "synthetic").length
    const sync = await callTool(server, parent.id, "call_omo_agent", {
      description: "Sync lookup",
      prompt: "sync work BETA",
      subagent_type: "explore",
      run_in_background: false,
    })
    if (!sync.startsWith("MOCK-REPLY: sync work BETA") || !sync.includes("<task_metadata>\nsession_id: ses_")) {
      problems.push(`sync: ${sync.slice(0, 300)}`)
    }
    await Bun.sleep(1500)
    const after = (await context()).filter((entry) => entry.type === "synthetic").length
    if (after !== before) problems.push(`sync: parent got ${after - before} notice(s) for an unlinked child`)

    // Queueing: with defaultConcurrency 1 the second task waits for the first's slot. Its launch waits up to 30s for the
    // child session to start, as in V1, then reports it pending.
    const slow = await callTool(server, parent.id, "call_omo_agent", {
      description: "Slow one",
      prompt: "[[delay:120000]] slow work GAMMA",
      subagent_type: "explore",
      run_in_background: true,
    })
    const queued = await callTool(server, parent.id, "call_omo_agent", {
      description: "Queued one",
      prompt: "queued work DELTA",
      subagent_type: "explore",
      run_in_background: true,
    })
    if (!queued.includes("Session ID: pending") || !queued.includes("Status: pending")) {
      problems.push(`queued launch: ${queued.slice(0, 300)}`)
    }
    const queuedStatus = await callTool(server, parent.id, "background_output", { task_id: taskId(queued) })
    if (!queuedStatus.includes("| Status | **pending** |") || !queuedStatus.includes("> **Queued**")) {
      problems.push(`queueing: ${queuedStatus.slice(0, 400)}`)
    }
    // Cancel the running slow task; the queued one then gets the slot and finishes.
    const cancelled = await callTool(server, parent.id, "background_cancel", { taskId: taskId(slow) })
    if (!cancelled.startsWith("Task cancelled successfully") || !cancelled.includes("Status: cancelled")) {
      problems.push(`background_cancel: ${cancelled.slice(0, 300)}`)
    }
    const drained = await waitFor(async () =>
      (await context()).some((entry) => entry.type === "synthetic" && entry.text?.includes("queued work DELTA")),
    )
    if (!drained) problems.push("queueing: the queued task never ran after the slot freed")

    const disabled = await callTool(server, parent.id, "call_omo_agent", {
      description: "Disabled",
      prompt: "x",
      subagent_type: "librarian",
      run_in_background: false,
    })
    if (!disabled.startsWith('Error: Agent "librarian" is disabled')) problems.push(`disabled_agents: ${disabled}`)
    const invalid = await callTool(server, parent.id, "call_omo_agent", {
      description: "Invalid",
      prompt: "x",
      subagent_type: "oracle",
      run_in_background: false,
    })
    if (invalid !== 'Error: Invalid agent type "oracle". Only explore, librarian are allowed.') {
      problems.push(`invalid agent: ${invalid}`)
    }

    const summary = {
      host: await hostVersion(),
      outputs: { launched, output, sync, queued, queuedStatus, cancelled, disabled, invalid },
      backgroundChild: { id: child, ...childInfo, launchedSession: sessionId(launched) },
      parentEntries: (await context()).map((entry) => [entry.type, (entry.text ?? "").slice(0, 120)]),
      modelRequests: mock.requests.length,
      problems,
    }
    console.log(JSON.stringify(summary, null, 2))
    if (evidenceDir !== undefined) {
      await mkdir(evidenceDir, { recursive: true })
      await writeFile(join(evidenceDir, "background.json"), `${JSON.stringify(summary, null, 2)}\n`)
      const log = (await Bun.file(server.logPath).text()).replaceAll(server.password, "<redacted>")
      await writeFile(join(evidenceDir, "background-server.log"), log)
    }
    if (problems.length > 0) process.exitCode = 1
  } finally {
    if (server !== undefined) await stopServer(server)
    await removeSandbox(sandbox)
    await mock.stop()
  }
}

if (import.meta.main) {
  await main()
}
