// Real-host check for the agents slice: the agents oh-my-openagent computes from V1's config are the agents
// OpenCode 2 serves, V1's default agent is OpenCode's default, sessions switch to omo's primary agents, project
// overrides apply, and a Claude Code agent in the project is served.
//
// A placeholder OpenAI key makes OpenCode list OpenAI's models, so V1's model resolution (and Hephaestus, which needs
// a GPT model) runs as it would for a real account. No prompt is sent, so the key is never used.
import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { mkdir as mkdirp } from "node:fs/promises"
import { join, resolve } from "node:path"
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

type Summary = {
  id: string
  disabled?: boolean
  name?: string
  mode?: string
  hidden?: boolean
  model?: string
  systemSha256?: string
  permissions: number
}
type Served = {
  id: string
  name: string
  mode: string
  hidden: boolean
  model?: { providerID: string; id: string }
  system?: string
  permissions: Array<{ action: string; resource: string; effect: string }>
}

const BASE_POLICY_RULES = 4
const PROMPT_APPEND_MARKER = "OMO-V2-QA-PROMPT-APPEND"
const CLAUDE_CODE_AGENT = "omo-qa-reviewer"
const DISABLED_AGENT = "librarian"

// V2 API responses wrap their payload in `data`.
async function data<T>(server: RealHostServer, method: string, path: string, body?: unknown): Promise<T> {
  const response = await request(server, method, path, body)
  const payload = (await response.json()) as { data?: T }
  if (!response.ok || payload.data === undefined) {
    throw new Error(`${method} ${path} failed (${response.status}): ${JSON.stringify(payload)}`)
  }
  return payload.data
}

function compare(expected: Summary, served: Served | undefined): string[] {
  if (expected.disabled === true) return served === undefined ? [] : [`${expected.id}: served although disabled`]
  if (served === undefined) return [`${expected.id}: not served`]
  const problems: string[] = []
  const check = (field: string, want: unknown, got: unknown) => {
    if (want !== undefined && want !== got)
      problems.push(`${expected.id}.${field}: want ${String(want)}, got ${String(got)}`)
  }
  check("name", expected.name, served.name)
  check("mode", expected.mode, served.mode)
  check("hidden", expected.hidden, served.hidden)
  check("model", expected.model, served.model ? `${served.model.providerID}/${served.model.id}` : undefined)
  const sha = served.system ? createHash("sha256").update(served.system).digest("hex") : undefined
  check("system sha256", expected.systemSha256, sha)
  if (expected.permissions > 0 && served.permissions.length < BASE_POLICY_RULES + expected.permissions) {
    problems.push(
      `${expected.id}.permissions: ${served.permissions.length} served, ${expected.permissions} expected after the base policy`,
    )
  }
  return problems
}

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dir, "..", "..")
  const evidenceArg = process.argv.indexOf("--evidence-dir")
  const evidenceDir = evidenceArg === -1 ? undefined : resolve(process.argv[evidenceArg + 1] ?? "")
  const sandbox = await createSandbox(join(repoRoot, "dist", "v2"))
  sandbox.env.OPENAI_API_KEY = "sk-omo-v2-qa-placeholder"
  await mkdirp(join(sandbox.project, ".omo"), { recursive: true })
  await writeFile(
    join(sandbox.project, ".omo", "omo.jsonc"),
    JSON.stringify({
      agents: { sisyphus: { prompt_append: PROMPT_APPEND_MARKER }, [DISABLED_AGENT]: { disable: true } },
    }),
  )
  await mkdirp(join(sandbox.project, ".claude", "agents"), { recursive: true })
  await writeFile(
    join(sandbox.project, ".claude", "agents", `${CLAUDE_CODE_AGENT}.md`),
    `---\nname: ${CLAUDE_CODE_AGENT}\ndescription: Reviews changes\n---\nReview the diff.\n`,
  )
  let server: RealHostServer | undefined
  try {
    server = await startServer(sandbox)
    await waitForPlugin(server, "oh-my-openagent")
    const computed = (await callRpc(server, "omo", "agents", {})) as { defaultAgent?: string; agents: Summary[] }
    const served = await data<Served[]>(server, "GET", "/api/agent")
    const problems = computed.agents.flatMap((agent) =>
      compare(
        agent,
        served.find((entry) => entry.id === agent.id),
      ),
    )
    if (computed.agents.length === 0) problems.push("the plugin computed no agents")
    const servedIds = new Set(served.map((agent) => agent.id))
    for (const id of [
      "sisyphus",
      "hephaestus",
      "prometheus",
      "atlas",
      "sisyphus-junior",
      "oracle",
      "explore",
      "metis",
      "momus",
      "multimodal-looker",
      CLAUDE_CODE_AGENT,
    ]) {
      if (!servedIds.has(id)) problems.push(`${id}: not served`)
    }
    if (computed.agents.find((agent) => agent.id === DISABLED_AGENT)?.disabled !== true) {
      problems.push(`${DISABLED_AGENT}: not marked disabled by .omo/omo.jsonc`)
    }
    if (!served.find((agent) => agent.id === "sisyphus")?.system?.includes(PROMPT_APPEND_MARKER)) {
      problems.push("sisyphus: prompt_append from .omo/omo.jsonc is missing")
    }
    const hephaestusModel = served.find((agent) => agent.id === "hephaestus")?.model
    if (hephaestusModel?.providerID !== "openai") problems.push(`hephaestus: model ${JSON.stringify(hephaestusModel)}`)

    // OpenCode lists its default agent first; a session takes it at its first prompt.
    if (served[0]?.id !== computed.defaultAgent) {
      problems.push(`default agent: want ${computed.defaultAgent}, OpenCode lists ${served[0]?.id} first`)
    }
    const created = await data<{ id: string }>(server, "POST", "/api/session", {})
    const switched: Record<string, string | undefined> = {}
    for (const agent of computed.agents.filter((entry) => entry.mode === "primary" && entry.hidden !== true)) {
      const response = await request(server, "POST", `/api/session/${created.id}/agent`, { agent: agent.id })
      const session = await data<{ agent?: string }>(server, "GET", `/api/session/${created.id}`)
      switched[agent.id] = response.ok ? session.agent : `HTTP ${response.status}`
      if (session.agent !== agent.id) problems.push(`switch to ${agent.id}: session agent is ${switched[agent.id]}`)
    }

    const summary = {
      host: await hostVersion(),
      defaultAgent: computed.defaultAgent,
      agents: computed.agents.map((agent) => agent.id),
      servedAgents: served.map((agent) => agent.id),
      servedDefault: served[0]?.id,
      switched,
      problems,
    }
    console.log(JSON.stringify(summary, null, 2))
    if (evidenceDir !== undefined) {
      await mkdir(evidenceDir, { recursive: true })
      await writeFile(
        join(evidenceDir, "agents.json"),
        `${JSON.stringify({ ...summary, computed: computed.agents }, null, 2)}\n`,
      )
      const log = (await Bun.file(server.logPath).text()).replaceAll(server.password, "<redacted>")
      await writeFile(join(evidenceDir, "agents-server.log"), log)
    }
    if (problems.length > 0) process.exitCode = 1
  } finally {
    if (server !== undefined) await stopServer(server)
    await removeSandbox(sandbox)
  }
}

if (import.meta.main) {
  await main()
}
