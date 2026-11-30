import { expect, test } from "bun:test"
import { DELEGATION_GUIDE, WORKER_GUIDE } from "./delegation-guide"

test("#given the V2 delegation guide #then it names OpenCode 2's tools and not V1's", () => {
  expect(DELEGATION_GUIDE).toContain("`subagent`")
  expect(DELEGATION_GUIDE).toContain("`subagent_sync`")
  expect(DELEGATION_GUIDE).toContain("`skill` tool")
  for (const retired of ["task(", "run_in_background", "load_skills", "background_output", "call_omo_agent"]) {
    expect(DELEGATION_GUIDE).not.toContain(retired)
  }
  expect(WORKER_GUIDE).toContain("Do not delegate further")
  expect(WORKER_GUIDE).toContain("`skill` tool")
})
