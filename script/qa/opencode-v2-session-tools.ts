// Real-host check for the session tools: OpenCode 2 serves `session_list`, `session_read`, `session_search`, and
// `session_info` from oh-my-openagent, the model gets their input schemas, and a model's calls return V1's output
// formats over OpenCode's own sessions. `disabled_tools` removes a tool. The local mock model drives every call, so no
// request leaves the machine.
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

type Entry = {
  type: string
  content?: Array<{ type: string; name?: string; state?: { content?: Array<{ text?: string }> } }>
}

const MOCK = { providerID: "omo-qa-mock", id: "mock-1" }

async function session<T>(server: RealHostServer, op: string, input: unknown): Promise<T> {
  const output = (await callRpc(server, "omo-qa", "session", { op, input })) as { json: string }
  return JSON.parse(output.json) as T
}

async function turn(server: RealHostServer, sessionID: string, text: string): Promise<void> {
  await session(server, "prompt", { sessionID, text })
  await session(server, "wait", { sessionID })
}

// The text a tool call returned, read from the session's stored tool result.
async function callTool(server: RealHostServer, sessionID: string, tool: string, input: unknown): Promise<string> {
  await turn(server, sessionID, `[[tool:${tool} ${JSON.stringify(input)}]]`)
  const entries = await session<Entry[]>(server, "context", { sessionID })
  const calls = entries
    .flatMap((entry) => entry.content ?? [])
    .filter((part) => part.type === "tool" && part.name === tool)
  return (calls.at(-1)?.state?.content ?? []).map((part) => part.text ?? "").join("")
}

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
    JSON.stringify({ "[opencode]": { disabled_tools: ["session_info"] } }),
  )

  let server: RealHostServer | undefined
  try {
    server = await startServer(sandbox)
    await waitForPlugin(server, "oh-my-openagent")
    await waitForPlugin(server, "omo-qa-mock")
    const problems: string[] = []

    const recorded = await session<{ id: string }>(server, "create", { model: MOCK, agent: "build", title: "recorded" })
    await turn(server, recorded.id, "remember the marker OMO-SESSION-MARKER-42 for later")
    const caller = await session<{ id: string }>(server, "create", { model: MOCK, agent: "build", title: "caller" })

    const list = await callTool(server, caller.id, "session_list", {})
    const read = await callTool(server, caller.id, "session_read", { session_id: recorded.id })
    const readEnd = await callTool(server, caller.id, "session_read", {
      session_id: recorded.id,
      limit: 1,
      from_end: true,
    })
    const missing = await callTool(server, caller.id, "session_read", { session_id: "ses_omo_missing" })
    const search = await callTool(server, caller.id, "session_search", { query: "omo-session-marker-42" })
    const sentTools = mock.requests.at(-1)?.tools ?? []
    const sentNames = sentTools.map((tool) => tool.function?.name)
    const readSchema = sentTools.find((tool) => tool.function?.name === "session_read")?.function?.parameters

    for (const name of ["session_list", "session_read", "session_search"]) {
      if (!sentNames.includes(name)) problems.push(`${name}: not offered to the model`)
    }
    if (sentNames.includes("session_info")) problems.push("disabled_tools: session_info still offered")
    if (!JSON.stringify(readSchema ?? {}).includes("from_end"))
      problems.push("session_read: input schema missing from_end")
    if (!list.startsWith("| Session ID") || !list.includes(recorded.id))
      problems.push(`session_list: ${list.slice(0, 200)}`)
    if (!read.includes("[user] ") || !read.includes("OMO-SESSION-MARKER-42") || !read.includes("[assistant (build)]")) {
      problems.push(`session_read: ${read.slice(0, 300)}`)
    }
    if (readEnd.includes("[user]") || !readEnd.includes("MOCK-REPLY"))
      problems.push(`session_read from_end: ${readEnd}`)
    if (missing !== "Session not found: ses_omo_missing") problems.push(`session_read missing: ${missing}`)
    if (!search.startsWith("Found ") || !search.includes(`[${recorded.id}]`))
      problems.push(`session_search: ${search.slice(0, 300)}`)

    const summary = {
      host: await hostVersion(),
      offeredToModel: sentNames.filter((name) => name?.startsWith("session_")),
      outputs: { list, read, readEnd, missing, search },
      modelRequests: mock.requests.length,
      problems,
    }
    console.log(JSON.stringify(summary, null, 2))
    if (evidenceDir !== undefined) {
      await mkdir(evidenceDir, { recursive: true })
      await writeFile(join(evidenceDir, "session-tools.json"), `${JSON.stringify(summary, null, 2)}\n`)
      const log = (await Bun.file(server.logPath).text()).replaceAll(server.password, "<redacted>")
      await writeFile(join(evidenceDir, "session-tools-server.log"), log)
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
