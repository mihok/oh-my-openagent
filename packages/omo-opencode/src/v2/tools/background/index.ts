import type { Context } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { isTerminal, type BackgroundManager, type BackgroundTask } from "../../managers/background/manager"
import { formatFullSession, formatTaskResult, formatTaskStatus } from "../../managers/background/output"
import type { OmoTool } from "../index"
import { BACKGROUND_CANCEL_DESCRIPTION, BACKGROUND_OUTPUT_DESCRIPTION } from "./descriptions"

const FETCH_TIMEOUT_MS = 5000
const DEFAULT_BLOCK_TIMEOUT_MS = 60_000
const MAX_BLOCK_TIMEOUT_MS = 600_000
const POLL_MS = 100

const outputInput = z.object({
  task_id: z.string().describe("background task ID (`bg_...`) from launch/completion; not a session ID (`ses_...`)."),
  block: z
    .boolean()
    .optional()
    .describe("Wait for completion (default: false). System notifies when done, so blocking is rarely needed."),
  timeout: z.number().optional().describe("Max wait time in ms (default: 60000, max: 600000)"),
  full_session: z.boolean().optional().describe("Return full session messages with filters (default: false)"),
  include_thinking: z
    .boolean()
    .optional()
    .describe("Include thinking/reasoning parts in full_session output (default: false)"),
  message_limit: z.number().optional().describe("Max messages to return (capped at 200)"),
  since_message_id: z.string().optional().describe("Return messages after this message ID (exclusive)"),
  include_tool_results: z.boolean().optional().describe("Include tool results in full_session output (default: false)"),
  thinking_max_chars: z.number().optional().describe("Max characters for thinking content (default: 2000)"),
  from_end: z
    .boolean()
    .optional()
    .describe(
      "Read messages from the END of the session (default: false). Pass true to get the most-recent / final assistant message in the output. Recommended when you want the result of a completed task.",
    ),
})

const cancelInput = z.object({
  taskId: z.string().optional().describe("Task ID to cancel (required if all=false)"),
  all: z.boolean().optional().describe("Cancel all running background tasks (default: false)"),
})

const result = (content: string, metadata?: Record<string, unknown>) => (metadata ? { content, metadata } : { content })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function notFound(taskId: string): string {
  if (!/^ses[_-]/.test(taskId)) return `Task not found: ${taskId}`
  return `Task not found: ${taskId}

background_output expects a background task ID such as \`bg_...\`, not a session ID.
Use the \`background_task_id\` / \`Background Task ID\` from the task launch output or completion notification.
To inspect this session directly, use \`session_read(session_id="${taskId}")\`, \`session_info\`, or \`session_search\`.`
}

