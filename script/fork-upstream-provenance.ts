import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// mihok/oh-my-openagent tracks code-yeongyu/oh-my-openagent through the `upstream` branch, an unmodified mirror of
// code-yeongyu's `dev`. Changes a PR brings in by merging that mirror are upstream's, already judged by upstream's own
// gates, so a gate that judges the PR author's changes compares the PR against its base WITH those upstream commits
// merged in. Only the author's own edits are left in the diff. A file the merge conflicts on takes the PR's resolved
// version: resolving a sync is integration work, and the conflict markers a raw merge leaves would break any gate that
// parses the file (a manifest, a changelog).

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "upstream-provenance",
  GIT_AUTHOR_EMAIL: "upstream-provenance@localhost",
  GIT_COMMITTER_NAME: "upstream-provenance",
  GIT_COMMITTER_EMAIL: "upstream-provenance@localhost",
}

type Run = (
  args: readonly string[],
  options?: { allowExit1?: boolean; env?: Record<string, string> },
) => string | undefined

function runner(cwd: string | undefined): Run {
  return (args, options = {}) => {
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf-8",
        env: { ...process.env, ...GIT_IDENTITY, ...options.env },
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 32 * 1024 * 1024,
      }).trim()
    } catch (error) {
      const failure = error as { status?: number; stdout?: string }
      // `git merge-tree --write-tree` exits 1 when the merge conflicts and still prints the tree it wrote.
      if (options.allowExit1 === true && failure.status === 1 && typeof failure.stdout === "string") {
        return failure.stdout.trim()
      }
      return undefined
    }
  }
}

// `tree` with each path replaced by its version at `head` (or removed when `head` lacks it), via a scratch index.
function withHeadVersions(git: Run, tree: string, head: string, paths: readonly string[]): string | undefined {
  const scratch = mkdtempSync(join(tmpdir(), "upstream-provenance-index-"))
  const env = { GIT_INDEX_FILE: join(scratch, "index") }
  try {
    if (git(["read-tree", tree], { env }) === undefined) return undefined
    for (const path of paths) {
      const entry = git(["ls-tree", head, "--", path])
      const match = entry?.match(/^(\d+) \w+ ([0-9a-f]+)\t/)
      const ok = match
        ? git(["update-index", "--add", "--cacheinfo", `${match[1]},${match[2]},${path}`], { env })
        : git(["update-index", "--force-remove", "--", path], { env })
      if (ok === undefined) return undefined
    }
    return git(["write-tree"], { env })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export type UpstreamAwareBase = {
  /** The commit to diff the PR head against. */
  base: string
  /** The newest upstream commit the PR brings in, when it brings any. */
  upstreamCommit?: string
}

export function upstreamAwareDiffBase(input: {
  mergeBase: string
  head: string
  upstreamRef: string | undefined
  cwd?: string
}): UpstreamAwareBase {
  const unchanged = { base: input.mergeBase }
  if (input.upstreamRef === undefined || input.upstreamRef === "") return unchanged
  const git = runner(input.cwd)
  const upstreamTip = git(["rev-parse", "--verify", "--end-of-options", `${input.upstreamRef}^{commit}`])
  if (upstreamTip === undefined) return unchanged
  const upstreamCommit = git(["merge-base", input.head, upstreamTip])
  if (upstreamCommit === undefined || upstreamCommit === "") return unchanged
  const alreadyInBase = git(["merge-base", "--is-ancestor", upstreamCommit, input.mergeBase]) !== undefined
  if (alreadyInBase) return unchanged
  const merged = git(["merge-tree", "--write-tree", "--name-only", input.mergeBase, upstreamCommit], {
    allowExit1: true,
  })
  if (merged === undefined || merged === "") return unchanged
  // Output: the tree, then (on conflict) one conflicted path per line, a blank line, and merge messages.
  const [mergedTree = "", ...rest] = merged.split("\n")
  const blank = rest.indexOf("")
  const conflicted = [...new Set(blank === -1 ? rest : rest.slice(0, blank))].filter((path) => path !== "")
  const tree = conflicted.length === 0 ? mergedTree : withHeadVersions(git, mergedTree, input.head, conflicted)
  if (tree === undefined || tree === "") return unchanged
  const base = git(["commit-tree", tree, "-p", input.mergeBase, "-p", upstreamCommit, "-m", "upstream-aware base"])
  if (base === undefined || base === "") return unchanged
  return { base, upstreamCommit }
}
