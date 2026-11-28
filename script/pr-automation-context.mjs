// Resolve authority from GitHub, never from a downloaded PR artifact.
export async function resolveAutomationPR({ github, context, core }) {
  const { owner, repo } = context.repo
  if (context.eventName === "workflow_dispatch") {
    const number = Number(context.payload.inputs.pr_number)
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Invalid PR number")
    const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: number })
    if (pr.state !== "open" || pr.base.repo.full_name !== `${owner}/${repo}`) {
      throw new Error("Manual recheck requires an open PR in this repository")
    }
    return pr
  }
  if (!["pull_request", "pull_request_review"].includes(context.eventName)) {
    throw new Error(`Not a pull request event: ${context.eventName}`)
  }
  const event = context.payload.pull_request
  const number = Number(event?.number)
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Event does not identify a pull request")
  // Re-read the PR: the event payload is a snapshot, and a newer push may already have replaced its head.
  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: number })
  if (pr.state !== "open" || pr.base.repo.full_name !== `${owner}/${repo}` || pr.head.sha !== event.head?.sha) {
    core.info("The PR closed or advanced; ignoring the stale event.")
    return undefined
  }
  return pr
}
