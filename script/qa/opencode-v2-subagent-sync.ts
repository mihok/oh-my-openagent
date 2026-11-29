// Real-host check for `subagent_sync` (D-032): agents that may delegate are offered it and others are not; a call to a
// category subagent waits and returns the child's answer, from an unlinked child with Sisyphus-Junior's prompt and the
// category's append, without a second report to the parent; a `sessionID` follow-up returns only the new answer; a
// model override applies; an unstable category returns V1's SUPERVISED output; and `subagent`'s errors come back.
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

type Part = { type: string; name?: string; state?: { content?: Array<{ text?: string }> } }
type Entry = { type: string; text?: string; content?: Part[] }

const MOCK = { providerID: "omo-qa-mock", id: "mock-1" }

async function session<T>(server: RealHostServer, op: string, input: unknown): Promise<T> {
  const output = (await callRpc(server, "omo-qa", "session", { op, input })) as { json: string }
  return JSON.parse(output.json) as T
}

async function callTool(server: RealHostServer, sessionID: string, input: unknown): Promise<string> {
  await session(server, "prompt", { sessionID, text: `[[tool:subagent_sync ${JSON.stringify(input)}]]` })
  await session(server, "wait", { sessionID })
  const entries = await session<Entry[]>(server, "context", { sessionID })
  const calls = entries
    .flatMap((entry) => entry.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "subagent_sync")
  return (calls.at(-1)?.state?.content ?? []).map((part) => part.text ?? "").join("")
}

const sessionOf = (text: string) => /sessionID="(ses_[\w-]+)"/.exec(text)?.[1] ?? ""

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
          quick: { model: "omo-qa-mock/mock-1", prompt_append: "OMO-SYNC-CATEGORY-MARKER" },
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
    const offered = (agent: string) =>
      mock.requests.some(
        (request) =>
          JSON.stringify(request.messages ?? []).includes(`offer-check-${agent}`) &&
          (request.tools ?? []).some((tool) => tool.function?.name === "subagent_sync"),
      )
    const build = await session<{ id: string }>(server, "create", { model: MOCK, agent: "build", title: "build" })
    await session(server, "prompt", { sessionID: build.id, text: "offer-check-build" })
    await session(server, "wait", { sessionID: build.id })
    const parent = await session<{ id: string }>(server, "create", { model: MOCK, agent: "sisyphus", title: "parent" })
    await session(server, "prompt", { sessionID: parent.id, text: "offer-check-sisyphus" })
    await session(server, "wait", { sessionID: parent.id })
    if (!offered("sisyphus")) problems.push("sisyphus is not offered subagent_sync")
    if (offered("build")) problems.push("build is offered subagent_sync although V1 denies it delegation")

    const sync = await callTool(server, parent.id, {
      agent: "quick",
      description: "Quick fix",
      prompt: "sync subagent work LAMBDA",
    })
    const child = sessionOf(sync)
    if (
      !sync.startsWith(`<subagent-result sessionID="${child}" agent="quick" state="completed" description="Quick fix">`)
    ) {
      problems.push(`sync output: ${sync.slice(0, 300)}`)
    }
    if (!sync.includes("sync subagent work LAMBDA")) problems.push(`sync answer: ${sync.slice(0, 300)}`)
    const childInfo = child
      ? await session<{ parentID?: string; agent?: string }>(server, "get", { sessionID: child })
      : {}
    if (childInfo.parentID !== undefined || childInfo.agent !== "quick")
      problems.push(`child: ${JSON.stringify(childInfo)}`)
    const childRequest = mock.requests.find((request) =>
      request.messages?.some(
        (message) =>
          message.role === "user" &&
          JSON.stringify(message.content).includes(
            "You are a subagent spawned by another session.\\nsync subagent work LAMBDA",
          ),
      ),
    )
    if (
      !JSON.stringify(childRequest?.messages?.find((message) => message.role === "system")?.content ?? "").includes(
        "OMO-SYNC-CATEGORY-MARKER",
      )
    ) {
      problems.push("the category append is not in the child's system prompt")
    }
    await Bun.sleep(1000)
    const notices = (await session<Entry[]>(server, "context", { sessionID: parent.id })).filter(
      (entry) => entry.type === "synthetic",
    )
    if (notices.length > 0) problems.push("the parent got a notice for an unlinked sync child")

    const followUp = await callTool(server, parent.id, {
      agent: "quick",
      description: "Follow up",
      prompt: "second ask MU",
      sessionID: child,
    })
    if (!followUp.includes("second ask MU") || followUp.includes("sync subagent work LAMBDA"))
      problems.push(`follow-up: ${followUp.slice(0, 300)}`)
    const override = await callTool(server, parent.id, {
      agent: "quick",
      description: "Other model",
      prompt: "override NU",
      model: "omo-qa-mock/mock-2",
    })
    if (mock.requests.at(-2)?.model !== "mock-2" && !mock.requests.some((request) => request.model === "mock-2")) {
      problems.push(`model override not applied: ${override.slice(0, 200)}`)
    }
    const unstable = await callTool(server, parent.id, { agent: "shaky", description: "Shaky", prompt: "unstable XI" })
    if (!unstable.startsWith("SUPERVISED TASK COMPLETED SUCCESSFULLY") || !unstable.includes("unstable XI"))
      problems.push(`unstable: ${unstable.slice(0, 300)}`)
    const unknown = await callTool(server, parent.id, { agent: "nobody", description: "x", prompt: "x" })
    if (unknown !== "Unknown agent: nobody") problems.push(`unknown agent: ${unknown}`)
    const primary = await callTool(server, parent.id, { agent: "sisyphus", description: "x", prompt: "x" })
    if (primary !== "Agent sisyphus cannot run as a subagent") problems.push(`primary agent: ${primary}`)
    const badModel = await callTool(server, parent.id, {
      agent: "quick",
      description: "x",
      prompt: "x",
      model: "omo-qa-mock/nope",
    })
    if (badModel !== 'Model "omo-qa-mock/nope" is not available. Use the models tool to see what is available.')
      problems.push(`bad model: ${badModel}`)
    const foreign = await callTool(server, parent.id, {
      agent: "quick",
      description: "x",
      prompt: "x",
      sessionID: build.id,
    })
    if (foreign !== `Session ${build.id} is not a child of the current session`)
      problems.push(`foreign session: ${foreign}`)

    const summary = {
      host: await hostVersion(),
      outputs: {
        sync,
        followUp,
        override: override.slice(0, 200),
        unstable: unstable.slice(0, 200),
        unknown,
        primary,
        badModel,
        foreign,
      },
      child: childInfo,
      problems,
    }
    console.log(JSON.stringify(summary, null, 2))
    if (evidenceDir !== undefined) {
      await mkdir(evidenceDir, { recursive: true })
      await writeFile(join(evidenceDir, "subagent-sync.json"), `${JSON.stringify(summary, null, 2)}\n`)
      const log = (await Bun.file(server.logPath).text()).replaceAll(server.password, "<redacted>")
      await writeFile(join(evidenceDir, "subagent-sync-server.log"), log)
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
