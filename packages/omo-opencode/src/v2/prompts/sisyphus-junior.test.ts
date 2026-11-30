import { expect, test } from "bun:test"
import { SISYPHUS_JUNIOR_PROMPT } from "./sisyphus-junior"

test("#given the host's Sisyphus-Junior prompt #then it tells the worker not to delegate and to use the skill tool", () => {
  expect(SISYPHUS_JUNIOR_PROMPT).toContain("You do not delegate")
  expect(SISYPHUS_JUNIOR_PROMPT).toContain("`skill` tool")
  for (const retired of ["task(", "run_in_background", "load_skills", "call_omo_agent"]) {
    expect(SISYPHUS_JUNIOR_PROMPT).not.toContain(retired)
  }
})
