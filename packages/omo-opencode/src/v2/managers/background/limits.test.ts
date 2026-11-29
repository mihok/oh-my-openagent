import { describe, expect, test } from "bun:test"
import {
  createSubagentDepthLimitError,
  createSubagentDescendantLimitError,
} from "../../../features/background-agent/subagent-spawn-limits"
import { maxDepthError, maxDescendantsError, resolveSpawnContext, SESSION_METADATA_KEY } from "./limits"

const lookup =
  (sessions: Record<string, { parentID?: string; metadata?: Record<string, unknown> }>) => async (id: string) =>
    sessions[id]

describe("resolveSpawnContext", () => {
  test("#given OpenCode's parent links and oh-my-openagent's own #then the lineage follows both to the root", async () => {
    const context = await resolveSpawnContext(
      "ses_sync",
      lookup({
        ses_sync: { metadata: { [SESSION_METADATA_KEY]: { parentSessionID: "ses_bg" } } },
        ses_bg: { parentID: "ses_root" },
        ses_root: {},
      }),
    )

    expect(context).toEqual({ rootSessionID: "ses_root", parentDepth: 2, childDepth: 3 })
  })

  test("#given a session that cannot be read #then spawning is blocked with V1's reason", async () => {
    await expect(resolveSpawnContext("ses_a", lookup({}))).rejects.toThrow(
      "Subagent spawn blocked: failed to resolve session lineage for ses_a, so background_task.maxDepth cannot be enforced safely. No session data returned",
    )
  })

  test("#given a parent cycle #then V1's cycle error surfaces as is", async () => {
    await expect(
      resolveSpawnContext("ses_a", lookup({ ses_a: { parentID: "ses_b" }, ses_b: { parentID: "ses_a" } })),
    ).rejects.toThrow(/^Detected a session parent cycle while resolving ses_a$/)
  })
})

test("#given the limit errors #then their text equals V1's", () => {
  expect(maxDepthError({ rootSessionID: "ses_r", parentDepth: 3, childDepth: 4 }, "ses_p", 3).message).toBe(
    createSubagentDepthLimitError({ childDepth: 4, maxDepth: 3, parentSessionID: "ses_p", rootSessionID: "ses_r" })
      .message,
  )
  expect(maxDescendantsError("ses_r", 24, 24, "ses_p").message).toBe(
    createSubagentDescendantLimitError({
      descendantCount: 24,
      maxDescendants: 24,
      parentSessionID: "ses_p",
      rootSessionID: "ses_r",
    }).message,
  )
})
