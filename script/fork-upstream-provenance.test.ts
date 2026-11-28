import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { upstreamAwareDiffBase } from "./fork-upstream-provenance"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function repo() {
  const root = mkdtempSync(join(tmpdir(), "upstream-provenance-"))
  roots.push(root)
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@localhost",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@localhost",
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf-8", env, stdio: ["ignore", "pipe", "pipe"] }).trim()
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  const commit = (message: string, files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) write(path, content)
    git("add", "-A")
    git("commit", "-q", "-m", message)
    return git("rev-parse", "HEAD")
  }
  const changed = (from: string, to: string) =>
    git("diff", "--no-renames", "--name-only", from, to).split("\n").filter(Boolean).sort()
  git("init", "-q", "-b", "upstream")
  commit("root", { "README.md": "root\n", "changes/unreleased/100.md": "old\n" })
  return { root, git, commit, changed }
}

// upstream: the mirror of code-yeongyu's dev. dev: this repository's dev, which diverges with its own work.
function forkWithUpstreamProgress() {
  const r = repo()
  r.git("checkout", "-q", "-b", "dev")
  r.commit("our work", { "packages/v2/index.ts": "v2\n", "changes/unreleased/1.md": "ours\n" })
  r.git("checkout", "-q", "upstream")
  r.git("rm", "-q", "changes/unreleased/100.md")
  r.commit("upstream release and new work", { "src/feature.ts": "feature\n", "changes/unreleased/200.md": "theirs\n" })
  r.git("checkout", "-q", "dev")
  return r
}

describe("upstreamAwareDiffBase", () => {
  test("#given a sync PR that only merges upstream #then upstream's changes leave the diff", () => {
    const r = forkWithUpstreamProgress()
    const mergeBase = r.git("rev-parse", "dev")
    r.git("checkout", "-q", "-b", "sync")
    r.git("merge", "-q", "--no-edit", "upstream")
    const head = r.git("rev-parse", "HEAD")

    const { base, upstreamCommit } = upstreamAwareDiffBase({ mergeBase, head, upstreamRef: "upstream", cwd: r.root })

    expect(upstreamCommit).toBe(r.git("rev-parse", "upstream"))
    expect(r.changed(mergeBase, head)).toEqual([
      "changes/unreleased/100.md",
      "changes/unreleased/200.md",
      "src/feature.ts",
    ])
    expect(r.changed(base, head)).toEqual([])
  })

  test("#given a sync PR with a conflict resolution #then the resolution is not judged and the base has no conflict markers", () => {
    const r = repo()
    r.git("checkout", "-q", "-b", "dev")
    r.commit("our edit", { "README.md": "ours\n" })
    r.git("checkout", "-q", "upstream")
    r.commit("upstream edit", { "README.md": "theirs\n", "src/feature.ts": "feature\n" })
    r.git("checkout", "-q", "dev")
    const mergeBase = r.git("rev-parse", "dev")
    r.git("checkout", "-q", "-b", "sync")
    try {
      r.git("merge", "-q", "--no-edit", "upstream")
    } catch {
      r.commit("resolve", { "README.md": "ours and theirs\n" })
    }
    const head = r.git("rev-parse", "HEAD")

    const { base } = upstreamAwareDiffBase({ mergeBase, head, upstreamRef: "upstream", cwd: r.root })

    expect(r.changed(base, head)).toEqual([])
    expect(r.git("show", `${base}:README.md`)).toBe("ours and theirs")
    expect(r.git("show", `${base}:src/feature.ts`)).toBe("feature")
  })

  test("#given a conflict where the sync deletes the file #then the base drops it too", () => {
    const r = repo()
    r.git("checkout", "-q", "-b", "dev")
    r.commit("our edit", { "README.md": "ours\n" })
    r.git("checkout", "-q", "upstream")
    r.commit("upstream edit", { "README.md": "theirs\n" })
    r.git("checkout", "-q", "dev")
    const mergeBase = r.git("rev-parse", "dev")
    r.git("checkout", "-q", "-b", "sync")
    try {
      r.git("merge", "-q", "--no-edit", "upstream")
    } catch {
      r.git("rm", "-q", "README.md")
      r.git("commit", "-q", "-m", "resolve by deleting")
    }
    const head = r.git("rev-parse", "HEAD")

    const { base } = upstreamAwareDiffBase({ mergeBase, head, upstreamRef: "upstream", cwd: r.root })

    expect(r.changed(base, head)).toEqual([])
  })

  test("#given a PR that carries upstream and its own edits #then its own edits stay in the diff", () => {
    const r = forkWithUpstreamProgress()
    const mergeBase = r.git("rev-parse", "dev")
    r.git("checkout", "-q", "-b", "mixed")
    r.git("merge", "-q", "--no-edit", "upstream")
    r.commit("own edit", { "packages/v2/inventory.ts": "rows\n" })
    const head = r.git("rev-parse", "HEAD")

    const { base } = upstreamAwareDiffBase({ mergeBase, head, upstreamRef: "upstream", cwd: r.root })

    expect(r.changed(base, head)).toEqual(["packages/v2/inventory.ts"])
  })

  test("#given a PR with no new upstream commits #then the merge base is unchanged", () => {
    const r = forkWithUpstreamProgress()
    const mergeBase = r.git("rev-parse", "dev")
    r.git("checkout", "-q", "-b", "slice")
    const head = r.commit("slice", { "packages/v2/slice.ts": "slice\n" })

    expect(upstreamAwareDiffBase({ mergeBase, head, upstreamRef: "upstream", cwd: r.root })).toEqual({
      base: mergeBase,
    })
  })

  test("#given upstream commits the mirror does not contain #then they count as the PR's own", () => {
    const r = forkWithUpstreamProgress()
    const mergeBase = r.git("rev-parse", "dev")
    r.git("checkout", "-q", "-b", "ahead", "upstream")
    r.commit("upstream work not yet mirrored", { "src/unmirrored.ts": "x\n" })
    r.git("checkout", "-q", "-b", "sync", "dev")
    r.git("merge", "-q", "--no-edit", "ahead")
    const head = r.git("rev-parse", "HEAD")

    const { base } = upstreamAwareDiffBase({ mergeBase, head, upstreamRef: "upstream", cwd: r.root })

    expect(r.changed(base, head)).toEqual(["src/unmirrored.ts"])
  })

  test.each([undefined, "", "refs/heads/missing"])(
    "#given upstream ref %p #then the merge base is unchanged",
    (ref) => {
      const r = forkWithUpstreamProgress()
      const mergeBase = r.git("rev-parse", "dev")
      r.git("checkout", "-q", "-b", "sync")
      r.git("merge", "-q", "--no-edit", "upstream")
      const head = r.git("rev-parse", "HEAD")

      expect(upstreamAwareDiffBase({ mergeBase, head, upstreamRef: ref, cwd: r.root })).toEqual({ base: mergeBase })
    },
  )
})
