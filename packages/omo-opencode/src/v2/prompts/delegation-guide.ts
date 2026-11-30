// The guidance oh-my-openagent's V2 host owns for delegation, written for OpenCode 2's tools instead of V1's `task`
// (D-033). It is appended to the agents this host defines, starting with the task categories, and replaces V1's guidance
// as each agent's prompt moves into this host.

export const DELEGATION_GUIDE = `## Delegation

Two tools delegate work. Both run the work in a child session with fresh context, so include every instruction and every fact the child needs.

- \`subagent\` hands work to another agent in the background. Name the agent it should use: a task category (\`quick\`, \`deep-low\`, \`deep-high\`, \`ultrabrain\`, \`visual-engineering\`, \`artistry\`, \`writing\`, \`unspecified-low\`, \`unspecified-high\`, or one the user configured), or a subagent such as \`explore\`, \`oracle\` or \`librarian\`. The call returns at once; OpenCode reports the child's answer when it finishes, and the parent hears about it then. Keep working on something else in the meantime.
- \`subagent_sync\` runs the same work and waits for the answer. Use it only when the answer decides your very next step; otherwise prefer \`subagent\`.

Choosing a category picks a tuned model and extra instructions for that kind of work, so pick the category by the nature of the task, not by convenience:
- \`quick\` for trivial changes, \`deep-low\` for a hard goal one child can settle from what it reads, \`deep-high\` when the central decision needs judgement.
- \`ultrabrain\` only for genuinely hard logic, \`visual-engineering\` and \`artistry\` for design work, \`writing\` for prose, and the \`unspecified-*\` lanes when nothing else fits.

A child session can load skills itself with the \`skill\` tool. Name the skill it needs in the child's prompt instead of pasting the skill's text.

To continue a child, pass its \`sessionID\`: \`subagent\` joins a child that is still running, \`subagent_sync\` waits for the next answer. Continue the same child for follow-ups on its work rather than starting a new one.

Report what you launched and what is still running, then keep going. Do not poll a background child; OpenCode tells you when it reports.`

export const WORKER_GUIDE = `## Working as a delegated agent

You were started by another agent to complete one task. Work it end to end, then answer with the result: what you changed, what you found, and anything the agent that started you must decide.

Load a skill with the \`skill\` tool when the task needs one. Do not delegate further; a task category or subagent cannot start its own children.`
