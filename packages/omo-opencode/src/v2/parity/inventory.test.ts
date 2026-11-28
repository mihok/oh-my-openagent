// Reads the V1 surface from the running V1 code. This test may import V1 modules; the V2 host may not (D-004).
import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { BuiltinAgentNameSchema, BuiltinSkillNameSchema, OhMyOpenCodeConfigSchema } from "../../config/schema"
import { createHooks } from "../../create-hooks"
import { loadBuiltinCommands } from "../../features/builtin-commands"
import { createBuiltinMcps } from "../../mcp"
import { createPluginInterface } from "../../plugin-interface"
import { createToolRegistry } from "../../plugin/tool-registry"
import { resetVersionCache, setVersionCache } from "../../shared/opencode-version"
import { INVENTORY, SLICES, type Category } from "./inventory"

const SRC = join(import.meta.dir, "..", "..")
const SHARED_SKILLS_DIR = join(SRC, "..", "..", "shared-skills", "skills")

// Every optional V1 feature switched on, so gated tools and hooks are registered too.
const allFeatures = () =>
  OhMyOpenCodeConfigSchema.parse({
    team_mode: { enabled: true },
    experimental: { task_system: true },
    hashline_edit: true,
    monitor: { enabled: true },
    goal: { enabled: true },
  })

// A stand-in for any V1 dependency: every property and call returns itself, and it is never a thenable.
const anything: never = new Proxy(function () {}, {
  get: (_target, property) => (property === "then" ? undefined : anything),
  apply: () => anything,
}) as never

const subdirectories = (dir: string) =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)

function v1Tools(): string[] {
  const { filteredTools } = createToolRegistry({
    ctx: { directory: "/nonexistent", client: {}, project: {}, worktree: "/nonexistent" } as never,
    pluginConfig: allFeatures(),
    managers: {
      backgroundManager: {},
      tmuxSessionManager: {},
      skillMcpManager: {},
      modelFallbackControllerAccessor: {},
      monitorManager: {},
    } as never,
    skillContext: {
      mergedSkills: [],
      availableSkills: [],
      browserProvider: "playwright",
      disabledSkills: new Set(),
    } as never,
    availableCategories: [],
    interactiveBashEnabled: true,
  })
  return Object.keys(filteredTools)
}

function v1Hooks(): string[] {
  // Pin the host version so no hook probes the real OpenCode binary.
  setVersionCache("1.4.0")
  try {
    const hooks = createHooks({
      ctx: { directory: "/nonexistent", client: anything } as never,
      pluginConfig: allFeatures(),
      modelCacheState: { anthropicContext1MEnabled: false, modelContextLimitsCache: new Map() } as never,
      backgroundManager: {} as never,
      isHookEnabled: () => true,
      safeHookEnabled: true,
      mergedSkills: [],
      availableSkills: [],
    })
    hooks.disposeHooks()
    return Object.keys(hooks).filter((name) => name !== "disposeHooks")
  } finally {
    resetVersionCache()
  }
}

function v1HookPoints(): string[] {
  const pluginInterface = createPluginInterface({
    ctx: { directory: "/nonexistent", client: anything } as never,
    pluginConfig: OhMyOpenCodeConfigSchema.parse({}),
    firstMessageVariantGate: anything,
    managers: anything,
    hooks: anything,
    tools: {},
  })
  // The plugin module adds the compaction hook points next to the plugin interface.
  const moduleSource = readFileSync(join(SRC, "testing", "create-plugin-module.ts"), "utf8")
  const added = [...moduleSource.matchAll(/^\s+"(experimental\.[a-z.]+)":\s*create/gm)].map((match) => match[1] ?? "")
  return [...Object.keys(pluginInterface), ...added]
}

// The TUI entry's registrations: register* functions it imports or exports.
function v1Tui(): string[] {
  const source = readFileSync(join(SRC, "tui.ts"), "utf8")
  const imported = [...source.matchAll(/^import\s*\{([^}]*)\}/gm)].flatMap((match) =>
    (match[1] ?? "").split(",").map((name) => name.trim()),
  )
  const exported = [...source.matchAll(/^export function (\w+)/gm)].map((match) => match[1] ?? "")
  return [...imported, ...exported].filter((name) => /^register[A-Z]/.test(name))
}

const V1_SURFACES: Record<Category, () => string[]> = {
  "hook points": v1HookPoints,
  agents: () => [...BuiltinAgentNameSchema.options],
  tools: v1Tools,
  hooks: v1Hooks,
  commands: () => Object.keys(loadBuiltinCommands()),
  mcps: () => Object.keys(createBuiltinMcps([], {})),
  "shared skills": () => subdirectories(SHARED_SKILLS_DIR),
  "builtin skills": () => [...BuiltinSkillNameSchema.options],
  features: () => subdirectories(join(SRC, "features")),
  "config keys": () => Object.keys(OhMyOpenCodeConfigSchema.shape),
  tui: v1Tui,
}

describe("V1 parity inventory", () => {
  test.each(Object.keys(INVENTORY) as Category[])("%s match the running V1 code", (category) => {
    // given
    const listed = new Set(Object.keys(INVENTORY[category]))

    // when
    const v1 = new Set(V1_SURFACES[category]())

    // then
    expect({
      missingRows: [...v1].filter((name) => !listed.has(name)).sort(),
      staleRows: [...listed].filter((name) => !v1.has(name)).sort(),
    }).toEqual({ missingRows: [], staleRows: [] })
  })

  test("every row names a known slice", () => {
    const slices = new Set<string>(SLICES)
    const unknown = Object.entries(INVENTORY).flatMap(([category, entries]) =>
      Object.entries(entries)
        .filter(([, row]) => !slices.has(row.slice))
        .map(([name]) => `${category}: ${name}`),
    )
    expect(unknown).toEqual([])
  })
})
