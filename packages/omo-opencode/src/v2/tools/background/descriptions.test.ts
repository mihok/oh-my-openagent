import { expect, test } from "bun:test"
import * as v1Background from "../../../tools/background-task/constants"
import * as v1CallOmo from "../../../tools/call-omo-agent/constants"
import * as v2 from "./descriptions"

// On OpenCode 2 the parent hears of a finished task through <background-result>, not V1's <system-reminder> (D-030).
const forV2 = (text: string) => text.replaceAll("<system-reminder>", "<background-result>")

test("#given V1's background tool texts #then the V2 tools use them, naming OpenCode 2's notification", () => {
  expect(v2.BACKGROUND_OUTPUT_DESCRIPTION).toBe(forV2(v1Background.BACKGROUND_OUTPUT_DESCRIPTION))
  expect(v2.BACKGROUND_CANCEL_DESCRIPTION).toBe(v1Background.BACKGROUND_CANCEL_DESCRIPTION)
  expect(v2.CALL_OMO_AGENT_DESCRIPTION).toBe(v1CallOmo.CALL_OMO_AGENT_DESCRIPTION)
})
