import { expect, test } from "bun:test"
import { createDelegateTaskPresentation } from "../../../tools/delegate-task/tool-description"
import { createTaskPresentation } from "./description"

test("#given built-in and user categories #then task's description and category examples equal V1's", () => {
  for (const userCategories of [
    undefined,
    { research: { model: "anthropic/claude-sonnet-5-5", description: "Look things up" }, quick: { disable: true } },
  ]) {
    const v1 = createDelegateTaskPresentation({ userCategories: userCategories as never })
    const v2 = createTaskPresentation(userCategories)
    expect(v2.description).toBe(v1.description)
    expect(v2.categoryExamples).toBe(v1.categoryExamples)
    expect(v2.availableCategories).toEqual(JSON.parse(JSON.stringify(v1.availableCategories)))
  }
})
