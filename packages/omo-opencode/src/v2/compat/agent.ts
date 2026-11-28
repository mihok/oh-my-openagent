// Translates one agent from V1's config shape (OpenCode 1 `config.agent[key]`) to the fields of a V2 `Agent.Info`.

export type PermissionEffect = "allow" | "deny" | "ask"
export type PermissionRule = { action: string; resource: string; effect: PermissionEffect }
export type ModelRef = { providerID: string; id: string; variant?: string }

export type V2AgentFields = {
  /** V1 drops a disabled agent; OpenCode 1 removed it, so in V2 the agent must not exist. */
  disabled?: boolean
  name?: string
  description?: string
  mode?: "primary" | "subagent" | "all"
  hidden?: boolean
  color?: string
  steps?: number
  system?: string
  model?: ModelRef
  permissions: PermissionRule[]
  /** Sampling and provider options V1 set on the agent. V2 applies them per request, not on the agent (D-024). */
  sampling: Record<string, unknown>
}

// The OpenCode 2 migration guide: `bash` is now `shell`, `task` is now `subagent`, `write` and `patch` are now `edit`.
// V1's other file-editing tools fold into `edit` the same way. V1's `task` also named oh-my-openagent's own delegation
// tool, which replaced OpenCode 1's `task`; on V2 that tool keeps the name `task`, so a `task` rule covers both.
const RENAMED_ACTIONS: Record<string, readonly string[]> = {
  bash: ["shell"],
  task: ["subagent", "task"],
  write: ["edit"],
  patch: ["edit"],
  apply_patch: ["edit"],
  multiedit: ["edit"],
}

const SAMPLING_KEYS = ["temperature", "top_p", "topP", "maxTokens", "thinking", "reasoningEffort", "textVerbosity"]
const MODES = new Set(["primary", "subagent", "all"])
const EFFECTS = new Set(["allow", "deny", "ask"])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const actionsFor = (tool: string): readonly string[] => RENAMED_ACTIONS[tool] ?? [tool]

export function parseModelRef(model: unknown, variant?: unknown): ModelRef | undefined {
  if (typeof model !== "string") return undefined
  const slash = model.indexOf("/")
  if (slash <= 0 || slash === model.length - 1) return undefined
  const ref: ModelRef = { providerID: model.slice(0, slash), id: model.slice(slash + 1) }
  if (typeof variant === "string" && variant !== "") ref.variant = variant
  return ref
}

// V2 evaluates rules in order and the last match wins. A V1 pattern map applied its most specific pattern, so the
// catch-all comes first and longer patterns follow.
// V1's `*` key is the agent's default for every tool, so it comes before the per-tool rules.
const catchAllFirst = ([left]: [string, unknown], [right]: [string, unknown]) =>
  left === "*" ? -1 : right === "*" ? 1 : 0

function rulesForPermission(permission: unknown): PermissionRule[] {
  if (!isRecord(permission)) return []
  return Object.entries(permission)
    .sort(catchAllFirst)
    .flatMap(([tool, value]): PermissionRule[] =>
      actionsFor(tool).flatMap((action): PermissionRule[] => {
        if (typeof value === "string") {
          return EFFECTS.has(value) ? [{ action, resource: "*", effect: value as PermissionEffect }] : []
        }
        if (!isRecord(value)) return []
        return Object.entries(value)
          .filter((entry): entry is [string, PermissionEffect] => typeof entry[1] === "string" && EFFECTS.has(entry[1]))
          .sort(([left], [right]) => (left === "*" ? -1 : right === "*" ? 1 : left.length - right.length))
          .map(([resource, effect]) => ({ action, resource, effect }))
      }),
    )
}

function rulesForTools(tools: unknown): PermissionRule[] {
  if (!isRecord(tools)) return []
  return Object.entries(tools)
    .filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean")
    .flatMap(([tool, enabled]) =>
      actionsFor(tool).map((action) => ({ action, resource: "*", effect: enabled ? "allow" : "deny" }) as const),
    )
}

/** V1 `permission` and `tools` maps, at the agent or config level, as ordered V2 rules. */
export function toV2Rules(permission: unknown, tools: unknown): PermissionRule[] {
  return [...rulesForPermission(permission), ...rulesForTools(tools)]
}

export function toV2AgentFields(agent: Record<string, unknown>): V2AgentFields {
  const fields: V2AgentFields = {
    permissions: toV2Rules(agent.permission, agent.tools),
    sampling: {},
  }
  if (agent.disable === true || agent.disabled === true) fields.disabled = true
  if (typeof agent.name === "string" && agent.name !== "") fields.name = agent.name
  if (typeof agent.description === "string") fields.description = agent.description
  if (typeof agent.mode === "string" && MODES.has(agent.mode)) fields.mode = agent.mode as V2AgentFields["mode"]
  if (typeof agent.hidden === "boolean") fields.hidden = agent.hidden
  if (typeof agent.color === "string") fields.color = agent.color
  const steps = agent.steps ?? agent.maxSteps
  if (typeof steps === "number" && Number.isInteger(steps) && steps > 0) fields.steps = steps
  if (typeof agent.prompt === "string" && agent.prompt !== "") fields.system = agent.prompt
  const model = parseModelRef(agent.model, agent.variant)
  if (model) fields.model = model
  for (const key of SAMPLING_KEYS) {
    if (agent[key] !== undefined) fields.sampling[key] = agent[key]
  }
  if (isRecord(agent.options)) Object.assign(fields.sampling, agent.options)
  return fields
}
