import { expect, test } from "bun:test"
import * as v1 from "../../../tools/delegate-task/builtin-categories"
import * as v2 from "./builtin"

const MODELS = [undefined, "openai/gpt-6.2-astra", "openai/gpt-5.6-sol", "openai/gpt-5.5", "anthropic/claude-opus-5-5"]

test("#given V1's built-in categories #then every table equals V1's", () => {
  expect(v2.DEFAULT_CATEGORIES).toEqual(v1.DEFAULT_CATEGORIES as never)
  expect(v2.CATEGORY_PROMPT_APPENDS).toEqual(v1.CATEGORY_PROMPT_APPENDS)
  expect(v2.CATEGORY_DESCRIPTIONS).toEqual(v1.CATEGORY_DESCRIPTIONS)
  expect(v2.CATEGORY_CALLER_GUIDANCE).toEqual(v1.CATEGORY_CALLER_GUIDANCE)
  expect(Object.keys(v2.CATEGORY_PROMPT_APPEND_RESOLVERS)).toEqual(Object.keys(v1.CATEGORY_PROMPT_APPEND_RESOLVERS))
  for (const [name, resolve] of Object.entries(v2.CATEGORY_PROMPT_APPEND_RESOLVERS)) {
    for (const model of MODELS)
      expect(resolve(model)).toBe(v1.CATEGORY_PROMPT_APPEND_RESOLVERS[name]?.(model) as string)
  }
})

test("#given gated categories #then gate models and served models equal V1's", () => {
  const available = new Set(["openai/gpt-6.2-astra", "openai/gpt-6.2-sol-fast", "chatgpt-subscription/gpt-6.2-sol"])
  for (const name of Object.keys(v2.DEFAULT_CATEGORIES)) {
    expect(v2.builtinCategoryGateModels(name, undefined)).toEqual(v1.builtinCategoryGateModels(name, undefined))
    expect(v2.categoryGateServedModels(name, available)).toEqual(v1.categoryGateServedModels(name, available))
  }
})
