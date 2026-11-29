import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { randomBytes } from "node:crypto"
import type { Subprocess } from "bun"
import { withTelemetryOptOut } from "../../packages/omo-senpi/scripts/qa/telemetry-opt-out-env.mjs"

export type RealHostSandbox = {
  root: string
  project: string
  env: Record<string, string>
}

export type RealHostServer = {
  sandbox: RealHostSandbox
  url: string
  password: string
  process: Subprocess
  logPath: string
}

export type PluginEntry = {
  id: string
  source: { type: string; path?: string }
  state: { status: string }
}

const OPENCODE_BIN = process.env.OPENCODE_BIN ?? join(homedir(), ".opencode", "bin", "opencode")

export async function createSandbox(
  pluginPath: string | readonly string[],
  baseDir = tmpdir(),
): Promise<RealHostSandbox> {
  const root = await mkdtemp(join(baseDir, "omo-v2-real-host-"))
  const dirs = ["config/opencode", "data", "state", "cache", "home", "project"]
  await Promise.all(dirs.map((dir) => mkdir(join(root, dir), { recursive: true })))
  const plugins = (typeof pluginPath === "string" ? [pluginPath] : pluginPath).map((path) => resolve(path))
  const config = { $schema: "https://opencode.ai/config.json", plugins }
  await writeFile(join(root, "config/opencode/opencode.jsonc"), `${JSON.stringify(config, null, 2)}\n`)
  return {
    root,
    project: join(root, "project"),
    env: {
      PATH: `${join(homedir(), ".opencode", "bin")}:/usr/bin:/bin`,
      HOME: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
      XDG_CACHE_HOME: join(root, "cache"),
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    },
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (address === null || typeof address === "string") {
        server.close()
        reject(new Error("could not allocate a port"))
        return
      }
      server.close(() => resolvePort(address.port))
    })
  })
}

export async function startServer(sandbox: RealHostSandbox): Promise<RealHostServer> {
  const port = await freePort()
  const password = randomBytes(12).toString("hex")
  const logPath = join(sandbox.root, "server.log")
  const child = Bun.spawn([OPENCODE_BIN, "serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs"], {
    cwd: sandbox.project,
    env: withTelemetryOptOut({ ...sandbox.env, OPENCODE_PASSWORD: password }),
    stdout: Bun.file(logPath),
    stderr: Bun.file(logPath),
  })
  const server: RealHostServer = { sandbox, url: `http://127.0.0.1:${port}`, password, process: child, logPath }
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`opencode serve exited early with code ${child.exitCode}`)
    try {
      const response = await request(server, "GET", "/api/plugin")
      if (response.status === 200) return server
    } catch {
      // The listener is not up yet.
    }
    await Bun.sleep(250)
  }
  await stopServer(server)
  throw new Error("opencode serve did not become ready within 30s")
}

export async function request(server: RealHostServer, method: string, path: string, body?: unknown): Promise<Response> {
  const url = new URL(path, server.url)
  url.searchParams.set("directory", server.sandbox.project)
  return fetch(url, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

export async function listPlugins(server: RealHostServer): Promise<PluginEntry[]> {
  const response = await request(server, "GET", "/api/plugin")
  const payload = (await response.json()) as { data: PluginEntry[] }
  return payload.data
}

export async function waitForPlugin(server: RealHostServer, id: string, timeoutMs = 30_000): Promise<PluginEntry> {
  const deadline = Date.now() + timeoutMs
  let last: PluginEntry | undefined
  while (Date.now() < deadline) {
    last = (await listPlugins(server)).find((plugin) => plugin.id === id)
    if (last?.state.status === "active") return last
    if (last !== undefined && last.state.status !== "loading") break
    await Bun.sleep(250)
  }
  throw new Error(`plugin ${id} is not active: ${JSON.stringify(last ?? "missing")}`)
}

export async function callRpc(server: RealHostServer, rpcID: string, method: string, input: unknown): Promise<unknown> {
  const response = await request(server, "POST", `/api/rpc/${rpcID}/${method}`, { input })
  const payload = (await response.json()) as { output?: unknown }
  if (response.status !== 200 || !("output" in payload)) {
    throw new Error(`rpc ${rpcID}.${method} failed (${response.status}): ${JSON.stringify(payload)}`)
  }
  return payload.output
}

export async function stopServer(server: RealHostServer): Promise<void> {
  if (server.process.exitCode === null) {
    server.process.kill("SIGTERM")
    await Promise.race([server.process.exited, Bun.sleep(5_000)])
    if (server.process.exitCode === null) server.process.kill("SIGKILL")
  }
}

export async function removeSandbox(sandbox: RealHostSandbox): Promise<void> {
  await rm(sandbox.root, { recursive: true, force: true })
}

export async function hostVersion(): Promise<string> {
  const output = await Bun.$`${OPENCODE_BIN} --version`.text()
  return output.trim().replace(/^opencode\s+v?/, "")
}

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dir, "..", "..")
  const evidenceArg = process.argv.indexOf("--evidence-dir")
  const evidenceDir = evidenceArg === -1 ? undefined : resolve(process.argv[evidenceArg + 1] ?? "")
  const sandbox = await createSandbox(join(repoRoot, "dist", "v2"))
  let server: RealHostServer | undefined
  try {
    server = await startServer(sandbox)
    const version = await hostVersion()
    const plugin = await waitForPlugin(server, "oh-my-openagent")
    const status = await callRpc(server, "omo", "status", {})
    const expected = { ok: true, stage: "bootstrap", plugin: "oh-my-openagent" }
    if (JSON.stringify(status) !== JSON.stringify(expected)) {
      throw new Error(`unexpected omo.status output: ${JSON.stringify(status)}`)
    }
    const summary = { host: version, plugin, rpc: { "omo.status": status } }
    console.log(JSON.stringify(summary, null, 2))
    if (evidenceDir !== undefined) {
      await mkdir(evidenceDir, { recursive: true })
      await writeFile(join(evidenceDir, "real-host-smoke.json"), `${JSON.stringify(summary, null, 2)}\n`)
      const log = (await Bun.file(server.logPath).text()).replaceAll(server.password, "<redacted>")
      await writeFile(join(evidenceDir, "server.log"), log)
    }
  } finally {
    if (server !== undefined) await stopServer(server)
    await removeSandbox(sandbox)
  }
}

if (import.meta.main) {
  await main()
}
