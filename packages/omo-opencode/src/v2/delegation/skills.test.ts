import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { listAvailableSkills, resolveSkillContent } from "./skills"

let root: string
let previousHome: string | undefined
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-v2-skills-"))
  previousHome = process.env.HOME
  process.env.HOME = root
})
afterEach(() => {
  process.env.HOME = previousHome
  rmSync(root, { recursive: true, force: true })
})

describe("resolveSkillContent", () => {
  test("#given the built-in git skill #then its template comes back with the git-master settings injected", async () => {
    const result = await resolveSkillContent(["git"], {
      directory: root,
      gitMasterConfig: { commit_footer: false } as never,
    })
    expect(result.error).toBeNull()
    expect(result.contents[0]).toContain("GIT_MASTER=1")
  })

  test("#given a skill only OpenCode serves #then its body is used, and an unknown name fails with V1's message", async () => {
    const nativeSkills = async () => [
      { name: "house-style", description: "House style", content: "---\nname: house-style\n---\nUse tabs." },
    ]
    expect(await resolveSkillContent(["house-style"], { directory: root, nativeSkills })).toEqual({
      contents: ["Use tabs."],
      error: null,
    })
    const missing = await resolveSkillContent(["nope"], { directory: root, nativeSkills })
    expect(missing.error).toStartWith("Skills not found: nope. Available: ")
    expect(missing.error).toContain("house-style")
    expect((await listAvailableSkills({ directory: root, nativeSkills })).map((skill) => skill.name)).toContain(
      "house-style",
    )
  })

  test("#given no skills #then nothing is resolved", async () => {
    expect(await resolveSkillContent([], {})).toEqual({ contents: [], error: null })
  })
})
