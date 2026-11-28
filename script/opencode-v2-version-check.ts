import { homedir } from "node:os"
import { join, resolve } from "node:path"

export const PIN_MANIFESTS = ["package.json", "packages/omo-opencode/package.json"] as const

export type VersionReport = {
  pins: Record<string, string | undefined>
  installed: string | undefined
  latest: string | undefined
}

export type VersionFinding = { level: "error" | "warning"; message: string }

export function evaluateVersions(report: VersionReport): VersionFinding[] {
  const findings: VersionFinding[] = []
  const pins = Object.entries(report.pins)
  for (const [manifest, pin] of pins) {
    if (pin === undefined) findings.push({ level: "error", message: `${manifest} does not pin @opencode/plugin` })
    else if (!/^\d+\.\d+\.\d+$/.test(pin)) {
      findings.push({ level: "error", message: `${manifest} pins @opencode/plugin to "${pin}"; use an exact version` })
    }
  }
  const distinct = new Set(pins.map(([, pin]) => pin).filter((pin) => pin !== undefined))
  if (distinct.size > 1) {
    findings.push({ level: "error", message: `@opencode/plugin pins disagree: ${[...distinct].join(", ")}` })
  }
  const pin = [...distinct][0]
  if (pin !== undefined && report.installed !== undefined && report.installed !== pin) {
    findings.push({
      level: "error",
      message: `installed OpenCode is ${report.installed} but @opencode/plugin is pinned to ${pin}`,
    })
  }
  if (report.installed === undefined) {
    findings.push({ level: "warning", message: "could not read the installed OpenCode version" })
  }
  if (pin !== undefined && report.latest !== undefined && report.latest !== pin) {
    findings.push({
      level: "error",
      message: `OpenCode ${report.latest} is out; bump @opencode/plugin from ${pin} before other V2 work (D-023)`,
    })
  }
  if (report.latest === undefined) {
    findings.push({ level: "warning", message: "could not read the latest @opencode/plugin version from npm" })
  }
  return findings
}

async function readPin(repoRoot: string, manifest: string): Promise<string | undefined> {
  const json = (await Bun.file(join(repoRoot, manifest)).json()) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  return json.dependencies?.["@opencode/plugin"] ?? json.devDependencies?.["@opencode/plugin"]
}

async function readInstalled(): Promise<string | undefined> {
  const bin = process.env.OPENCODE_BIN ?? join(homedir(), ".opencode", "bin", "opencode")
  try {
    const output = await Bun.$`${bin} --version`.quiet().text()
    return output.trim().replace(/^opencode\s+v?/, "")
  } catch {
    return undefined
  }
}

async function readLatest(): Promise<string | undefined> {
  try {
    const response = await fetch("https://registry.npmjs.org/@opencode/plugin/latest")
    if (!response.ok) return undefined
    return ((await response.json()) as { version?: string }).version
  } catch {
    return undefined
  }
}

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dir, "..")
  const pins = Object.fromEntries(
    await Promise.all(PIN_MANIFESTS.map(async (manifest) => [manifest, await readPin(repoRoot, manifest)] as const)),
  )
  const report: VersionReport = { pins, installed: await readInstalled(), latest: await readLatest() }
  const findings = evaluateVersions(report)
  console.log(JSON.stringify(report, null, 2))
  for (const finding of findings) console.log(`${finding.level}: ${finding.message}`)
  if (findings.some((finding) => finding.level === "error")) process.exit(1)
}

if (import.meta.main) {
  await main()
}
