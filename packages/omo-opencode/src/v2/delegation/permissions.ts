import type { PermissionRule } from "../managers/background/manager"
import { agentKey } from "./subagents"

/**
 * Rules V1 put on a delegated session: no `question`, no further delegation (unless a plan-family agent), the agent's
 * own tool restrictions, and the category's denied tools. V1's `task` maps to OpenCode's `subagent` and to
 * `subagent_sync` too (D-027, D-032).
 */
export function delegatedPermissions(
  agent: string,
  options: { allowTask: boolean; tools?: Record<string, boolean> },
): PermissionRule[] {
  const denied = new Set<string>(["question"])
  if (!options.allowTask) denied.add("task")
  const key = agentKey(agent)
  if (["explore", "librarian", "oracle"].includes(key))
    for (const tool of ["write", "edit", "task", "call_omo_agent"]) denied.add(tool)
  if (["metis", "momus"].includes(key)) for (const tool of ["write", "edit"]) denied.add(tool)
  if (key === "sisyphus-junior") denied.add("task")
  for (const [tool, allowed] of Object.entries(options.tools ?? {})) if (allowed === false) denied.add(tool)
  if (denied.has("task")) {
    denied.add("subagent")
    denied.add("subagent_sync")
  }
  return [...denied].map((action) => ({ action, resource: "*", effect: "deny" as const }))
}
