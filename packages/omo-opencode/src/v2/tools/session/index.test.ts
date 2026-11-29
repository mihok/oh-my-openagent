import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  formatSearchResults as v1FormatSearchResults,
  formatSessionInfo as v1FormatSessionInfo,
  formatSessionMessages as v1FormatSessionMessages,
} from "../../../tools/session-manager/session-formatter"
import type { SessionMessage as V1Message } from "../../../tools/session-manager/types"
import { assistant, fakeSessions, idle, toolContext, user, type FakeSession } from "./fake-sessions.test-helpers"
import { createSessionTools } from "./index"

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.UTC(2026, 10, 20, 10, 30)

const recorded: FakeSession = {
  id: "ses_recorded",
  updated: T0 + 3 * DAY,
  entries: [
    user("msg_1", T0, "Find the session manager bug"),
    assistant("msg_2", T0 + 1000, "sisyphus", [
      { type: "reasoning", text: "thinking it over" },
      {
        type: "tool",
        id: "call_1",
        name: "grep",
        state: {
          status: "completed",
          input: { pattern: "session manager" },
          content: [{ type: "text", text: "3 hits" }],
        },
        time: { created: T0 + 1000 },
      },
    ]),
    assistant("msg_3", T0 + 2000, "sisyphus", [{ type: "text", text: "  The Session Manager drops pages.  " }]),
    idle("evt_1", T0 + 2500),
    { id: "msg_4", type: "synthetic", text: "Background task finished", time: { created: T0 + 3 * DAY } },
    assistant("msg_5", T0 + 3 * DAY + 5 * 60 * 60 * 1000, "oracle", [
      { type: "text", text: "Fixed in the session manager." },
    ]),
  ],
}

// The same conversation as OpenCode 1 messages, the input V1's formatter received.
const recordedV1: V1Message[] = [
  {
    id: "msg_1",
    role: "user",
    time: { created: T0 },
    parts: [{ id: "", type: "text", text: "Find the session manager bug" }],
  },
  {
    id: "msg_2",
    role: "assistant",
    agent: "sisyphus",
    time: { created: T0 + 1000 },
    parts: [
      { id: "", type: "reasoning", text: "thinking it over" },
      { id: "", type: "tool", tool: "grep", input: { pattern: "session manager" } },
    ],
  },
  {
    id: "msg_3",
    role: "assistant",
    agent: "sisyphus",
    time: { created: T0 + 2000 },
    parts: [{ id: "", type: "text", text: "  The Session Manager drops pages.  " }],
  },
  {
    id: "msg_4",
    role: "user",
    time: { created: T0 + 3 * DAY },
    parts: [{ id: "", type: "text", text: "Background task finished" }],
  },
  {
    id: "msg_5",
    role: "assistant",
    agent: "oracle",
    time: { created: T0 + 3 * DAY + 5 * 60 * 60 * 1000 },
    parts: [{ id: "", type: "text", text: "Fixed in the session manager." }],
  },
]

const other: FakeSession = {
  id: "ses_other",
  updated: T0 - DAY,
  entries: [
    user("msg_9", T0 - DAY, "unrelated work"),
    assistant("msg_10", T0 - DAY + 1, "build", [{ type: "text", text: "ok" }]),
  ],
}
const child: FakeSession = {
  id: "ses_child",
  parentID: "ses_recorded",
  updated: T0 + 4 * DAY,
  entries: [user("msg_20", T0 + 4 * DAY, "child mentions the session manager too")],
}
const elsewhere: FakeSession = { ...other, id: "ses_elsewhere", directory: "/work/other", updated: T0 + 5 * DAY }
const empty: FakeSession = { id: "ses_empty", updated: T0 + 6 * DAY, entries: [] }

let claude: string
let previousClaude: string | undefined

beforeEach(() => {
  claude = mkdtempSync(join(tmpdir(), "omo-v2-claude-"))
  previousClaude = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = claude
})

