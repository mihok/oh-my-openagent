import { describe, expect, test } from "bun:test"
import { agentKey, matchSubagent, resolveSubagentModel, subagentPreflightError, type ServedAgent } from "./subagents"

const AGENTS: ServedAgent[] = [
  { id: "sisyphus", name: "Sisyphus - ultraworker", mode: "primary" },
  { id: "explore", name: "Explore", mode: "subagent", model: { providerID: "openai", id: "gpt-6-luna-fast" } },
  { id: "oracle", name: "Oracle", mode: "subagent" },
  { id: "plan", name: "Plan", mode: "subagent", hidden: true },
  { id: "title", name: "Title", mode: "subagent", hidden: true },
]

describe("subagent resolution", () => {
  test("#given agent names in any form #then their config keys match V1's", () => {
    expect(["Sisyphus - ultraworker", "Sisyphus-Junior", "atlas (plan executor)", "1|oracle"].map(agentKey)).toEqual([
      "sisyphus",
      "sisyphus-junior",
      "atlas",
      "oracle",
    ])
  })

  test("#given V1's preflight cases #then its errors are returned", () => {
    expect(subagentPreflightError(" ", undefined, "quick")).toBe("Agent name cannot be empty.")
    expect(subagentPreflightError("Sisyphus-Junior", undefined, "quick, deep-low")).toStartWith(
      'Cannot use subagent_type="Sisyphus-Junior" directly. Use category parameter instead (e.g., quick, deep-low).',
    )
    expect(subagentPreflightError("plan", "prometheus", "")).toStartWith("You are a plan-family agent")
    expect(subagentPreflightError("prometheus", "sisyphus", "")).toStartWith(
      'Cannot delegate to coordinator agent "prometheus"',
    )
    expect(subagentPreflightError("oracle", "sisyphus", "")).toBeUndefined()
  })

  test("#given OpenCode's agents #then subagent_type matches by id or name and refuses primary and hidden agents", () => {
    expect(matchSubagent("EXPLORE", AGENTS, undefined)).toMatchObject({
      agentToUse: "explore",
      agent: { id: "explore" },
    })
    expect(matchSubagent("Sisyphus", AGENTS, undefined)).toEqual({
      error: 'Cannot delegate to primary agent "Sisyphus - ultraworker" via task. Select that agent directly instead.',
    })
    expect(matchSubagent("title", AGENTS, undefined)).toEqual({
      error: 'Unknown agent: "title". Available agents: explore, oracle, plan',
    })
    expect(matchSubagent("plan", AGENTS, undefined)).toMatchObject({ agentToUse: "plan" })
    expect(matchSubagent("build", AGENTS, undefined)).toEqual({
      error: 'Unknown agent: "build". Available agents: explore, oracle, plan',
    })
  })

  test("#given an agent override or the agent's own model #then the subagent runs on it", () => {
    const catalog = {
      available: new Set(["openai/gpt-6-luna-fast", "anthropic/claude-opus-5-5"]),
      variants: () => undefined,
    }
    expect(
      resolveSubagentModel({
        agentToUse: "oracle",
        agent: AGENTS[2] as ServedAgent,
        agents: { oracle: { model: "anthropic/claude-opus-5-5", variant: "max" } },
        catalog,
      }).categoryModel,
    ).toEqual({ providerID: "anthropic", modelID: "claude-opus-5-5", variant: "max" })
    expect(
      resolveSubagentModel({ agentToUse: "explore", agent: AGENTS[1] as ServedAgent, catalog }).categoryModel,
    ).toMatchObject({
      providerID: "openai",
      modelID: "gpt-6-luna-fast",
    })
  })
})
