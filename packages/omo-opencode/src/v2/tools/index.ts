import type { Info, ToolEditor } from "@opencode/plugin/promise/tool"

/** A tool oh-my-openagent adds to OpenCode, under the same name V1 registers it with. */
export type OmoTool = Info

/** The config keys that decide which of oh-my-openagent's tools are registered. */
export type ToolSelection = {
  disabled: readonly string[]
  maxTools?: number
  /** Changes when a tool's description must be rebuilt, such as `task`'s list of categories. */
  revision?: string
}

// The order V1 drops tools in when `experimental.max_tools` caps them; tools not listed go after these, by name.
const LOW_PRIORITY_TOOL_ORDER = [
  "session_list",
  "session_read",
  "session_search",
  "session_info",
  "interactive_bash",
  "look_at",
  "call_omo_agent",
  "task_create",
  "task_get",
  "task_list",
  "task_update",
  "background_output",
  "background_cancel",
  "edit",
  "glob",
  "grep",
  "skill_mcp",
  "skill",
  "task",
  "lsp_rename",
  "lsp_prepare_rename",
  "lsp_find_references",
  "lsp_goto_definition",
  "lsp_symbols",
  "lsp_diagnostics",
]

/**
 * The tools V1 registers for this config: every tool not named in `disabled_tools`, then, when
 * `experimental.max_tools` is below the count, the lowest-priority tools dropped until it fits. The cap counts only
 * oh-my-openagent's tools, as in V1.
 */
export function selectTools<Tool extends { name: string }>(tools: readonly Tool[], selection: ToolSelection): Tool[] {
  const disabled = new Set(selection.disabled)
  const enabled = tools.filter((tool) => !disabled.has(tool.name))
  const cap = selection.maxTools
  if (!cap || enabled.length <= cap) return enabled
  const names = enabled.map((tool) => tool.name)
  const removable = [
    ...LOW_PRIORITY_TOOL_ORDER.filter((name) => names.includes(name)),
    ...names.filter((name) => !LOW_PRIORITY_TOOL_ORDER.includes(name)).sort(),
  ]
  const removed = new Set(removable.slice(0, enabled.length - cap))
  return enabled.filter((tool) => !removed.has(tool.name))
}

/**
 * Registers the selected tools as direct tools. OpenCode 2 otherwise makes a plugin tool a Code Mode tool, callable only
 * inside `execute`; V1's tools were direct tools, and the agents' prompts call them by name (D-028).
 */
export function applyToolState(editor: ToolEditor, tools: readonly OmoTool[], selection: ToolSelection): void {
  for (const tool of selectTools(tools, selection))
    editor.add({ ...tool, options: { codemode: false, ...tool.options } })
}