afterEach(() => {
  if (previousClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousClaude
  rmSync(claude, { recursive: true, force: true })
})

async function run(sessions: FakeSession[], name: string, input: Record<string, unknown>): Promise<string> {
  const { ctx } = fakeSessions(sessions)
  const tool = createSessionTools(ctx).find((candidate) => candidate.name === name)
  if (!tool) throw new Error(`missing tool ${name}`)
  const result = await tool.execute(input as never, toolContext())
  return String(result.content)
}

describe("createSessionTools", () => {
  test("#given V1's tool set #then the four session tools are created under V1's names", () => {
    const { ctx } = fakeSessions([])
    expect(createSessionTools(ctx).map((tool) => tool.name)).toEqual([
      "session_list",
      "session_read",
      "session_search",
      "session_info",
    ])
  })
})

describe("session_read", () => {
  test("#given a session #then it prints V1's transcript format", async () => {
    expect(await run([recorded], "session_read", { session_id: "ses_recorded" })).toBe(
      v1FormatSessionMessages(recordedV1),
    )
  })

  test("#given a limit #then the oldest messages are kept, or the newest with from_end", async () => {
    expect(await run([recorded], "session_read", { session_id: "ses_recorded", limit: 2 })).toBe(
      v1FormatSessionMessages(recordedV1.slice(0, 2)),
    )
    expect(await run([recorded], "session_read", { session_id: "ses_recorded", limit: 1, from_end: true })).toBe(
      v1FormatSessionMessages(recordedV1.slice(-1)),
    )
  })

  test("#given an unknown or empty session #then it reports the session as not found", async () => {
    expect(await run([recorded, empty], "session_read", { session_id: "ses_missing" })).toBe(
      "Session not found: ses_missing",
    )
    expect(await run([recorded, empty], "session_read", { session_id: "ses_empty" })).toBe(
      "Session not found: ses_empty",
    )
  })

  test("#given include_todos and a Claude Code todo file #then the todos follow the transcript", async () => {
    const todos = [
      { id: "1", content: "Reproduce", status: "completed" },
      { id: "2", content: "Fix", status: "in_progress" },
      { id: "3", content: "Ship", status: "pending" },
    ]
    mkdirSync(join(claude, "todos"))
    writeFileSync(join(claude, "todos", "ses_recorded.json"), JSON.stringify(todos))

    expect(await run([recorded], "session_read", { session_id: "ses_recorded", include_todos: true })).toBe(
      v1FormatSessionMessages(recordedV1, true, todos),
    )
  })
})

describe("session_info", () => {
  test("#given a session with a transcript #then it prints V1's metadata summary", async () => {
    mkdirSync(join(claude, "transcripts"))
    writeFileSync(join(claude, "transcripts", "ses_recorded.jsonl"), '{"a":1}\n{"b":2}\n')

    expect(await run([recorded], "session_info", { session_id: "ses_recorded" })).toBe(
      v1FormatSessionInfo({
        id: "ses_recorded",
        message_count: 5,
        first_message: new Date(T0),
        last_message: new Date(T0 + 3 * DAY + 5 * 60 * 60 * 1000),
        agents_used: ["sisyphus", "oracle"],
        has_todos: false,
        has_transcript: true,
        todos: [],
        transcript_entries: 2,
      }),
    )
  })

  test("#given an unknown session #then it reports the session as not found", async () => {
    expect(await run([recorded], "session_info", { session_id: "ses_missing" })).toBe("Session not found: ses_missing")
  })
})

describe("session_list", () => {
  test("#given sessions in several projects #then it lists this project's top-level sessions, newest first", async () => {
    const output = await run([other, recorded, child, elsewhere, empty], "session_list", {})

    expect(output.split("\n")).toEqual([
      "| Session ID   | Messages | First      | Last       | Agents |",
      "|--------------|----------|------------|------------|------------------|",
      "| ses_recorded | 5        | 2026-11-20 | 2026-11-23 | sisyphus, oracle |",
      "| ses_other    | 2        | 2026-11-19 | 2026-11-19 | build |",
    ])
  })

  test("#given project_path #then that project's sessions are listed", async () => {
    expect(await run([other, elsewhere], "session_list", { project_path: "/work/other/" })).toContain("ses_elsewhere")
  })

  test("#given a date range and a limit #then sessions are filtered by their last message, then limited", async () => {
    const sessions = [other, recorded]
    expect(await run(sessions, "session_list", { from_date: "2026-11-20" })).not.toContain("ses_other")
    expect(await run(sessions, "session_list", { to_date: "2026-11-20" })).not.toContain("ses_recorded")
    expect(await run(sessions, "session_list", { limit: 1 })).not.toContain("ses_other")
    expect(await run([], "session_list", {})).toBe("No sessions found.")
  })

  test("#given more sessions than a page #then every page is read", async () => {
    const many = Array.from({ length: 130 }, (_, index) => ({
      ...other,
      id: `ses_${String(index).padStart(3, "0")}`,
      updated: index,
    }))
    const { ctx, listCalls } = fakeSessions(many)
    const tool = createSessionTools(ctx).find((candidate) => candidate.name === "session_list")
    const output = String((await tool?.execute({} as never, toolContext()))?.content)

    expect(output.split("\n")).toHaveLength(132)
    expect(listCalls.map((call) => call.cursor)).toEqual([undefined, 100])
  })
})

describe("session_search", () => {
  test("#given a query #then matches come from every session, newest message first, in V1's format", async () => {
    const output = await run([recorded, child, other], "session_search", { query: "session manager" })

    expect(output).toBe(
      v1FormatSearchResults([
        {
          session_id: "ses_child",
          message_id: "msg_20",
          role: "user",
          excerpt: "child mentions the session manager too",
          match_count: 1,
          timestamp: T0 + 4 * DAY,
        },
        {
          session_id: "ses_recorded",
          message_id: "msg_5",
          role: "assistant",
          excerpt: "Fixed in the session manager.",
          match_count: 1,
          timestamp: T0 + 3 * DAY + 5 * 60 * 60 * 1000,
        },
        {
          session_id: "ses_recorded",
          message_id: "msg_3",
          role: "assistant",
          excerpt: "  The Session Manager drops pages.  ",
          match_count: 1,
          timestamp: T0 + 2000,
        },
        {
          session_id: "ses_recorded",
          message_id: "msg_1",
          role: "user",
          excerpt: "Find the session manager bug",
          match_count: 1,
          timestamp: T0,
        },
      ]),
    )
  })

  test("#given case_sensitive, session_id, and limit #then the search is narrowed accordingly", async () => {
    const sessions = [recorded, child]
    expect(await run(sessions, "session_search", { query: "Session Manager", case_sensitive: true })).toContain(
      "Found 1 matches",
    )
    expect(await run(sessions, "session_search", { query: "session manager", session_id: "ses_child" })).toContain(
      "Found 1 matches",
    )
    expect(await run(sessions, "session_search", { query: "session manager", limit: 2 })).toContain("Found 2 matches")
    expect(await run(sessions, "session_search", { query: "absent" })).toBe("No matches found.")
  })

  test("#given a session that cannot be read #then it is skipped and reported", async () => {
    const { ctx } = fakeSessions([recorded, other])
    const session = (ctx as { session: { context: (input: { sessionID: string }) => Promise<unknown> } }).session
    const context = session.context
    session.context = async (input) => {
      if (input.sessionID === "ses_other") throw new Error("database locked")
      return context(input)
    }
    const tool = createSessionTools(ctx).find((candidate) => candidate.name === "session_search")
    const output = String((await tool?.execute({ query: "session manager" } as never, toolContext()))?.content)

    expect(output).toEndWith("\n\nSkipped 1 session that could not be read: ses_other (database locked)")
  })
})
