import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  _resetMemCacheForTesting,
  readConnectedProvidersCache,
  readProviderModelsCache,
} from "../../shared/connected-providers-cache"
import { computeV1Config, publishModelCatalog, runStartupMigrationOnce, type CatalogProvider } from "./v1-config"

const FREE_CATALOG: CatalogProvider[] = [{ id: "opencode", models: { "big-pickle": { id: "big-pickle" } } }]
const GPT_CATALOG: CatalogProvider[] = [
  ...FREE_CATALOG,
  { id: "openai", models: { "gpt-6-sol": { id: "gpt-6-sol" }, "gpt-5.6-sol": { id: "gpt-5.6-sol" } } },
]

// The test process shares one home with every other test file, and some of them write a user config there, so each
// test gets its own home: `<root>/home`, with the project at `<root>/work`.
let root: string
let project: string
let previousHome: string | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-v2-v1config-"))
  project = join(root, "work")
  mkdirSync(project)
  previousHome = process.env.HOME
  process.env.HOME = join(root, "home")
  _resetMemCacheForTesting()
})

afterEach(() => {
  process.env.HOME = previousHome
  rmSync(root, { recursive: true, force: true })
  _resetMemCacheForTesting()
})

function write(path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

describe("publishModelCatalog", () => {
  test("#given providers V1's cache remembers and V2 lacks #then they are dropped", async () => {
    await publishModelCatalog([
      { id: "anthropic", models: { "claude-opus-5-5": { id: "claude-opus-5-5" } } },
      ...FREE_CATALOG,
    ])

    await publishModelCatalog(FREE_CATALOG)

    expect(readConnectedProvidersCache()).toEqual(["opencode"])
    expect(Object.keys(readProviderModelsCache()?.models ?? {})).toEqual(["opencode"])
  })
})

describe("computeV1Config", () => {
  test("#given the default config #then V1's agents come back under their config keys", async () => {
    await publishModelCatalog(FREE_CATALOG)

    const result = await computeV1Config({ directory: project, model: "opencode/big-pickle" })

    const ids = [...result.agents.keys()]
    for (const id of ["sisyphus", "prometheus", "atlas", "oracle", "librarian", "explore", "metis", "momus"]) {
      expect(ids).toContain(id)
    }
    expect(ids).toContain("multimodal-looker")
    expect(ids).toContain("sisyphus-junior")
    expect(ids).not.toContain("Sisyphus - ultraworker")
    expect(result.agents.get("sisyphus")).toMatchObject({ name: "Sisyphus - ultraworker", mode: "primary" })
    expect(typeof result.agents.get("sisyphus")?.prompt).toBe("string")
    expect(result.agents.get("build")).toEqual({ mode: "subagent", hidden: true })
    expect(result.defaultAgent).toBe("sisyphus")
    expect(result.owned.has("build")).toBe(true)
  })

  test("#given the catalog has the GPT models Hephaestus needs #then Hephaestus is registered", async () => {
    await publishModelCatalog(FREE_CATALOG)
    const without = await computeV1Config({ directory: project, model: "opencode/big-pickle" })
    _resetMemCacheForTesting()
    await publishModelCatalog(GPT_CATALOG)
    const withGpt = await computeV1Config({ directory: project, model: "opencode/big-pickle" })

    expect(without.agents.has("hephaestus")).toBe(false)
    expect(withGpt.agents.get("hephaestus")).toMatchObject({ model: "openai/gpt-6-sol" })
  })

  test("#given user and project configs #then the project overrides the user, and both override defaults", async () => {
    await publishModelCatalog(GPT_CATALOG)
    write(
      "home/.omo/omo.jsonc",
      JSON.stringify({ agents: { oracle: { model: "openai/gpt-6-sol" }, metis: { model: "openai/gpt-6-sol" } } }),
    )
    write(
      "work/.omo/omo.jsonc",
      JSON.stringify({
        agents: {
          oracle: { model: "opencode/big-pickle" },
          sisyphus: { prompt_append: "OMO-V2-PROMPT-APPEND" },
          librarian: { disable: true },
        },
      }),
    )

    const result = await computeV1Config({ directory: project, model: "opencode/big-pickle" })

    expect(result.agents.get("oracle")).toMatchObject({ model: "opencode/big-pickle" })
    expect(result.agents.get("metis")).toMatchObject({ model: "openai/gpt-6-sol" })
    expect(String(result.agents.get("sisyphus")?.prompt)).toContain("OMO-V2-PROMPT-APPEND")
    expect(result.agents.get("librarian")).toMatchObject({ disable: true })
    expect(result.defaultAgent).toBe("sisyphus")
  })

  test("#given a Claude Code agent in the project #then it is returned as an agent omo does not own", async () => {
    await publishModelCatalog(FREE_CATALOG)
    write(
      "work/.claude/agents/reviewer.md",
      "---\nname: reviewer\ndescription: Reviews changes\n---\nReview the diff.\n",
    )

    const result = await computeV1Config({ directory: project, model: "opencode/big-pickle" })

    expect(result.agents.get("reviewer")).toMatchObject({ description: expect.stringContaining("Reviews changes") })
    expect(result.owned.has("reviewer")).toBe(false)
  })

  test("#given the default config #then V1's config-level rules deny subagents and V1-only tools everywhere", async () => {
    await publishModelCatalog(FREE_CATALOG)

    const result = await computeV1Config({ directory: project, model: "opencode/big-pickle" })

    expect(result.permission).toMatchObject({ task: "deny", webfetch: "allow", external_directory: "allow" })
    expect(result.tools).toMatchObject({ "grep_app_*": false, "task_*": false, teammate: false })
    expect(result.agents.get("sisyphus")?.permission).toMatchObject({ task: "allow" })
  })

  test("#given OPENGATEWAY_API_KEY #then V1 adds the OpenGateway provider, and without it does not", async () => {
    await publishModelCatalog(FREE_CATALOG)
    const without = await computeV1Config({ directory: project, model: "opencode/big-pickle" })
    const previous = process.env.OPENGATEWAY_API_KEY
    process.env.OPENGATEWAY_API_KEY = "og-test-key"
    try {
      const withKey = await computeV1Config({ directory: project, model: "opencode/big-pickle" })

      expect(without.providers.opengateway).toBeUndefined()
      expect(withKey.providers.opengateway).toMatchObject({
        npm: "@ai-sdk/openai-compatible",
        env: ["OPENGATEWAY_API_KEY"],
        options: { baseURL: "https://apis.opengateway.ai/v1" },
      })
      expect(Object.keys(withKey.providers.opengateway?.models as object).length).toBeGreaterThan(0)
    } finally {
      if (previous === undefined) delete process.env.OPENGATEWAY_API_KEY
      else process.env.OPENGATEWAY_API_KEY = previous
    }
  })

  test("#given OpenCode settings in the [opencode] block #then V1 applies them to the agents", async () => {
    await publishModelCatalog(GPT_CATALOG)
    write(
      "work/agents/custom-reviewer.md",
      "---\nname: custom-reviewer\ndescription: Custom review agent\n---\nReview.\n",
    )
    write(
      "work/.omo/omo.jsonc",
      JSON.stringify({
        "[opencode]": {
          agent_order: ["oracle", "sisyphus"],
          disabled_providers: ["openai"],
          agents: { oracle: { model: "openai/gpt-6-sol", fallback_models: ["opencode/big-pickle"] } },
          disabled_agents: ["momus"],
          sisyphus_agent: { planner_enabled: false, default_builder_enabled: true },
          agent_definitions: [join(project, "agents", "custom-reviewer.md")],
        },
      }),
    )

    const result = await computeV1Config({ directory: project, model: "opencode/big-pickle" })
    const ids = [...result.agents.keys()]

    expect(ids.indexOf("oracle")).toBeLessThan(ids.indexOf("sisyphus"))
    // V1 substitutes a configured model on a disabled provider with the first allowed fallback.
    expect(result.agents.get("oracle")?.model).toBe("opencode/big-pickle")
    expect(result.agents.has("momus")).toBe(false)
    expect(result.agents.has("prometheus")).toBe(false)
    expect(result.agents.has("OpenCode-Builder")).toBe(true)
    expect(result.agents.get("custom-reviewer")).toMatchObject({
      description: expect.stringContaining("Custom review agent"),
    })
  })
})

describe("runStartupMigrationOnce", () => {
  test("#given repeated calls #then V1's startup migration runs once per process", () => {
    const first = runStartupMigrationOnce(project)

    expect(runStartupMigrationOnce(project)).toBe(first)
    expect(first.error).toBeUndefined()
  })
})
