// The one place the V2 host runs V1 code (D-004): V1's `config` hook, a "config in, config out" computation that
// builds the agents (prompts, models, overrides, permissions) from oh-my-openagent's config. No V1 hook handler, plugin
// entry, or OpenCode 1 client is used.
import type { OhMyOpenCodeConfig } from "../../config"
import { validatePluginConfig } from "../../config/validate"
import { createConfigHandler } from "../../plugin-handlers/config-handler"
import { createModelCacheState } from "../../plugin-state"
import { initI18n } from "../../shared/i18n"
import { runOpenCodeStartupMigration } from "../../startup-migration"
import { AGENT_DISPLAY_NAMES, getAgentListDisplayName } from "../../shared/agent-display-names"
import {
  readConnectedProvidersCache,
  readProviderModelsCache,
  updateConnectedProvidersCache,
} from "../../shared/connected-providers-cache"

export type V1Agent = Record<string, unknown>

export type V1ConfigResult = {
  pluginConfig: OhMyOpenCodeConfig
  /** V1 agents keyed by their config key (`sisyphus`, not its display name). */
  agents: Map<string, V1Agent>
  /** Config keys of the agents oh-my-openagent defines or reshapes, as opposed to agents V1 loaded from elsewhere. */
  owned: Set<string>
  /** The config key of the default agent V1 selected. */
  defaultAgent: string | undefined
  /** V1's config-level `permission` and `tools` maps, which apply to every agent. */
  permission: Record<string, unknown>
  tools: Record<string, unknown>
  /** Providers V1 adds to OpenCode's config (OpenGateway when its key is set), in V1's provider-block shape. */
  providers: Record<string, Record<string, unknown>>
}

let startupMigration: ReturnType<typeof runOpenCodeStartupMigration> | undefined

/**
 * V1's plugin startup migrates legacy config files once per process before the config is first read. The V2 host does
 * the same, so a user moving from OpenCode 1 keeps their settings.
 */
export function runStartupMigrationOnce(directory: string): ReturnType<typeof runOpenCodeStartupMigration> {
  startupMigration ??= runOpenCodeStartupMigration({ cwd: directory })
  if (startupMigration.error !== undefined) {
    console.warn(`[oh-my-openagent/v2] legacy configuration changes were not applied: ${startupMigration.error}`)
  }
  return startupMigration
}

export type CatalogProvider = { id: string; models: Record<string, Record<string, unknown>> }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Publishes V2's available models to the cache V1's model resolution reads. V2's catalog is authoritative: V1's cache
 * keeps any provider it does not see reported, and the cache directory is shared with V1 installs, so every provider
 * the cache remembers and V2 lacks is reported with no models, which removes it.
 */
export async function publishModelCatalog(providers: readonly CatalogProvider[]): Promise<void> {
  const current = new Set(providers.map((provider) => provider.id))
  const cached = readProviderModelsCache()
  const remembered = new Set([
    ...(readConnectedProvidersCache() ?? []),
    ...(cached?.connected ?? []),
    ...Object.keys(cached?.models ?? {}),
  ])
  const gone = [...remembered].filter((id) => !current.has(id)).map((id) => ({ id, models: {} }))
  const data = { connected: [...current], all: [...providers, ...gone] }
  await updateConnectedProvidersCache({ provider: { list: async () => ({ data }) } })
}

// V1 keys visible agents by display name and adds a hidden alias under the config key. V2 agents carry an id and a
// name, so each agent appears once under its config key, taken from the visible display-name entry.
// Each built-in or overridden agent's config key and the display name V1 shows for it, where they differ.
function displayNames(pluginConfig: OhMyOpenCodeConfig): Map<string, string> {
  const overrides = pluginConfig.agents as Record<string, { displayName?: string } | undefined> | undefined
  const result = new Map<string, string>()
  for (const configKey of new Set([...Object.keys(AGENT_DISPLAY_NAMES), ...Object.keys(overrides ?? {})])) {
    const displayName = getAgentListDisplayName(configKey, overrides)
    if (displayName !== configKey) result.set(configKey, displayName)
  }
  return result
}

function byConfigKey(agents: Record<string, unknown>, names: Map<string, string>): Map<string, V1Agent> {
  const configKeyByDisplayName = new Map([...names].map(([key, name]) => [name, key]))
  const result = new Map<string, V1Agent>()
  for (const [key, agent] of Object.entries(agents)) {
    if (!isRecord(agent)) continue
    const displayName = names.get(key)
    const isAlias = displayName !== undefined && isRecord(agents[displayName])
    if (!isAlias) result.set(configKeyByDisplayName.get(key) ?? key, agent)
  }
  return result
}

export async function computeV1Config(input: { directory: string; model?: string }): Promise<V1ConfigResult> {
  // V1's `loadPluginConfig` is exactly this call.
  const pluginConfig = validatePluginConfig(input.directory).config
  initI18n(pluginConfig.i18n?.locale ? { locale: pluginConfig.i18n.locale } : undefined)
  const handler = createConfigHandler({
    ctx: { directory: input.directory },
    pluginConfig,
    modelCacheState: createModelCacheState(),
  })
  // OpenCode 2 loads its own config agents, so V1 sees none of them; `build` and `plan` are V2 built-ins.
  const config: Record<string, unknown> = { agent: {}, ...(input.model ? { model: input.model } : {}) }
  await handler(config)
  const names = displayNames(pluginConfig)
  const agents = byConfigKey(isRecord(config.agent) ? config.agent : {}, names)
  const configKeyByDisplayName = new Map([...names].map(([key, name]) => [name, key]))
  const defaultAgent =
    typeof config.default_agent === "string"
      ? (configKeyByDisplayName.get(config.default_agent) ?? config.default_agent)
      : undefined
  const owned = new Set([
    ...Object.keys(AGENT_DISPLAY_NAMES),
    ...Object.keys(pluginConfig.agents ?? {}),
    "OpenCode-Builder",
    "build",
    "plan",
  ])
  const providers = Object.fromEntries(
    Object.entries(isRecord(config.provider) ? config.provider : {}).filter(
      (entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]),
    ),
  )
  return {
    pluginConfig,
    agents,
    owned,
    defaultAgent,
    permission: isRecord(config.permission) ? config.permission : {},
    tools: isRecord(config.tools) ? config.tools : {},
    providers,
  }
}
