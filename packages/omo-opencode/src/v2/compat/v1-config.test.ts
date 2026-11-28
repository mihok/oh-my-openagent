import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  _resetMemCacheForTesting,
  readConnectedProvidersCache,
  readProviderModelsCache,
} from "../../shared/connected-providers-cache"
import { computeV1Config, publishModelCatalog, type CatalogProvider } from "./v1-config"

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
})