/** V1's `background_output` and `background_cancel` over the V2 background manager. */
export function createBackgroundTools(ctx: Pick<Context, "session">, manager: BackgroundManager): OmoTool[] {
  // OpenCode's <background-result> names the child session, so a session ID finds its task too (D-030).
  const findTask = async (taskId: string): Promise<BackgroundTask | undefined> => {
    const task = manager.getTask(taskId) ?? manager.getTaskBySession(taskId)
    if (task !== undefined || !/^bg[_-]/.test(taskId)) return task
    await sleep(POLL_MS)
    return manager.getTask(taskId)
  }

  const entries = async (sessionID: string): Promise<Array<Record<string, unknown>>> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`[background-output] session.messages timed out after ${FETCH_TIMEOUT_MS}ms`)),
        FETCH_TIMEOUT_MS,
      )
    })
    try {
      return (await Promise.race([ctx.session.context({ sessionID } as never), timeout])) as unknown as Array<
        Record<string, unknown>
      >
    } finally {
      clearTimeout(timer)
    }
  }

  const background_output: OmoTool = {
    name: "background_output",
    description: BACKGROUND_OUTPUT_DESCRIPTION,
    input: outputInput,
    execute: async (raw: unknown, context: ToolContext) => {
      const args = outputInput.parse(raw)
      try {
        let task = await findTask(args.task_id)
        if (task === undefined) return result(notFound(args.task_id))
        const metadata = {
          backgroundTaskId: task.id,
          agent: task.agent,
          ...(task.category ? { category: task.category } : {}),
          description: task.description,
          ...(task.sessionId ? { sessionId: task.sessionId, taskId: task.sessionId } : {}),
        }
        const timeoutMs = Math.min(args.timeout ?? DEFAULT_BLOCK_TIMEOUT_MS, MAX_BLOCK_TIMEOUT_MS)
        let timedOut = false
        if (args.block === true && !isTerminal(task.status)) {
          const deadline = Date.now() + timeoutMs
          while (Date.now() < deadline && !context.signal.aborted) {
            await sleep(POLL_MS)
            const current = manager.getTask(task.id)
            if (current === undefined) return result(`Task was deleted: ${args.task_id}`)
            task = current
            if (isTerminal(task.status)) break
          }
          timedOut = !isTerminal(task.status)
        }
        const active = !isTerminal(task.status)
        const timeoutNote = timedOut
          ? `\n\n> **Timed out waiting** after ${timeoutMs}ms. Task is still running; showing latest available output.`
          : ""
        const read = async () => {
          try {
            return { entries: await entries(task.sessionId as string) }
          } catch (error) {
            return { error: `Error fetching messages: ${error instanceof Error ? error.message : String(error)}` }
          }
        }
        if (args.full_session === true) {
          if (!task.sessionId) return result(formatTaskStatus(task), metadata)
          const fetched = await read()
          if ("error" in fetched) return result(fetched.error as string, metadata)
          const output = formatFullSession(task, fetched.entries, {
            includeThinking: active || args.include_thinking === true,
            includeToolResults: active || args.include_tool_results === true,
            messageLimit: args.message_limit,
            sinceMessageId: args.since_message_id,
            thinkingMaxChars: args.thinking_max_chars,
            fromEnd: args.from_end,
          })
          return result(output + timeoutNote, metadata)
        }
        if (task.status === "completed") {
          if (!task.sessionId) return result("Error: Task has no sessionID", metadata)
          const fetched = await read()
          if ("error" in fetched) return result(fetched.error as string, metadata)
          return result(formatTaskResult(task, fetched.entries), metadata)
        }
        return result(formatTaskStatus(task) + (active ? timeoutNote : ""), metadata)
      } catch (error) {
        return result(`Error getting output: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }

  const background_cancel: OmoTool = {
    name: "background_cancel",
    description: BACKGROUND_CANCEL_DESCRIPTION,
    input: cancelInput,
    execute: async (raw: unknown, context: ToolContext) => {
      const args = cancelInput.parse(raw)
      try {
        if (args.all === true) {
          const live = manager
            .descendantTasks(context.sessionID)
            .filter((task) => task.status === "running" || task.status === "pending")
          if (live.length === 0) return result("No running or pending background tasks to cancel.")
          const cancelled: Array<{ id: string; description: string; status: string; sessionID?: string }> = []
          for (const task of live) {
            const status = task.status
            if (!(await manager.cancel(task.id, { abortSession: status === "running" }))) continue
            cancelled.push({
              id: task.id,
              description: task.description,
              status,
              ...(task.sessionId ? { sessionID: task.sessionId } : {}),
            })
          }
          const rows = cancelled
            .map(
              (task) =>
                `| \`${task.id}\` | ${task.description} | ${task.status} | ${task.sessionID ? `\`${task.sessionID}\`` : "(not started)"} |`,
            )
            .join("\n")
          const continuable = cancelled.filter((task) => task.sessionID)
          const resume =
            continuable.length === 0
              ? ""
              : `
## Continue Instructions

To continue a cancelled task, use:
\`\`\`
task(task_id="<task_id>", prompt="Continue: <your follow-up>")
\`\`\`

Continuable sessions:
${continuable.map((task) => `- \`${task.sessionID}\` (${task.description})`).join("\n")}`
          return result(`Cancelled ${cancelled.length} background task(s):

| Task ID | Description | Status | Session ID |
|---------|-------------|--------|------------|
${rows}
${resume}`)
        }
        if (!args.taskId) {
          return result(
            "[ERROR] Invalid arguments: Either provide a taskId or set all=true to cancel all running tasks.",
          )
        }
        const task = manager.getTask(args.taskId)
        if (task === undefined) return result(`[ERROR] Task not found: ${args.taskId}`)
        if (task.status !== "running" && task.status !== "pending") {
          return result(`[ERROR] Cannot cancel task: current status is "${task.status}".
Only running or pending tasks can be cancelled.`)
        }
        const wasPending = task.status === "pending"
        if (!(await manager.cancel(task.id, { abortSession: !wasPending }))) {
          return result(`[ERROR] Failed to cancel task: ${task.id}`)
        }
        if (wasPending) {
          return result(`Pending task cancelled successfully

Task ID: ${task.id}
Description: ${task.description}
Status: ${task.status}`)
        }
        return result(`Task cancelled successfully

Task ID: ${task.id}
Description: ${task.description}
Session ID: ${task.sessionId}
Status: ${task.status}`)
      } catch (error) {
        return result(`[ERROR] Error cancelling task: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }

  return [background_output, background_cancel]
}
