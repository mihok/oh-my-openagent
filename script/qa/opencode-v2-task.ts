// Real-host check for `task`: a sync category task runs Sisyphus-Junior in an unlinked child with the category's prompt
// append and loaded skills in its system prompt and answers in V1's format; a background subagent task runs linked, so
// OpenCode reports it to the parent; `task_id` continues a sync child; an unstable category runs as a monitored
// background task; and V1's argument, category, and skill errors come back. The local mock model drives every turn.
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
type Entry = { type: string; text?: string; content?: Part[]; metadata?: { childID?: string } }

const MOCK = { providerID: "omo-qa-mock", id: "mock-1" }

async function session<T>(server: RealHostServer, op: string, input: unknown): Promise<T> {
  const output = (await callRpc(server, "omo-qa", "session", { op, input })) as { json: string }
  return JSON.parse(output.json) as T
}

async function callTool(server: RealHostServer, sessionID: string, input: unknown): Promise<string> {
  await session(server, "prompt", { sessionID, text: `[[tool:task ${JSON.stringify(input)}]]` })
  await session(server, "wait", { sessionID })
  const entries = await session<Entry[]>(server, "context", { sessionID })
  const calls = entries
    .flatMap((entry) => entry.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "task")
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

const sessionOf = (text: string) => /session_id: (ses_[\w-]+)/.exec(text)?.[1] ?? ""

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
        agents: { explore: { model: "omo-qa-mock/mock-1" } },
        categories: {
          quick: { model: "omo-qa-mock/mock-1", prompt_append: "OMO-CATEGORY-APPEND-MARKER" },
          shaky: { model: "omo-qa-mock/mock-1", description: "QA unstable lane", is_unstable_agent: true },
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
    // Sisyphus may delegate; V1's config denies `task` to agents such as `build` (D-027).
    const parent = await session<{ id: string }>(server, "create", { model: MOCK, agent: "sisyphus", title: "parent" })
    const context = () => session<Entry[]>(server as RealHostServer, "context", { sessionID: parent.id })
    const sentSystem = (marker: string) =>
      mock.requests.some((request) =>
        request.messages?.some(
          (message) => message.role === "system" && JSON.stringify(message.content).includes(marker),
        ),
      )

    // Sync category task with a skill.
    const sync = await callTool(server, parent.id, {
      category: "quick",
      description: "Sync quick work",
      prompt: "sync work EPSILON",
      load_skills: ["git"],
    })
    const syncChild = sessionOf(sync)
    const taskTool = mock.requests
      .flatMap((request) => request.tools ?? [])
      .find((tool) => tool.function?.name === "task")
    if (!sync.startsWith("Task completed in ") || !sync.includes("Agent: Sisyphus-Junior (category: quick)")) {
      problems.push(`sync output: ${sync.slice(0, 300)}`)
    }
    if (!sync.includes("MOCK-REPLY: sync work EPSILON") || !sync.includes(`task_id: ${syncChild}`))
      problems.push(`sync result: ${sync.slice(0, 400)}`)
    if (!sentSystem("OMO-CATEGORY-APPEND-MARKER"))
      problems.push("sync: the category's prompt append never reached the child's system prompt")
    if (!sentSystem("GIT_MASTER=1")) problems.push("load_skills: the git skill never reached the child's system prompt")
    const syncInfo = syncChild
      ? await session<{ parentID?: string; agent?: string }>(server, "get", { sessionID: syncChild })
      : {}
    if (syncInfo.parentID !== undefined || syncInfo.agent !== "sisyphus-junior")
      problems.push(`sync child: ${JSON.stringify(syncInfo)}`)
    await Bun.sleep(1000)
    if ((await context()).some((entry) => entry.type === "synthetic" && entry.metadata?.childID === syncChild)) {
      problems.push("sync: the parent got a notice for an unlinked child")
    }

    // Continuation of the sync child.
    const continued = await callTool(server, parent.id, { task_id: syncChild, prompt: "follow up ZETA" })
    if (
      !continued.startsWith("Task continued and completed in ") ||
      !continued.includes("MOCK-REPLY: follow up ZETA")
    ) {
      problems.push(`continuation: ${continued.slice(0, 300)}`)
    }

    // Background subagent task.
    const background = await callTool(server, parent.id, {
      subagent_type: "explore",
      description: "Background explore",
      prompt: "background work ETA",
      run_in_background: true,
    })
    if (!background.startsWith("Background task launched.") || !background.includes("Agent: explore")) {
      problems.push(`background: ${background.slice(0, 300)}`)
    }
    const notified = await waitFor(async () =>
      (await context()).some((entry) => entry.type === "synthetic" && entry.text?.includes("background work ETA")),
    )
    if (!notified) problems.push("background: no <background-result> reached the parent")

    // Unstable category: monitored background run the caller waits on, unlinked.
    const unstable = await callTool(server, parent.id, {
      category: "shaky",
      description: "Shaky",
      prompt: "unstable work THETA",
    })
    if (
      !unstable.startsWith("SUPERVISED TASK COMPLETED SUCCESSFULLY") ||
      !unstable.includes("MOCK-REPLY: unstable work THETA")
    ) {
      problems.push(`unstable: ${unstable.slice(0, 300)}`)
    }

    const unknownCategory = await callTool(server, parent.id, { category: "nonsense", prompt: "x" })
    if (!unknownCategory.startsWith('Unknown category: "nonsense". Available: '))
      problems.push(`unknown category: ${unknownCategory}`)
    const missing = await callTool(server, parent.id, { prompt: "x" })
    if (missing !== "Invalid arguments: Must provide either category or subagent_type.")
      problems.push(`missing args: ${missing}`)
    const badSkill = await callTool(server, parent.id, {
      category: "quick",
      prompt: "x",
      load_skills: ["no-such-skill"],
    })
    if (!badSkill.startsWith("Skills not found: no-such-skill. Available: "))
      problems.push(`unknown skill: ${badSkill.slice(0, 200)}`)
    const junior = await callTool(server, parent.id, { subagent_type: "Sisyphus-Junior", prompt: "x" })
    if (!junior.startsWith('Cannot use subagent_type="Sisyphus-Junior" directly.'))
      problems.push(`sisyphus-junior: ${junior.slice(0, 200)}`)
    const description = JSON.stringify(taskTool?.function?.description ?? "")
    if (!description.includes("shaky: QA unstable lane"))
      problems.push("description: configured category missing from task's description")

    const summary = {
      host: await hostVersion(),
      outputs: {
        sync,
        continued,
        background,
        unstable,
        unknownCategory,
        missing,
        badSkill: badSkill.slice(0, 200),
        junior: junior.slice(0, 120),
      },
      syncChild: syncInfo,
      modelRequests: mock.requests.length,
      problems,
    }
    console.log(JSON.stringify(summary, null, 2))
    if (evidenceDir !== undefined) {
      await mkdir(evidenceDir, { recursive: true })
      await writeFile(join(evidenceDir, "task.json"), `${JSON.stringify(summary, null, 2)}\n`)
      const log = (await Bun.file(server.logPath).text()).replaceAll(server.password, "<redacted>")
      await writeFile(join(evidenceDir, "task-server.log"), log)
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
