// Real-host check for category subagents (D-032): each task category the catalog can serve is an OpenCode 2 subagent,
// OpenCode's `subagent` tool lists it, and `subagent(agent="quick")` runs a child with Sisyphus-Junior's prompt and the
// category's prompt append on the category's model, reported back by OpenCode's own notice. A category whose required
// model is missing is not offered. The local mock model drives every turn.
import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { startMockModel } from "./opencode-v2-mock-model"
import {
  callRpc,
  createSandbox,
  hostVersion,
  removeSandbox,
  request,
  startServer,
  stopServer,
  waitForPlugin,
  type RealHostServer,
} from "./opencode-v2-real-host"

type Entry = { type: string; text?: string; metadata?: { childID?: string } }
type Served = {
  id: string
  mode?: string
  hidden?: boolean
  description?: string
  model?: { providerID: string; id: string }
}

const MOCK = { providerID: "omo-qa-mock", id: "mock-1" }

async function session<T>(server: RealHostServer, op: string, input: unknown): Promise<T> {
  const output = (await callRpc(server, "omo-qa", "session", { op, input })) as { json: string }
  return JSON.parse(output.json) as T
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await Bun.sleep(250)
  }
  return false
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
    JSON.stringify({
      "[opencode]": {
        categories: {
          quick: { model: "omo-qa-mock/mock-1", prompt_append: "OMO-CATEGORY-AGENT-MARKER", temperature: 0.2 },
        },
      },
    }),
  )

  let server: RealHostServer | undefined
  try {
    server = await startServer(sandbox)
    await waitForPlugin(server, "oh-my-openagent")
    await waitForPlugin(server, "omo-qa-mock")
    const problems: string[] = []
    const agents = async () =>
      ((await (await request(server as RealHostServer, "GET", "/api/agent")).json()) as { data: Served[] }).data
    await waitFor(async () => (await agents()).some((agent) => agent.id === "quick"))
    const served = await agents()
    const quick = served.find((agent) => agent.id === "quick")
    if (quick?.mode !== "subagent" || quick.model?.id !== "mock-1")
      problems.push(`quick agent: ${JSON.stringify(quick)}`)
    if (!quick?.description?.startsWith("Trivial tasks")) problems.push(`quick description: ${quick?.description}`)
    if (served.some((agent) => agent.id === "ultrabrain"))
      problems.push("ultrabrain offered although its required model is missing")

    const parent = await session<{ id: string }>(server, "create", { model: MOCK, agent: "sisyphus", title: "parent" })
    await session(server, "prompt", {
      sessionID: parent.id,
      text: `[[tool:subagent ${JSON.stringify({ agent: "quick", description: "Quick fix", prompt: "category subagent work IOTA" })}]]`,
    })
    await session(server, "wait", { sessionID: parent.id })
    const listed = mock.requests
      .flatMap((entry) => entry.tools ?? [])
      .find((tool) => tool.function?.name === "subagent")?.function?.description
    if (!listed?.includes("- quick: Trivial tasks")) problems.push("subagent tool does not list the quick category")
    const context = () => session<Entry[]>(server as RealHostServer, "context", { sessionID: parent.id })
    const notified = await waitFor(async () =>
      (await context()).some(
        (entry) => entry.type === "synthetic" && entry.text?.includes("category subagent work IOTA"),
      ),
    )
    if (!notified) problems.push("no <background-result> from the category subagent reached the parent")
    const child = (await context()).find((entry) => entry.type === "synthetic")?.metadata?.childID
    const childInfo = child
      ? await session<{ agent?: string; model?: { id: string } }>(server, "get", { sessionID: child })
      : {}
    if (childInfo.agent !== "quick" || childInfo.model?.id !== "mock-1")
      problems.push(`child: ${JSON.stringify(childInfo)}`)
    // OpenCode opens a new subagent's prompt with this line; the parent's own request only quotes the task.
    const childRequest = mock.requests.find((entry) =>
      entry.messages?.some(
        (message) =>
          message.role === "user" &&
          JSON.stringify(message.content).includes("You are a subagent spawned by another session."),
      ),
    )
    const system = JSON.stringify(childRequest?.messages?.find((message) => message.role === "system")?.content ?? "")
    if (!system.includes("OMO-CATEGORY-AGENT-MARKER"))
      problems.push("the category's prompt append is not in the child's system prompt")
    if (!system.includes("Sisyphus-Junior") && !system.includes("Sisyphus"))
      problems.push("Sisyphus-Junior's prompt is not in the child's system prompt")

    const summary = {
      host: await hostVersion(),
      quick,
      categoryAgents: served
        .filter((agent) =>
          [
            "visual-engineering",
            "artistry",
            "ultrabrain",
            "deep-low",
            "deep-high",
            "quick",
            "unspecified-low",
            "unspecified-high",
            "writing",
          ].includes(agent.id),
        )
        .map((agent) => agent.id),
      child: childInfo,
      problems,
    }
    console.log(JSON.stringify(summary, null, 2))
    if (evidenceDir !== undefined) {
      await mkdir(evidenceDir, { recursive: true })
      await writeFile(join(evidenceDir, "category-agents.json"), `${JSON.stringify(summary, null, 2)}\n`)
      const log = (await Bun.file(server.logPath).text()).replaceAll(server.password, "<redacted>")
      await writeFile(join(evidenceDir, "category-agents-server.log"), log)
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
