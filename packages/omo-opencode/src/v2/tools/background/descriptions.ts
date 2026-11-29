// V1's background tool texts, word for word except for the notification they name: on OpenCode 2 the parent hears of a
// finished task through OpenCode's own <background-result> message, not V1's <system-reminder> (D-030).
// descriptions.test.ts fails when V1's texts change.

export const BACKGROUND_OUTPUT_DESCRIPTION = `Get output from background task. Use full_session=true to fetch session messages with filters. System notifies on completion, so block=true rarely needed. - Timeout values are in milliseconds (ms), NOT seconds.

IMPORTANT: ONLY call this tool AFTER receiving a <background-result> notification for the task. Do NOT call immediately after launching a background task - wait for the notification first.`

export const BACKGROUND_CANCEL_DESCRIPTION = `Cancel running background task(s). Use all=true to cancel ALL before final answer.`

export const CALL_OMO_AGENT_DESCRIPTION = `Spawn explore/librarian agent. run_in_background REQUIRED (true=async with task_id, false=sync).

Allowed agents:
{agents}

Other built-in agents, custom agents, and task categories are intentionally not supported by this tool.

Pass \`session_id=<id>\` to continue previous agent with full context. Nested subagent depth is tracked automatically and blocked past the configured limit. Prompts MUST be in English. Use \`background_output\` for async results.`

export const WAIT_FOR_NOTIFICATION =
  "Do NOT call background_output now. Wait for <background-result> notification first. The system will deliver the result when the task completes; you do not need to poll for it."
