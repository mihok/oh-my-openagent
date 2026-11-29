// Every V1 surface the OpenCode 2 host must reach parity with, and the slice that owns it.
// inventory.test.ts derives each category from the running V1 code and fails when a V1 surface
// has no row here, or a row names a surface V1 no longer has. Flip a row to "passing" only in the
// PR whose real-host evidence proves it (D-017). A config key's row passes when the host loads it exactly as V1 does and
// applies its OpenCode-level effect; what a key changes inside a hook or tool is that hook's or tool's row (D-026).

export const SLICES = [
  "agents",
  "config",
  "delegation",
  "context",
  "tools",
  "commands-mcp-skills",
  "continuation",
  "team-monitor-tui",
] as const

type Slice = (typeof SLICES)[number]
type ParityStatus = "pending" | "passing" | "out-of-scope"
type ParityRow = { slice: Slice; status: ParityStatus; reason?: string }

const rows = <Name extends string>(
  slice: Slice,
  names: readonly Name[],
  status: ParityStatus = "pending",
  reason?: string,
): Record<Name, ParityRow> =>
  Object.fromEntries(names.map((name) => [name, reason ? { slice, status, reason } : { slice, status }])) as Record<
    Name,
    ParityRow
  >

// V1 plugin hook points (the keys V1 returns to OpenCode 1).
const HOOK_POINTS = {
  ...rows("config", ["config"], "passing"),
  ...rows("delegation", ["tool"], "passing"),
  ...rows("context", [
    "chat.message",
    "chat.params",
    "chat.headers",
    "experimental.chat.messages.transform",
    "experimental.chat.system.transform",
  ]),
  ...rows("tools", ["tool.definition", "tool.execute.before", "tool.execute.after"]),
  ...rows("commands-mcp-skills", ["command.execute.before"]),
  ...rows("continuation", ["event", "experimental.session.compacting", "experimental.compaction.autocontinue"]),
}

// Built-in agents (config BuiltinAgentNameSchema).
const AGENTS = rows(
  "agents",
  [
    "sisyphus",
    "hephaestus",
    "prometheus",
    "oracle",
    "librarian",
    "explore",
    "multimodal-looker",
    "metis",
    "momus",
    "atlas",
    "sisyphus-junior",
  ],
  "passing",
)

// Tools V1 registers with every optional feature enabled.
const TOOLS = {
  ...rows("delegation", ["task"], "passing"),
  ...rows("delegation", ["call_omo_agent", "background_output", "background_cancel"], "passing"),
  ...rows("delegation", ["session_info", "session_list", "session_read", "session_search"], "passing"),
  ...rows("tools", ["glob", "grep", "edit", "look_at", "interactive_bash", "skill", "skill_mcp"]),
  ...rows("continuation", [
    "task_create",
    "task_get",
    "task_list",
    "task_update",
    "create_goal",
    "get_goal",
    "update_goal",
  ]),
  ...rows("team-monitor-tui", [
    "team_create",
    "team_delete",
    "team_list",
    "team_status",
    "team_send_message",
    "team_shutdown_request",
    "team_approve_shutdown",
    "team_reject_shutdown",
    "team_task_create",
    "team_task_get",
    "team_task_list",
    "team_task_update",
    "monitor_start",
    "monitor_stop",
    "monitor_list",
    "monitor_output",
  ]),
}

// Hooks V1 creates (createHooks keys).
const HOOKS = {
  ...rows("delegation", [
    "backgroundNotificationHook",
    "delegateTaskRetry",
    "emptyTaskResponseDetector",
    "momusReviewPersistence",
    "taskResumeInfo",
    "unstableAgentBabysitter",
  ]),
  ...rows("context", [
    "agentUsageReminder",
    "btwSideContextInjector",
    "categorySkillReminder",
    "contextInjectorMessagesTransform",
    "noHephaestusNonGpt",
    "noSisyphusGpt",
    "directoryAgentsInjector",
    "directoryReadmeInjector",
    "hephaestusAgentsMdInjector",
    "keywordDetector",
    "rulesInjector",
    "thinkMode",
    "toolPairValidator",
  ]),
  ...rows("tools", [
    "astGrepSgProvision",
    "bashFileReadGuard",
    "commentChecker",
    "editErrorRecovery",
    "fsyncSkipWarning",
    "hashlineReadEnhancer",
    "interactiveBashSession",
    "jsonErrorRecovery",
    "nonInteractiveEnv",
    "notepadWriteGuard",
    "planFormatValidator",
    "prometheusMdOnly",
    "questionLabelTruncator",
    "readImageResizer",
    "sisyphusJuniorNotepad",
    "toolOutputTruncator",
    "webfetchRedirectGuard",
    "writeExistingFileGuard",
  ]),
  ...rows("commands-mcp-skills", ["autoSlashCommand", "claudeCodeHooks"]),
  ...rows("continuation", [
    "anthropicContextWindowLimitRecovery",
    "atlasHook",
    "compactionContextInjector",
    "compactionTodoPreserver",
    "goal",
    "modelFallback",
    "preemptiveCompaction",
    "runtimeFallback",
    "stopContinuationGuard",
    "tasksTodowriteDisabler",
    "todoContinuationEnforcer",
    "todoDescriptionOverride",
    "ulwExecute",
  ]),
  ...rows("team-monitor-tui", [
    "autoUpdateChecker",
    "legacyPluginToast",
    "monitorStatusInjector",
    "nativeEditionNudge",
    "sessionNotification",
    "teamMailboxInjector",
    "teamModeStatusInjector",
    "teamToolGating",
  ]),
}

