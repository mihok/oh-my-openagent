import { describe, expect, test } from "bun:test"
import { formatDuration as v1FormatDuration } from "../../../features/background-agent/duration-formatter"
import { formatTaskStatus as v1FormatTaskStatus } from "../../../tools/background-task/task-status-format"
import type { BackgroundTask } from "./manager"
import {
  consumeNewMessages,
  formatDuration,
  formatFullSession,
  formatTaskResult,
  formatTaskStatus,
  toOutputMessages,
} from "./output"

const T0 = new Date("2026-11-20T10:30:00.000Z")
const base: BackgroundTask = {
  id: "bg_1234abcd",
  rootSessionId: "ses_parent",
  parentSessionId: "ses_parent",
  spawnDepth: 1,
  description: "Find things",
  prompt: `${"long prompt ".repeat(60)}end`,
  agent: "explore",
  status: "running",
  queuedAt: T0,
  startedAt: new Date(T0.getTime() + 2000),
  sessionId: "ses_child",
}

const entries = [
  { id: "msg_1", type: "user", text: "do it", time: { created: T0.getTime() } },
  {
    id: "msg_2",
    type: "assistant",
    agent: "explore",
    time: { created: T0.getTime() + 1000 },
    content: [
      { type: "reasoning", text: "thinking" },
      {
        type: "tool",
        name: "grep",
        state: { status: "completed", input: { pattern: "x" }, content: [{ type: "text", text: "3 hits" }] },
      },
    ],
  },
  { id: "evt", type: "idle", time: { created: T0.getTime() + 1500 } },
  {
    id: "msg_3",
    type: "assistant",
    agent: "explore",
    time: { created: T0.getTime() + 2000 },
    content: [{ type: "text", text: "Found it." }],
  },
]

describe("formatDuration and formatTaskStatus", () => {
  test("#given the same task #then the status table and durations equal V1's", () => {
    for (const end of [3_000, 125_000, 3_725_000]) {
      expect(formatDuration(T0, new Date(T0.getTime() + end))).toBe(v1FormatDuration(T0, new Date(T0.getTime() + end)))
    }
    for (const status of ["pending", "running", "completed", "error", "cancelled", "interrupt"] as const) {
      const completedAt = status === "pending" || status === "running" ? undefined : new Date(T0.getTime() + 65_000)
      const task = {
        ...base,
        status,
        ...(completedAt ? { completedAt } : {}),
        ...(status === "pending" ? { sessionId: undefined, startedAt: undefined } : {}),
      }
      expect(formatTaskStatus(task)).toBe(v1FormatTaskStatus(task as never))
    }
  })
})

describe("formatTaskResult", () => {
  test("#given a finished task #then new assistant text is returned once, then V1's no-new-output note", () => {
    const task = {
      ...base,
      sessionId: "ses_result_once",
      status: "completed" as const,
      completedAt: new Date(T0.getTime() + 65_000),
    }
    const first = formatTaskResult(task, entries)
    const second = formatTaskResult(task, entries)

    expect(first).toBe(`Task Result

Task ID: bg_1234abcd
Description: Find things
Duration: 1m 3s
Session ID: ses_result_once

---

thinking

Found it.`)
    expect(second).toContain("(No new output since last check)")
    expect(second).toContain('background_output(task_id="bg_1234abcd", full_session=true)')
  })

  test("#given an errored reply or no reply #then V1's bodies are used", () => {
    const task = { ...base, sessionId: "ses_result_error", status: "completed" as const }
    expect(
      formatTaskResult(task, [
        { id: "m", type: "assistant", error: { name: "ProviderError", message: "boom" }, content: [] },
      ]),
    ).toEndWith("Session error: ProviderError: boom")
    expect(formatTaskResult({ ...task, sessionId: "ses_none" }, [])).toEndWith("(No messages found)")
    expect(formatTaskResult({ ...task, sessionId: "ses_user" }, [entries[0] as never])).toEndWith(
      "(No assistant or tool response found)",
    )
  })
})

describe("formatFullSession", () => {
  test("#given filters #then thinking and tools appear only when asked, with message ids", () => {
    const plain = formatFullSession(base, entries, { includeThinking: false, includeToolResults: false })
    const full = formatFullSession(base, entries, {
      includeThinking: true,
      includeToolResults: true,
      messageLimit: 1,
      fromEnd: true,
    })

    expect(plain).toContain("Total messages: 2")
    expect(plain).toContain("[user] 2026-11-20T10:30:00.000Z id=msg_1\ndo it")
    expect(plain).not.toContain("[thinking]")
    expect(full).toContain("Returned: 1\nHas more: true")
    expect(full).toContain("[assistant (explore)] 2026-11-20T10:30:02.000Z id=msg_3\nFound it.")
    expect(
      formatFullSession(base, entries, {
        includeThinking: true,
        includeToolResults: true,
        sinceMessageId: "msg_1",
        messageLimit: 1,
      }),
    ).toContain('[thinking] thinking\n[tool: grep] {"pattern":"x"}\n[tool result] 3 hits')
    expect(
      formatFullSession(base, entries, { includeThinking: false, includeToolResults: false, sinceMessageId: "nope" }),
    ).toBe("Error: since_message_id not found: nope")
  })
})

test("#given the read cursor #then a shrunk or rewritten history is read from the start", () => {
  const messages = toOutputMessages(entries)
  expect(consumeNewMessages("ses_cursor", messages)).toHaveLength(3)
  expect(consumeNewMessages("ses_cursor", messages)).toHaveLength(0)
  expect(consumeNewMessages("ses_cursor", messages.slice(0, 1))).toHaveLength(1)
})
