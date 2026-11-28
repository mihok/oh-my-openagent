// Translates providers V1 adds to OpenCode 1's `config.provider` into V2 provider and model definitions.
import { Model, Provider } from "@opencode/plugin"

export type ProviderDefinition = {
  info: Provider.Info
  models: Model.Info[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const numberOr = (value: unknown, fallback: number): number => (typeof value === "number" ? value : fallback)
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined

// The migration guide: a V1 `npm` package becomes `package` with the `aisdk:` prefix. OpenCode 2 ships its own
// OpenAI-compatible provider, which the plugin docs use for this case.
function packageFor(npm: unknown): string {
  if (npm === "@ai-sdk/openai-compatible") return "@opencode/ai/providers/openai-compatible"
  return typeof npm === "string" && npm !== "" ? `aisdk:${npm}` : ""
}

function modelFor(providerID: Provider.ID, id: string, config: Record<string, unknown>): Model.Info {
  const base = Model.Info.default(providerID, Model.ID.make(id))
  const modalities = isRecord(config.modalities) ? config.modalities : {}
  const limit = isRecord(config.limit) ? config.limit : {}
  const cost = isRecord(config.cost) ? config.cost : undefined
  return {
    ...base,
    name: typeof config.name === "string" ? config.name : base.name,
    capabilities: {
      ...base.capabilities,
      tools: typeof config.tool_call === "boolean" ? config.tool_call : base.capabilities.tools,
      input: (strings(modalities.input) ?? base.capabilities.input) as typeof base.capabilities.input,
      output: (strings(modalities.output) ?? base.capabilities.output) as typeof base.capabilities.output,
    },
    limit: {
      ...base.limit,
      context: numberOr(limit.context, base.limit.context),
      output: numberOr(limit.output, base.limit.output),
    },
    cost: cost
      ? [
          {
            input: numberOr(cost.input, 0),
            output: numberOr(cost.output, 0),
            cache: { read: numberOr(cost.cache_read, 0), write: numberOr(cost.cache_write, 0) },
          },
        ]
      : base.cost,
    // The schema brands its numbers and strings; the values above are plain and checked by the host on load.
  } as unknown as Model.Info
}

/**
 * A V1 provider block as a V2 provider definition. The API key comes from the first environment variable V1 lists
 * that is set, which is how OpenCode 1 resolved it.
 */
export function toV2Provider(
  id: string,
  config: Record<string, unknown>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProviderDefinition {
  const providerID = Provider.ID.make(id)
  const options = isRecord(config.options) ? config.options : {}
  const apiKey = (strings(config.env) ?? [])
    .map((name) => env[name])
    .find((value) => value !== undefined && value !== "")
  const settings: Record<string, unknown> = {}
  if (typeof options.baseURL === "string") settings.baseURL = options.baseURL
  if (apiKey !== undefined) settings.apiKey = apiKey
  const info = {
    ...Provider.Info.empty(providerID),
    name: typeof config.name === "string" ? config.name : id,
    activation: "enabled",
    package: packageFor(config.npm),
    settings,
  } as Provider.Info
  const models = Object.entries(isRecord(config.models) ? config.models : {})
    .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
    .map(([modelID, model]) => modelFor(providerID, modelID, model))
  return { info, models }
}
