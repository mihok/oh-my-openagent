import { describe, expect, test } from "bun:test"
import type { V2AgentFields } from "../compat/agent"
import { CATEGORY_PROMPT_APPENDS } from "../delegation/categories/builtin"
import { buildCategoryAgents } from "./categories"

const junior: V2AgentFields = {
  name: "Sisyphus-Junior",
  system: "JUNIOR-PROMPT",
  permissions: [{ action: "edit", resource: "*", effect: "allow" }],
  sampling: { temperature: 0.1 },
}
const catalog = (models: string[]) => ({ available: new Set(models), variants: () => undefined })

describe("buildCategoryAgents", () => {
  test("#given a servable category #then it becomes a subagent with Sisyphus-Junior's prompt and the category's append", () => {
    const { agents } = buildCategoryAgents({
      categories: {
        quick: {
          model: "mock/one",
          variant: "low",
          prompt_append: "Be brief.",
          temperature: 0.3,
          tools: { webfetch: false },
        },
      },
      junior,
      catalog: catalog(["mock/one"]),
      takenIds: new Set(),
    })
    const quick = agents.get("quick")

    expect(quick).toMatchObject({
      name: "quick",
      mode: "subagent",
      hidden: false,
      model: { providerID: "mock", id: "one", variant: "low" },
      sampling: { temperature: 0.3 },
    })
    expect(quick?.system).toStartWith("You are Sisyphus-Junior, a focused worker.")
    expect(quick?.system).toContain(`${CATEGORY_PROMPT_APPENDS.quick}\n\nBe brief.\n\n## Working as a delegated agent`)
    expect(quick?.description).toStartWith("Trivial tasks - single file changes")
    expect(quick?.description).toContain("<Caller_Warning>")
    expect(quick?.permissions.map((rule) => `${rule.action}:${rule.effect}`)).toEqual([
      "edit:allow",
      "question:deny",
      "task:deny",
      "subagent:deny",
      "subagent_sync:deny",
      "webfetch:deny",
    ])
  })

  test("#given categories the catalog cannot serve or whose name is taken #then they are left out with the reason", () => {
    const { agents, skipped } = buildCategoryAgents({
      categories: { quick: { model: "mock/one" }, explore: { model: "mock/one" } },
      junior,
      catalog: catalog(["mock/one"]),
      takenIds: new Set(["explore"]),
    })

    expect(agents.has("quick")).toBe(true)
    expect(agents.has("ultrabrain")).toBe(false)
    expect(skipped.get("ultrabrain")).toStartWith('Category "ultrabrain" requires model "gpt-6.2-astra"')
    expect(skipped.get("explore")).toBe('an agent named "explore" already exists')
  })

  test("#given a disabled sisyphus-junior #then no category is offered", () => {
    const { agents, skipped } = buildCategoryAgents({
      categories: { quick: { model: "mock/one" } },
      junior: { ...junior, disabled: true },
      catalog: catalog(["mock/one"]),
      takenIds: new Set(),
    })
    expect(agents.size).toBe(0)
    expect(skipped.get("quick")).toBe("the sisyphus-junior agent is disabled")
  })
})
