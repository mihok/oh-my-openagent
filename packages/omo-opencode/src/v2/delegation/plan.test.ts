import { expect, test } from "bun:test"
import * as v1 from "../../tools/delegate-task/constants"
import { buildTaskPrompt as v1BuildTaskPrompt } from "../../tools/delegate-task/prompt-builder"
import * as v2 from "./plan"

const categories = [
  { name: "quick", description: "Trivial tasks", model: "openai/gpt-6-luna-fast" },
  { name: "deep-low", description: "Default deep lane" },
]
const skills = [
  { name: "git", description: "Git operations ".repeat(20) },
  { name: "frontend", description: "" },
]

test("#given V1's plan preamble #then the static texts, tables, and prompt append equal V1's", () => {
  expect(v2.PLAN_AGENT_SYSTEM_PREPEND_STATIC_BEFORE_SKILLS).toBe(v1.PLAN_AGENT_SYSTEM_PREPEND_STATIC_BEFORE_SKILLS)
  expect(v2.PLAN_AGENT_SYSTEM_PREPEND_STATIC_AFTER_SKILLS).toBe(v1.PLAN_AGENT_SYSTEM_PREPEND_STATIC_AFTER_SKILLS)
  expect(v2.buildPlanAgentSystemPrepend(categories, skills)).toBe(
    v1.buildPlanAgentSystemPrepend(
      categories,
      skills.map((skill) => ({ ...skill, location: "plugin" as const })),
    ),
  )
  for (const tdd of [true, false]) {
    expect(v2.buildTaskPrompt("Plan it", true, tdd)).toBe(v1BuildTaskPrompt("Plan it", "plan", tdd))
    expect(v2.buildTaskPrompt("Do it", false, tdd)).toBe(v1BuildTaskPrompt("Do it", "oracle", tdd))
  }
})
