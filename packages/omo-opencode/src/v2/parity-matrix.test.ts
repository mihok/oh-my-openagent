import { describe, expect, it, test } from "bun:test"
import v1Plugin from "../index"
import v2Plugin, { BOOTSTRAP_STAGE, PLUGIN_ID, statusHandler } from "./index"
import { INVENTORY } from "./parity/inventory"

describe("OpenCode V2 parity matrix", () => {
  it("keeps the V1 server entry available", () => {
    // given
    const server = v1Plugin.server

    // when
    const serverType = typeof server

    // then
    expect(serverType).toBe("function")
  })

  it("exposes the V2 id and setup entry", () => {
    // given
    const definition = v2Plugin

    // when
    const id = definition.id
    const setupType = typeof definition.setup

    // then
    expect(id).toBe(PLUGIN_ID)
    expect(setupType).toBe("function")
  })

  it("returns the bootstrap status response", async () => {
    // given
    const expected = { ok: true, stage: BOOTSTRAP_STAGE, plugin: PLUGIN_ID }

    // when
    const result = await statusHandler()

    // then
    expect(result).toEqual(expected)
  })

  // One row per V1 surface. A slice replaces its rows' todo with a behavior test when it flips them to passing.
  for (const [category, rows] of Object.entries(INVENTORY)) {
    for (const [surface, row] of Object.entries(rows)) {
      if (row.status === "pending") test.todo(`${row.slice} / ${category}: ${surface}`)
    }
  }
})
