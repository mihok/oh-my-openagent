import { expect, test } from "bun:test"
import { resolveAutomationPR } from "./pr-automation-context.mjs"

function fixture(eventName = "pull_request") {
  const pr = {
    number: 42,
    state: "open",
    title: "$(exit 1)",
    body: "branch metadata",
    head: { sha: "abc", repo: { id: 1 } },
    base: { repo: { id: 1, full_name: "owner/project" } },
  }
  const requests = []
  const github = {
    rest: {
      pulls: {
        get: async (args) => {
          requests.push(args)
          return { data: pr }
        },
      },
    },
  }
  const context = {
    repo: { owner: "owner", repo: "project" },
    eventName,
    payload: { pull_request: { number: 42, head: { sha: "abc" } } },
  }
  const core = { info() {} }
  return { pr, requests, github, context, core }
}

test.each(["pull_request", "pull_request_review"])("a %s event re-reads its PR from the API", async (eventName) => {
  const f = fixture(eventName)
  expect(await resolveAutomationPR(f)).toBe(f.pr)
  expect(f.requests).toEqual([{ owner: "owner", repo: "project", pull_number: 42 }])
})

test("an event whose PR head has advanced is ignored as stale", async () => {
  const f = fixture()
  f.pr.head.sha = "new-head"
  expect(await resolveAutomationPR(f)).toBeUndefined()
})

test("closed and foreign-base PRs cannot receive writes", async () => {
  const f = fixture()
  f.pr.state = "closed"
  expect(await resolveAutomationPR(f)).toBeUndefined()
  f.pr.state = "open"
  f.pr.base.repo.full_name = "other/project"
  expect(await resolveAutomationPR(f)).toBeUndefined()
})

test("non-PR events and events without a PR number fail closed", async () => {
  const f = fixture("push")
  await expect(resolveAutomationPR(f)).rejects.toThrow("Not a pull request event")
  f.context.eventName = "pull_request"
  f.context.payload = {}
  await expect(resolveAutomationPR(f)).rejects.toThrow("does not identify a pull request")
})

test("a manual recheck requires an open PR in this repository", async () => {
  const f = fixture("workflow_dispatch")
  f.context.payload = { inputs: { pr_number: "42" } }
  expect(await resolveAutomationPR(f)).toBe(f.pr)
  f.context.payload = { inputs: { pr_number: "abc" } }
  await expect(resolveAutomationPR(f)).rejects.toThrow("Invalid PR number")
  f.context.payload = { inputs: { pr_number: "42" } }
  f.pr.state = "closed"
  await expect(resolveAutomationPR(f)).rejects.toThrow("Manual recheck")
})
