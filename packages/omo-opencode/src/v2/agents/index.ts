import { Agent } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { PermissionRule, V2AgentFields } from "../compat/agent"

type AgentEditor = Parameters<Parameters<Context["agent"]["transform"]>[0]>[0]
type Rules = AgentEditor extends { list(): readonly (infer Agent)[] }
  ? Agent extends { permissions: infer P }
    ? P
    : never
  : never

export type AgentState = {
  agents: ReadonlyMap<string, V2AgentFields>
  owned: ReadonlySet<string>
  defaultAgent: string | undefined
  /** V1's config-level rules; they apply to every agent, after the base policy and before the agent's own rules. */
  globalRules: readonly PermissionRule[]
}

const BASE_POLICY: readonly PermissionRule[] = Agent.Info.default(Agent.ID.make("base")).permissions

const sameRule = (left: PermissionRule, right: PermissionRule) =>
  left.action === right.action && left.resource === right.resource && left.effect === right.effect

// OpenCode places global rules after an agent's base policy and before its own rules. Plugins cannot add global
// rules, so V1's are inserted at that point in every agent.
function withGlobalRules(
  permissions: readonly PermissionRule[],
  globalRules: readonly PermissionRule[],
): PermissionRule[] {
  const baseLength = BASE_POLICY.every((rule, index) => permissions[index] && sameRule(rule, permissions[index]))
    ? BASE_POLICY.length
    : 0
  return [...permissions.slice(0, baseLength), ...globalRules, ...permissions.slice(baseLength)]
}

export function applyAgentState(editor: AgentEditor, state: AgentState): void {
  for (const [id, fields] of state.agents) {
    // V1 also loads agents from OpenCode's and Claude Code's agent folders. OpenCode 2 loads those itself, so an
    // agent it already has is left to it unless oh-my-openagent defines that agent.
    if (!state.owned.has(id) && editor.get(id) !== undefined) continue
    if (fields.disabled === true) {
      editor.remove(id)
      continue
    }
    editor.update(id, (agent) => {
      if (fields.name !== undefined) agent.name = fields.name as typeof agent.name
      if (fields.description !== undefined) agent.description = fields.description
      if (fields.mode !== undefined) agent.mode = fields.mode
      if (fields.hidden !== undefined) agent.hidden = fields.hidden
      if (fields.color !== undefined) agent.color = fields.color
      if (fields.steps !== undefined) agent.steps = fields.steps
      if (fields.system !== undefined) agent.system = fields.system
      if (fields.model !== undefined) agent.model = fields.model as typeof agent.model
      // An agent omo defines starts from the base policy every V2 agent gets, not from a shipped agent's narrower
      // policy, so `explore` behaves as V1's explore did.
      if (fields.permissions.length > 0) {
        agent.permissions = [...BASE_POLICY, ...fields.permissions] as Rules
      }
    })
  }
  if (state.globalRules.length > 0) {
    for (const agent of editor.list()) {
      editor.update(agent.id, (draft) => {
        draft.permissions = withGlobalRules(draft.permissions, state.globalRules) as Rules
      })
    }
  }
  if (state.defaultAgent !== undefined && editor.get(state.defaultAgent) !== undefined) {
    editor.default(state.defaultAgent)
  }
}
