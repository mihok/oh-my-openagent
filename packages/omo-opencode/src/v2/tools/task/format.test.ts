import { expect, test } from "bun:test"
import { buildTaskMetadataBlock as v1Block } from "../../../features/tool-metadata-store/task-metadata-contract"
import { formatDetailedError as v1Error } from "../../../tools/delegate-task/error-formatting"
import { buildSyncTaskCompletion as v1Completion } from "../../../tools/delegate-task/sync-completion-message"
import { buildSyncTaskCompletion, buildTaskMetadataBlock, fetchSyncResult, formatDetailedError } from "./format"

test("#given V1's task outputs #then the metadata block, completion, and detailed error equal V1's", () => {
  for (const link of [
    { sessionId: "ses_a", taskId: "ses_a", agent: "Sisyphus-Junior", category: "quick" },
    { sessionId: "ses_b", backgroundTaskId: "bg_1", agent: "explore" },
  ]) {
    expect(buildTaskMetadataBlock(link)).toBe(v1Block(link))
  }
  const startTime = new Date(Date.now() - 65_000)
  for (const [model, parent] of [
    [
      { providerID: "openai", modelID: "gpt-6.2-sol" },
      { providerID: "anthropic", modelID: "claude-opus-5-5" },
    ],
    [{ providerID: "openai", modelID: "gpt-6.2-sol" }, undefined],
    [undefined, undefined],
  ] as const) {
    expect(
      buildSyncTaskCompletion({
        sessionId: "ses_a",
        agent: "Sisyphus-Junior",
        category: "quick",
        model,
        parentModel: parent,
        startTime,
        text: "Done.",
      }),
    ).toBe(
      v1Completion({
        activeSessionID: "ses_a",
        agentToUse: "Sisyphus-Junior",
        args: { category: "quick" } as never,
        effectiveCategoryModel: model as never,
        parentContext: { model: parent } as never,
        startTime,
        textContent: "Done.",
      }),
    )
  }
  const args = {
    description: "Fix it",
    category: "quick",
    subagent_type: "Sisyphus-Junior",
    run_in_background: false,
    load_skills: ["git"],
    task_id: "ses_x",
  }
  expect(
    formatDetailedError("boom", {
      operation: "Execute task",
      args,
      sessionID: "ses_a",
      agent: "Sisyphus-Junior",
      category: "quick",
    }),
  ).toBe(
    v1Error("boom", {
      operation: "Execute task",
      args: args as never,
      sessionID: "ses_a",
      agent: "Sisyphus-Junior",
      category: "quick",
    }),
  )
})

test("#given a child's history #then the newest answer, the plan deliverable, or V1's errors are read", () => {
  const entries = [
    { type: "assistant", time: { created: 1 }, content: [{ type: "text", text: "<plan>first</plan>" }] },
    {
      type: "assistant",
      time: { created: 2 },
      content: [
        { type: "reasoning", text: "thinking" },
        { type: "text", text: "final" },
      ],
    },
  ]
  expect(fetchSyncResult(entries, "ses_a")).toEqual({ ok: true, text: "thinking\nfinal" })
  expect(fetchSyncResult(entries, "ses_a", { deliverableTag: "plan" })).toEqual({ ok: true, text: "first" })
  expect(fetchSyncResult([], "ses_a")).toEqual({
    ok: false,
    error: "No assistant response found.\n\nSession ID: ses_a",
  })
  expect(fetchSyncResult(entries, "ses_a", { anchor: 2 })).toEqual({
    ok: false,
    error:
      "Session completed but no new response was generated. The model may have failed silently.\n\nSession ID: ses_a",
  })
})
