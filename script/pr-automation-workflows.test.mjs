import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { evaluate } from "../test-support/github-expression"

const workflow = (name) =>
  Bun.YAML.parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8"))

const automation = () => workflow("pr-automation").jobs.automation

function assertTrustedCheckouts(w) {
  for (const [name, job] of Object.entries(w.jobs)) {
    for (const step of job.steps ?? []) {
      if (!step.uses?.startsWith("actions/checkout@")) continue
      expect(step.with.repository).toBe("${{ github.repository }}")
      expect(step.with.ref).toBe(
        name === "gate" ? "${{ github.event.merge_group.base_sha }}" : "${{ github.workflow_sha }}",
      )
      expect(step.with["persist-credentials"]).toBe(false)
    }
  }
}

test("PR events start PR Automation directly; no PR bot runs on pull_request_target", () => {
  for (const name of ["cla", "review-claims", "package-labels", "pr-automation"]) {
    const w = workflow(name)
    expect(w.on.pull_request_target).toBeUndefined()
    const steps = Object.values(w.jobs).flatMap((job) => job.steps ?? [])
    expect(steps.some((step) => step.uses?.startsWith("actions/download-artifact"))).toBe(false)
    assertTrustedCheckouts(w)
  }
  const on = workflow("pr-automation").on
  expect(on.workflow_run).toBeUndefined()
  expect(on.pull_request.types).toContain("labeled")
  expect(on.pull_request_review.types).toEqual(["submitted"])
  for (const name of ["cla", "review-claims", "package-labels"]) expect(workflow(name).on.workflow_run).toBeUndefined()
})

test.each([
  ["a same-repository PR", "pull_request", "owner/project", true],
  ["a same-repository review", "pull_request_review", "owner/project", true],
  ["a fork PR, whose token is read-only", "pull_request", "fork/project", false],
  ["a manual recheck", "workflow_dispatch", undefined, true],
])("#given %s #then the automation job runs: %p", (_name, eventName, headRepo, runs) => {
  const github = {
    event_name: eventName,
    repository: "owner/project",
    event: headRepo === undefined ? {} : { pull_request: { head: { repo: { full_name: headRepo } } } },
  }
  expect(evaluateStep(automation().if, { github, steps: {} })).toBe(runs)
})

test("PR Automation posts no CLA check", () => {
  const steps = automation().steps
  expect(steps.some((step) => step.id === "cla_state")).toBe(false)
  expect(steps.some((step) => String(step.with?.script ?? "").includes("name: 'cla'"))).toBe(false)
  expect(workflow("pr-automation").jobs["notice-skipped-signal"]).toBeUndefined()
})

test("renamed checkouts cannot execute fork heads or fork repositories", () => {
  for (const mutation of [
    { ref: "${{ github.event.pull_request.head.sha }}" },
    { repository: "${{ github.event.pull_request.head.repo.full_name }}" },
  ]) {
    const w = workflow("pr-automation")
    const step = w.jobs.automation.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
    step.name = "Check out helper"
    Object.assign(step.with, mutation)
    expect(() => assertTrustedCheckouts(w)).toThrow()
  }
})

test("PR review claims are reconciled only by the privileged consumer; the merge-group gate is unchanged", () => {
  const w = workflow("review-claims")
  expect(w.on.pull_request).toBeUndefined()
  expect(w.on.pull_request_review).toBeUndefined()
  expect(w.jobs.reconcile).toBeUndefined()
  expect(w.jobs.gate.if).toBe("github.event_name == 'merge_group'")
  expect(w.jobs.gate.permissions).toEqual({ contents: "read", "pull-requests": "read" })
  expect(w.jobs.gate.name).toBe("Review claim gate")
  expect(automation().steps.find((step) => step.id === "review_claims").with.script).toContain("reconcileReviewClaims")
})

test("CLA signing and administrator rechecks remain reachable", () => {
  const w = workflow("cla")
  expect(Object.keys(w.on)).toEqual(["issue_comment"])
  expect(w.on.issue_comment.types).toEqual(["created"])
  expect(workflow("pr-automation").on.workflow_dispatch.inputs.pr_number.required).toBe(true)
  const action = w.jobs.cla.steps.find((step) => step.uses?.startsWith("contributor-assistant/"))
  expect(action.with.branch).toBe("cla-signatures")
  expect(action.if).not.toContain("needs_cla_action")
  expect(action.if.trim().startsWith("github.event_name == 'issue_comment'")).toBe(true)
  expect(action.env.GITHUB_EVENT_PATH).toBeUndefined()
  expect(action.env.GITHUB_EVENT_NAME).toBeUndefined()
  expect(w.jobs.cla.steps.some((step) => step.name === "Report CLA result on the current PR head")).toBe(true)
})

// Each part reports on its own head: an earlier part's failure must not skip a later part's check, and the job still
// fails. GitHub implies success() for a step without a status function, so every part must say always().
const PARTS = ["review_claims", "ensure_labels", "package_labels"]

test.each([
  ["review_claims", "failure"],
  ["ensure_labels", "failure"],
])("#given %s ended %s #then every later part still runs", (failed, outcome) => {
  const steps = automation().steps
  const outcomes = Object.fromEntries(PARTS.map((id) => [id, { outcome: id === failed ? outcome : "success" }]))
  const context = { github: {}, steps: { pr: { outcome: "success", outputs: { pr_number: "7" } }, ...outcomes } }
  const reporters = PARTS.slice(1)
  for (const key of reporters) {
    const step = steps.find((step) => step.id === key || step.name === key)
    expect(String(step.if).startsWith("always()")).toBe(true)
    expect(evaluateStep(step.if, context)).toBe(true)
  }
  for (const id of PARTS) expect(steps.find((step) => step.id === id)["continue-on-error"]).toBe(true)
})

test.each([
  [["success", "success", "success"], 0],
  [["failure", "success", "success"], 1],
  [["success", "failure", "skipped"], 1],
  [["success", "success", "failure"], 1],
])("#given part outcomes %j #then the job exits %d", (outcomes, code) => {
  const step = automation().steps.find((step) => step.name === "Fail when any part failed")
  expect(step.if).toBe("always()")
  const parts = ["resolve=success", ...PARTS.map((id, index) => `${id}=${outcomes[index]}`)].join(" ")
  const run = spawnSync("bash", ["-c", step.run], { env: { ...process.env, PARTS: parts }, encoding: "utf8" })
  expect(run.status).toBe(code)
})

function evaluateStep(condition, { github, steps }) {
  return evaluate(String(condition), { github, needs: {}, matrix: {}, steps })
}
