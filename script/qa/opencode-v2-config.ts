// Real-host check for the config slice: oh-my-openagent's config reaches OpenCode 2's registries. V1's config-level
// rules land in every agent, OpenGateway is added when its key is set, `[opencode]` settings shape the agents, a legacy
// OpenCode 1 config file in the project is migrated at startup, and a config reload re-projects.
//
// Placeholder keys make OpenCode list OpenAI's models and let V1 add OpenGateway. No prompt is sent, so neither key is
// ever used.
import { existsSync } from "node:fs"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import {
  createSandbox,
  hostVersion,
  removeSandbox,
  request,
  startServer,
  stopServer,
  waitForPlugin,
  type RealHostServer,
} from "./opencode-v2-real-host"

type Rule = { action: string; resource: string; effect: string }
type Served = { id: string; permissions: Rule[] }

async function data<T>(server: RealHostServer, path: string): Promise<T> {
  const response = await request(server, "GET", path)
  const payload = (await response.json()) as { data?: T }
  if (!response.ok || payload.data === undefined) throw new Error(`GET ${path} failed (${response.status})`)
  return payload.data
}

const has = (rules: Rule[], action: string, effect: string) =>
  rules.some((rule) => rule.action === action && rule.resource === "*" && rule.effect === effect)
const lastMatch = (rules: Rule[], action: string) =>
  [...rules].reverse().find((rule) => (rule.action === action || rule.action === "*") && rule.resource === "*")?.effect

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
  const sandbox = await createSandbox(join(repoRoot, "dist", "v2"))
  sandbox.env.OPENAI_API_KEY = "sk-omo-v2-qa-placeholder"
  sandbox.env.OPENGATEWAY_API_KEY = "og-omo-v2-qa-placeholder"
  // User-level settings, and a legacy OpenCode 1 file in a project that has no `.omo/omo.jsonc` yet.
  const omoConfig = join(sandbox.env.HOME ?? "", ".omo", "omo.jsonc")
  await mkdir(join(sandbox.env.HOME ?? "", ".omo"), { recursive: true })
  await writeFile(
    omoConfig,
    JSON.stringify({
      "[opencode]": {
        agent_order: ["oracle", "librarian"],
        sisyphus_agent: { planner_enabled: false, default_builder_enabled: true },
        disabled_agents: ["momus"],
      },
    }),
  )
  await mkdir(join(sandbox.project, ".opencode"), { recursive: true })
  const legacyConfig = join(sandbox.project, ".opencode", "oh-my-opencode.json")
  await writeFile(legacyConfig, JSON.stringify({ disabled_agents: ["metis"] }))

  let server: RealHostServer | undefined
  try {
    server = await startServer(sandbox)
    await waitForPlugin(server, "oh-my-openagent")
    const problems: string[] = []
    const opengateway = () => data<Array<{ id: string; providerID: string }>>(server as RealHostServer, "/api/model")
    await waitFor(async () => (await opengateway()).some((model) => model.providerID === "opengateway"))
    const gatewayModels = (await opengateway()).filter((model) => model.providerID === "opengateway").length
    if (gatewayModels === 0) problems.push("opengateway: no models served")

    const agents = await data<Served[]>(server, "/api/agent")
    const ids = agents.map((agent) => agent.id)
    const byId = new Map(agents.map((agent) => [agent.id, agent]))
    for (const id of ["build", "general", "plan", "oracle"]) {
      const rules = byId.get(id)?.permissions ?? []
      if (!has(rules, "teammate", "deny") || !has(rules, "task_*", "deny"))
        problems.push(`${id}: V1's global tool rules missing`)
    }
    if (lastMatch(byId.get("general")?.permissions ?? [], "subagent") !== "deny")
      problems.push("general: subagent not denied")
    if (lastMatch(byId.get("sisyphus")?.permissions ?? [], "subagent") !== "allow")
      problems.push("sisyphus: subagent not allowed")
    if (ids.indexOf("oracle") > ids.indexOf("librarian"))
      problems.push(`agent_order: oracle after librarian (${ids.join(",")})`)
    if (ids.includes("prometheus")) problems.push("sisyphus_agent.planner_enabled=false: prometheus served")
    if (!ids.includes("OpenCode-Builder"))
      problems.push("sisyphus_agent.default_builder_enabled: OpenCode-Builder missing")
    if (ids.includes("momus")) problems.push("disabled_agents: momus served")
    const legacyFilesAfter = await readdir(join(sandbox.project, ".opencode"))
    const omoDirAfter = existsSync(join(sandbox.project, ".omo")) ? await readdir(join(sandbox.project, ".omo")) : []
    // V1's startup migration moves the legacy file aside and records itself in the project's `.omo/omo.jsonc`; what it
    // carries over is V1's own migration logic, which the host runs unchanged.
    const migrated = omoDirAfter.includes("omo.jsonc")
      ? await Bun.file(join(sandbox.project, ".omo", "omo.jsonc")).text()
      : ""
    if (existsSync(legacyConfig) || !migrated.includes("2026-07-opencode-config-unification")) {
      problems.push("legacy .opencode/oh-my-opencode.json was not migrated to .omo/omo.jsonc")
    }

    // A config reload re-projects: disable oracle, then change OpenCode's own config so it reloads.
    await writeFile(
      omoConfig,
      JSON.stringify({ "[opencode]": { agent_order: ["oracle", "librarian"], disabled_agents: ["momus", "oracle"] } }),
    )
    await writeFile(
      join(sandbox.root, "config", "opencode", "opencode.jsonc"),
      `${JSON.stringify({ $schema: "https://opencode.ai/config.json", plugins: [join(repoRoot, "dist", "v2")], snapshots: false }, null, 2)}\n`,
    )
    const reloaded = await waitFor(
      async () =>
        !(await data<Served[]>(server as RealHostServer, "/api/agent")).some((agent) => agent.id === "oracle"),
    )
    if (!reloaded) problems.push("config reload: oracle still served after it was disabled")

    const summary = {
      host: await hostVersion(),
      opengatewayModels: gatewayModels,
      agents: ids,
      generalPermissions: byId.get("general")?.permissions,
      legacyFilesAfter,
      omoDirAfter,
      legacyFileStillPresent: existsSync(legacyConfig),
      reloadedWithoutOracle: reloaded,
      problems,
    }
    console.log(JSON.stringify(summary, null, 2))
    if (evidenceDir !== undefined) {
      await mkdir(evidenceDir, { recursive: true })
      await writeFile(join(evidenceDir, "config.json"), `${JSON.stringify(summary, null, 2)}\n`)
      const log = (await Bun.file(server.logPath).text()).replaceAll(server.password, "<redacted>")
      await writeFile(join(evidenceDir, "config-server.log"), log)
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
