import { expect, test } from "bun:test"
import { buildSystemContentWithTokenLimit as v1Build } from "../../tools/delegate-task/token-limiter"
import { buildSystemContent, buildSystemContentWithTokenLimit } from "./system-content"

const SKILLS = ["# Skill one\n" + "detail line\n".repeat(400), "# Skill two\nshort"]
const APPEND = "<Category_Context>\n" + "append line\n".repeat(200) + "</Category_Context>"
const CONTEXT = "<system>\n" + "plan line\n".repeat(100) + "</system>"

test("#given V1's inputs and budgets #then the system content equals V1's", () => {
  for (const budget of [undefined, 100_000, 3_000, 900, 200, 10]) {
    const input = { agentsContext: CONTEXT, skillContents: SKILLS, categoryPromptAppend: APPEND }
    expect(buildSystemContentWithTokenLimit(input, budget)).toBe(v1Build(input, budget))
  }
  expect(buildSystemContentWithTokenLimit({ skillContents: ["  "] }, undefined)).toBeUndefined()
})

test("#given a free or local model without a budget #then V1's 24,000-token limit applies", () => {
  const long = "x\n".repeat(60_000)
  expect(buildSystemContent({ skillContents: [long], model: { providerID: "ollama", modelID: "qwen" } })).toEndWith(
    "[TRUNCATED]",
  )
  expect(buildSystemContent({ skillContents: [long], model: { providerID: "openai", modelID: "gpt-6.2-sol" } })).toBe(
    long,
  )
})
