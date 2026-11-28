import { describe, expect, it } from "bun:test"
import { evaluateVersions } from "./opencode-v2-version-check"

const pins = (version: string | undefined) => ({
  "package.json": version,
  "packages/omo-opencode/package.json": version,
})

describe("evaluateVersions", () => {
  it("passes when pins, installed host, and latest release agree", () => {
    // given
    const report = { pins: pins("2.4.2"), installed: "2.4.2", latest: "2.4.2" }

    // when
    const findings = evaluateVersions(report)

    // then
    expect(findings).toEqual([])
  })

  it("flags a newer OpenCode release as an error", () => {
    // given
    const report = { pins: pins("2.4.2"), installed: "2.4.2", latest: "2.5.0" }

    // when
    const findings = evaluateVersions(report)

    // then
    expect(findings).toEqual([
      {
        level: "error",
        message: "OpenCode 2.5.0 is out; bump @opencode/plugin from 2.4.2 before other V2 work (D-023)",
      },
    ])
  })

  it("flags an installed host that differs from the pin", () => {
    // given
    const report = { pins: pins("2.4.2"), installed: "2.0.25", latest: "2.4.2" }

    // when
    const findings = evaluateVersions(report)

    // then
    expect(findings.map((finding) => finding.level)).toEqual(["error"])
    expect(findings[0]?.message).toContain("installed OpenCode is 2.0.25")
  })

  it("flags disagreeing and non-exact pins", () => {
    // given
    const report = {
      pins: { "package.json": "^2.4.2", "packages/omo-opencode/package.json": "2.4.2" },
      installed: "2.4.2",
      latest: "2.4.2",
    }

    // when
    const messages = evaluateVersions(report).map((finding) => finding.message)

    // then
    expect(messages).toContain('package.json pins @opencode/plugin to "^2.4.2"; use an exact version')
    expect(messages).toContain("@opencode/plugin pins disagree: ^2.4.2, 2.4.2")
  })

  it("only warns when versions cannot be read", () => {
    // given
    const report = { pins: pins("2.4.2"), installed: undefined, latest: undefined }

    // when
    const findings = evaluateVersions(report)

    // then
    expect(findings.every((finding) => finding.level === "warning")).toBe(true)
    expect(findings).toHaveLength(2)
  })
})
