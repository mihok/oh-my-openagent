import { execFileSync } from "node:child_process"

// mihok/oh-my-openagent tracks code-yeongyu/oh-my-openagent through the `upstream` branch, an unmodified mirror of
// code-yeongyu's `dev`. Changes a PR brings in by merging that mirror are upstream's, already judged by upstream's own
// gates, so a gate that judges the PR author's changes compares the PR against its base WITH those upstream commits
// merged in. Only the author's own edits, including any conflict resolution, are left in the diff.

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "upstream-provenance",
  GIT_AUTHOR_EMAIL: "upstream-provenance@localhost",
  GIT_COMMITTER_NAME: "upstream-provenance",
  GIT_COMMITTER_EMAIL: "upstream-provenance@localhost",
}

type Run = (args: readonly string[], options?: { allowExit1?: boolean }) => string | undefined

function runner(cwd: string | undefined): Run {
  return (args, options = {}) => {
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf-8",
        env: { ...process.env, ...GIT_IDENTITY },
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
  const tree = git(["merge-tree", "--write-tree", input.mergeBase, upstreamCommit], { allowExit1: true })?.split(
    "\n",
  )[0]
  if (tree === undefined || tree === "") return unchanged
  const base = git(["commit-tree", tree, "-p", input.mergeBase, "-p", upstreamCommit, "-m", "upstream-aware base"])
  if (base === undefined || base === "") return unchanged
  return { base, upstreamCommit }
}
