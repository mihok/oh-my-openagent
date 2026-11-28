import { describe, expect, test } from "bun:test"
import { toV2Provider } from "./provider"

const OPENGATEWAY = {
  name: "OpenGateway",
  npm: "@ai-sdk/openai-compatible",
  env: ["OPENGATEWAY_API_KEY"],
  options: { baseURL: "https://apis.opengateway.ai/v1" },
  models: {
    "anthropic/claude-fable-5": {
      name: "Claude Fable 5",
      tool_call: true,
      modalities: { input: ["text", "image"], output: ["text"] },
      cost: { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
      limit: { context: 1000000, output: 128000 },
    },
  },
}

describe("toV2Provider", () => {
  test("#given a V1 provider block and its key in the environment #then the V2 provider and models carry it", () => {
    const { info, models } = toV2Provider("opengateway", OPENGATEWAY, { OPENGATEWAY_API_KEY: "og-key" })

    expect(info).toMatchObject({
      id: "opengateway",
      name: "OpenGateway",
      activation: "enabled",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://apis.opengateway.ai/v1", apiKey: "og-key" },
    })
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      id: "anthropic/claude-fable-5",
      providerID: "opengateway",
      name: "Claude Fable 5",
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      limit: { context: 1000000, output: 128000 },
      cost: [{ input: 10, output: 50, cache: { read: 1, write: 12.5 } }],
    })
  })

  test("#given no key in the environment #then no API key is set", () => {
    expect(toV2Provider("opengateway", OPENGATEWAY, {}).info.settings).toEqual({
      baseURL: "https://apis.opengateway.ai/v1",
    })
  })

  test("#given another AI SDK package #then it gets the aisdk prefix", () => {
    expect(toV2Provider("acme", { npm: "@ai-sdk/anthropic" }, {}).info.package).toBe("aisdk:@ai-sdk/anthropic")
  })
})
