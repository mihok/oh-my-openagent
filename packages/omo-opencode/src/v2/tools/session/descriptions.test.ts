import { expect, test } from "bun:test"
import * as v1 from "../../../tools/session-manager/constants"
import * as v2 from "./descriptions"

test("#given V1's session tool descriptions #then the V2 tools describe themselves word for word the same", () => {
  expect(v2.SESSION_LIST_DESCRIPTION).toBe(v1.SESSION_LIST_DESCRIPTION)
  expect(v2.SESSION_READ_DESCRIPTION).toBe(v1.SESSION_READ_DESCRIPTION)
  expect(v2.SESSION_SEARCH_DESCRIPTION).toBe(v1.SESSION_SEARCH_DESCRIPTION)
  expect(v2.SESSION_INFO_DESCRIPTION).toBe(v1.SESSION_INFO_DESCRIPTION)
})
