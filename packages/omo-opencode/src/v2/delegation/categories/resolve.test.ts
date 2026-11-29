import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _resetMemCacheForTesting } from "../../../shared/connected-providers-cache"
import { resolveCategoryExecution as v1Resolve } from "../../../tools/delegate-task/category-resolver"
import { publishModelCatalog, type CatalogProvider } from "../../compat/v1-config"
import { resolveCategoryExecution, type CategoryRequest } from "./resolve"
import type { CategoriesConfig } from "./types"

let root: string
let previousHome: string | undefined
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-v2-categories-"))
  previousHome = process.env.HOME
  process.env.HOME = join(root, "home")
  _resetMemCacheForTesting()
})
afterEach(() => {
  process.env.HOME = previousHome
  rmSync(root, { recursive: true, force: true })
  _resetMemCacheForTesting()
})

const model = (id: string, variants: string[] = []) => ({
  id,
  variants: Object.fromEntries(variants.map((v) => [v, {}])),
})
const CATALOG: CatalogProvider[] = [
  {
    id: "openai",
    models: {
      "gpt-6-luna-fast": model("gpt-6-luna-fast", ["low", "medium"]),
      "gpt-6.2-sol": model("gpt-6.2-sol", ["low", "medium", "high"]),
      "gpt-6.2-sol-fast": model("gpt-6.2-sol-fast"),
    },
  },
  {
    id: "anthropic",
    models: {
      "claude-opus-5-5": model("claude-opus-5-5", ["medium", "max"]),
      "claude-sonnet-5-5": model("claude-sonnet-5-5", ["medium"]),
    },
  },
  { id: "google", models: { "gemini-4-argon": model("gemini-4-argon", ["low", "high"]) } },
  { id: "opencode", models: { "big-pickle": model("big-pickle") } },
]

function catalogOf(providers: CatalogProvider[]): CategoryRequest["catalog"] {
  const variants = new Map<string, string[]>()
  for (const provider of providers) {
    for (const [id, entry] of Object.entries(provider.models))
      variants.set(`${provider.id}/${id}`, Object.keys((entry as { variants?: object }).variants ?? {}))
  }
  return {
    available: new Set(variants.keys()),
    variants: (id) => variants.get(id),
    systemDefaultModel: "opencode/big-pickle",
  }
}

// V1's and V2's resolution of the same request, with V1's caches holding the same catalog.
async function both(
  category: string,
  categories?: CategoriesConfig,
  sisyphusJuniorModel?: string,
  providers = CATALOG,
) {
  await publishModelCatalog(providers)
  const v1 = await v1Resolve(
    { category, prompt: "p", description: "d", load_skills: [], run_in_background: false } as never,
    { client: {}, userCategories: categories, sisyphusJuniorModel } as never,
    undefined,
    "opencode/big-pickle",
  )
  const v2 = resolveCategoryExecution({
    category,
    categories,
    ...(sisyphusJuniorModel ? { sisyphusJuniorModel } : {}),
    catalog: catalogOf(providers),
  })
  return { v1: JSON.parse(JSON.stringify(v1)), v2: JSON.parse(JSON.stringify(v2)) }
}

describe("resolveCategoryExecution", () => {
  const cases: Array<[string, string, CategoriesConfig | undefined, string | undefined, CatalogProvider[]?]> = [
    ["a built-in category on its default model", "quick", undefined, undefined],
    ["a gated category whose exact model is served", "deep-low", undefined, undefined],
    ["a gated category whose model is missing", "ultrabrain", undefined, undefined],
    ["a category on a Gemini model", "visual-engineering", undefined, undefined],
    [
      "a user category with its own model",
      "research",
      { research: { model: "anthropic/claude-sonnet-5-5", prompt_append: "Cite sources." } },
      undefined,
    ],
    ["a user model chain nothing serves", "quick", { quick: { models: ["xai/grok-9"] } }, undefined],
    [
      "a category with no model in its chain",
      "writing",
      undefined,
      undefined,
      [{ id: "opencode", models: { "big-pickle": model("big-pickle") } }],
    ],
    ["the sisyphus-junior model override", "unspecified-high", undefined, "anthropic/claude-sonnet-5-5"],
    ["an unknown category", "nonsense", undefined, undefined],
    ["a disabled category", "quick", { quick: { disable: true } }, undefined],
  ]
  for (const [label, category, categories, override, providers] of cases) {
    test(`#given ${label} #then the result equals V1's`, async () => {
      const { v1, v2 } = await both(category, categories, override, providers)
      expect(v2).toEqual(v1)
    })
  }

  test("#given deep #then it resolves exactly like deep-low (D-031), where V1 skipped deep-low's chain", async () => {
    const deep = resolveCategoryExecution({ category: "deep", catalog: catalogOf(CATALOG) })
    const deepLow = resolveCategoryExecution({ category: "deep-low", catalog: catalogOf(CATALOG) })
    const { v1 } = await both("deep")

    expect(deep).toEqual(deepLow)
    expect(deep.fallbackChain).toBeDefined()
    expect(v1.fallbackChain).toBeUndefined()
  })

  test("#given a user variant and a model entry with its own variant #then the user's variant wins (D-031)", async () => {
    const categories: CategoriesConfig = {
      quick: { variant: "medium", models: [{ model: "openai/gpt-6-luna-fast", variant: "low" }] },
    }
    const { v1, v2 } = await both("quick", categories)

    expect(v2.categoryModel.variant).toBe("medium")
    expect(v1.categoryModel.variant).toBe("low")
  })

  test("#given a reasoning level the model has no variant for #then the reasoning effort is kept (D-031)", () => {
    const result = resolveCategoryExecution({
      category: "quick",
      categories: { quick: { model: "opencode/big-pickle", reasoning: "high" } },
      catalog: catalogOf(CATALOG),
    })
    expect(result.categoryModel).toMatchObject({
      providerID: "opencode",
      modelID: "big-pickle",
      reasoningEffort: "high",
    })
  })

  test("#given a reasoning level the model offers as a variant #then it becomes the variant", () => {
    const result = resolveCategoryExecution({
      category: "quick",
      categories: { quick: { model: "openai/gpt-6.2-sol", reasoning: "high" } },
      catalog: catalogOf(CATALOG),
    })
    expect(result.categoryModel).toMatchObject({ modelID: "gpt-6.2-sol", variant: "high" })
  })
})
