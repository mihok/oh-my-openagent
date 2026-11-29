import { describe, expect, test } from "bun:test"
import { assistant, fakeSessions, user } from "./fake-sessions.test-helpers"
import { isNotFound, SessionStore, toSessionMessage } from "./store"

describe("toSessionMessage", () => {
  test("#given V2 user, synthetic, and assistant entries #then they map to V1's message shape", () => {
    expect(toSessionMessage(user("msg_1", 5, "hi"))).toEqual({
      id: "msg_1",
      role: "user",
      time: { created: 5 },
      parts: [{ type: "text", text: "hi" }],
    })
    expect(toSessionMessage({ id: "msg_2", type: "synthetic", text: "notice", time: { created: 6 } })?.role).toBe(
      "user",
    )
    expect(
      toSessionMessage(
        assistant("msg_3", 7, "oracle", [
          { type: "text", text: "answer" },
          { type: "reasoning", text: "why" },
          { type: "tool", name: "read", state: { status: "running", input: { path: "a.ts" }, metadata: {} } },
        ]),
      ),
    ).toEqual({
      id: "msg_3",
      role: "assistant",
      agent: "oracle",
      time: { created: 7 },
      parts: [
        { type: "text", text: "answer" },
        { type: "reasoning", text: "why" },
        { type: "tool", tool: "read", input: { path: "a.ts" } },
      ],
    })
  })

  test("#given entries that are not conversation messages #then they are dropped", () => {
    for (const type of ["idle", "compaction", "system", "shell", "skill", "agent-switched"]) {
      expect(toSessionMessage({ id: "evt", type, time: { created: 1 } })).toBeUndefined()
    }
  })
})

describe("SessionStore", () => {
  test("#given a session OpenCode does not know, or one with no entries #then messages are undefined or empty", async () => {
    const { ctx } = fakeSessions([{ id: "ses_empty", updated: 1, entries: [] }])
    const store = new SessionStore((ctx as { session: never }).session)

    expect(await store.messages("ses_missing")).toBeUndefined()
    expect(await store.messages("ses_empty")).toEqual([])
    expect(await store.info("ses_empty")).toBeNull()
  })

  test("#given a failure that is not a missing session #then it propagates", async () => {
    const failing = { context: async () => Promise.reject(new Error("database locked")) }
    await expect(new SessionStore(failing as never).messages("ses_1")).rejects.toThrow("database locked")
  })

  test("#given not-found errors in OpenCode's shapes #then they are recognized", () => {
    expect(isNotFound({ _tag: "Session.NotFoundError" })).toBe(true)
    expect(isNotFound(Object.assign(new Error("x"), { name: "NotFoundError" }))).toBe(true)
    expect(isNotFound(new Error("database locked"))).toBe(false)
  })
})
