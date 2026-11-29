import { describe, expect, test } from "bun:test"
import { trimToolsToCap } from "../../plugin/tool-registry-trimming"
import { applyToolState, selectTools } from "./index"

const NAMES = [
  "task",
  "call_omo_agent",
  "session_list",
  "session_read",
  "session_search",
  "session_info",
  "background_output",
  "background_cancel",
  "look_at",
  "skill",
  "zeta_custom",
  "alpha_custom",
]
const tools = NAMES.map((name) => ({ name }))

// V1's registry after trimming to `cap`.
function v1Selection(cap: number): string[] {
  const record = Object.fromEntries(NAMES.map((name) => [name, {}]))
  trimToolsToCap(record as never, cap)
  return Object.keys(record)
}

describe("selectTools", () => {
  test("#given disabled_tools #then those tools are left out", () => {
    expect(selectTools(tools, { disabled: ["session_info", "task"] }).map((tool) => tool.name)).toEqual(
      NAMES.filter((name) => name !== "session_info" && name !== "task"),
    )
  })

  test("#given experimental.max_tools #then the same tools survive as in V1", () => {
    for (const cap of [1, 3, 6, 9, 11, 12, 20]) {
      expect(selectTools(tools, { disabled: [], maxTools: cap }).map((tool) => tool.name)).toEqual(v1Selection(cap))
    }
  })
})

describe("applyToolState", () => {
  test("#given selected tools #then they are added as direct tools, not Code Mode tools", () => {
    const added: Array<{ name: string; options?: Record<string, unknown> }> = []
    const editor = { add: (tool: (typeof added)[number]) => void added.push(tool) }

    applyToolState(editor as never, [{ name: "session_read" }, { name: "task" }] as never, { disabled: ["task"] })

    expect(added).toEqual([{ name: "session_read", options: { codemode: false } }])
  })
})
