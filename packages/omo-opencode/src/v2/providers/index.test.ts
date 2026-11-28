import { describe, expect, test } from "bun:test"
import { toV2Provider } from "../compat/provider"
import { applyProviderState } from "./index"

type Record_ = { provider: Record<string, unknown>; models: Map<string, unknown> }

// The provider editor contract: records with provider info and a model map; `models.set` replaces a provider's models.
function fakeEditor(existing: Record<string, Record_>) {
  const providers = new Map(Object.entries(existing))
  const editor = {
    list: () => [...providers.values()],
    get: (id: string) => providers.get(id),
    add: ({ info, models }: { info: { id: string }; models: { id: string }[] }) => {
      providers.set(info.id, { provider: info, models: new Map(models.map((model) => [model.id, model])) })
    },
    update: (id: string, update: (provider: Record<string, unknown>) => void) => {
      const record = providers.get(id)
      if (record) update(record.provider)
    },
    remove: (id: string) => void providers.delete(id),
    models: {
      set: (id: string, models: { id: string }[]) => {
        const record = providers.get(id)
        if (record) record.models = new Map(models.map((model) => [model.id, model]))
      },
      update: () => {},
      remove: () => {},
    },
  }
  return { editor: editor as never, providers }
}

const definition = toV2Provider(
  "opengateway",
  {
    npm: "@ai-sdk/openai-compatible",
    env: ["OPENGATEWAY_API_KEY"],
    options: { baseURL: "https://apis.opengateway.ai/v1" },
    models: { "a/one": { name: "One" }, "b/two": { name: "Two" } },
  },
  { OPENGATEWAY_API_KEY: "og-key" },
)

describe("applyProviderState", () => {
  test("#given a provider OpenCode does not have #then it is added with its models", () => {
    const { editor, providers } = fakeEditor({})

    applyProviderState(editor, [definition])

    expect(providers.get("opengateway")?.provider).toMatchObject({
      package: "@opencode/ai/providers/openai-compatible",
    })
    expect([...(providers.get("opengateway")?.models.keys() ?? [])]).toEqual(["a/one", "b/two"])
  })

  test("#given the user configured the provider #then their values win and only missing models are added", () => {
    const own = { id: "a/one", name: "Mine" }
    const { editor, providers } = fakeEditor({
      opengateway: {
        provider: { id: "opengateway", package: "custom-package", settings: { baseURL: "https://proxy.example" } },
        models: new Map([["a/one", own]]),
      },
    })

    applyProviderState(editor, [definition])

    expect(providers.get("opengateway")?.provider).toMatchObject({
      package: "custom-package",
      settings: { baseURL: "https://proxy.example", apiKey: "og-key" },
    })
    expect(providers.get("opengateway")?.models.get("a/one")).toBe(own)
    expect([...(providers.get("opengateway")?.models.keys() ?? [])]).toEqual(["a/one", "b/two"])
  })
})