// Built-in commands (loadBuiltinCommands keys).
const COMMANDS = rows("commands-mcp-skills", [
  "goal",
  "handoff",
  "hyperplan",
  "refactor",
  "remove-ai-slops",
  "stop-continuation",
  "ulw-execute",
])

// Built-in MCP servers (createBuiltinMcps keys).
const MCPS = rows("commands-mcp-skills", ["websearch", "context7", "grep_app", "lsp"])

// Skills shipped in packages/shared-skills/skills.
const SHARED_SKILLS = rows("commands-mcp-skills", [
  "ast-grep",
  "browser",
  "coding-agent-sessions",
  "data-scientist",
  "debugging",
  "eval-integrity",
  "frontend",
  "git",
  "github",
  "init-deep",
  "lsp-setup",
  "programming",
  "refactor",
  "remove-ai-slops",
  "review-work",
  "ultimate-browsing",
  "ulw-execute",
  "ulw-plan",
  "ulw-research",
  "visual-qa",
])

// Built-in skill names (config BuiltinSkillNameSchema).
const BUILTIN_SKILLS = rows("commands-mcp-skills", [
  "playwright",
  "dev-browser",
  "frontend",
  "git",
  "git-master",
  "review-work",
  "remove-ai-slops",
  "init-deep",
  "debugging",
  "security-research",
  "security-review",
  "hyperplan",
  "visual-qa",
  "team-mode",
])

// Feature modules (packages/omo-opencode/src/features/*).
const FEATURES = {
  ...rows("agents", ["claude-code-agent-loader"], "passing"),
  ...rows("config", ["opengateway-provider"], "passing"),
  ...rows("delegation", ["background-agent"]),
  ...rows("context", ["btw-side", "context-injector", "hook-message-injector"]),
  ...rows("tools", ["tool-metadata-store"]),
  ...rows("commands-mcp-skills", [
    "builtin-commands",
    "claude-code-command-loader",
    "claude-code-mcp-loader",
    "claude-code-session-state",
    "mcp-oauth",
    "opencode-runtime-skills",
    "opencode-skill-loader",
    "skill-mcp-manager",
  ]),
  ...rows("continuation", ["boulder-state", "claude-tasks", "run-continuation-state"]),
  ...rows("team-monitor-tui", [
    "monitor",
    "native-edition-nudge",
    "task-toast-manager",
    "team-mode",
    "tmux-subagent",
    "tui-sidebar",
  ]),
}

// Top-level keys of the oh-my-openagent config (OhMyOpenCodeConfigSchema).
const CONFIG_KEYS = {
  ...rows(
    "config",
    [
      "$schema",
      "_migrations",
      "agent_definitions",
      "agent_order",
      "agents",
      "default_mode",
      "disabled_agents",
      "disabled_hooks",
      "disabled_providers",
      "disabled_tools",
      "experimental",
      "i18n",
      "model_capabilities",
      "sisyphus",
      "sisyphus_agent",
    ],
    "passing",
  ),
  ...rows("config", ["default_run_agent"], "out-of-scope", "Read only by V1's `run` CLI; the omo CLI is out of scope."),
  ...rows(
    "config",
    ["telemetry"],
    "out-of-scope",
    "V1's plugin telemetry (usage reports to upstream's PostHog) is left behind by maintainer decision (D-029).",
  ),
  ...rows("delegation", ["babysitting", "background_task"]),
  ...rows("delegation", ["categories"], "passing"),
  ...rows("context", ["keyword_detector"]),
  ...rows("tools", ["comment_checker", "hashline_edit"]),
  ...rows("commands-mcp-skills", [
    "browser_automation_engine",
    "claude_code",
    "disabled_commands",
    "disabled_mcps",
    "disabled_skills",
    "git_master",
    "mcp_env_allowlist",
    "skills",
    "websearch",
  ]),
  ...rows("continuation", [
    "goal",
    "model_fallback",
    "new_task_system_enabled",
    "ralph_loop",
    "runtime_fallback",
    "start_work",
    "ulw_execute",
  ]),
  ...rows("team-monitor-tui", ["auto_update", "monitor", "notification", "openclaw", "team_mode", "tmux", "tui"]),
}

// TUI registrations in the V1 TUI entry (packages/omo-opencode/src/tui.ts).
const TUI = rows("team-monitor-tui", [
  "registerBtwSideTui",
  "registerNativeEditionNudgeTui",
  "registerSidebarContentSlot",
])

export const INVENTORY = {
  "hook points": HOOK_POINTS,
  agents: AGENTS,
  tools: TOOLS,
  hooks: HOOKS,
  commands: COMMANDS,
  mcps: MCPS,
  "shared skills": SHARED_SKILLS,
  "builtin skills": BUILTIN_SKILLS,
  features: FEATURES,
  "config keys": CONFIG_KEYS,
  tui: TUI,
} as const

export type Category = keyof typeof INVENTORY
