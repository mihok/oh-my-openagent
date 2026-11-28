import type { Context } from "@opencode/plugin/promise/plugin"
import type { ProviderDefinition } from "../compat/provider"

type ProviderEditor = Parameters<Parameters<Context["provider"]["transform"]>[0]>[0]

/**
 * Adds the providers V1 injects into OpenCode's config. A provider the user already configured keeps every value they
 * set: only missing provider settings and missing model IDs are filled, as V1 did.
 */
export function applyProviderState(editor: ProviderEditor, providers: readonly ProviderDefinition[]): void {
  for (const definition of providers) {
    const existing = editor.get(definition.info.id)
    if (existing === undefined) {
      editor.add({ info: definition.info, models: definition.models })
      continue
    }
    editor.update(definition.info.id, (provider) => {
      if (!provider.package) provider.package = definition.info.package
      const settings = { ...(definition.info.settings ?? {}), ...(provider.settings ?? {}) }
      provider.settings = settings as typeof provider.settings
    })
    const missing = definition.models.filter((model) => !existing.models.has(model.id))
    if (missing.length > 0) editor.models.set(definition.info.id, [...existing.models.values(), ...missing])
  }
}
