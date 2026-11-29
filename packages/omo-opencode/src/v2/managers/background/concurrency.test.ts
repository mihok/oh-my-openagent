import { describe, expect, test } from "bun:test"
import { ConcurrencyManager } from "../../../features/background-agent/concurrency"
import { ConcurrencyPools, type ConcurrencySettings } from "./concurrency"

const SETTINGS: ConcurrencySettings = {
  defaultConcurrency: 2,
  providerConcurrency: { anthropic: 1, unlimited: 0 },
  modelConcurrency: { "openai/gpt-6.2-sol": 3 },
}

describe("ConcurrencyPools", () => {
  test("#given V1's pool settings #then keys and limits match V1's concurrency manager", () => {
    const v1 = new ConcurrencyManager(SETTINGS as never)
    const v2 = new ConcurrencyPools(() => SETTINGS)
    for (const raw of [
      "openai/gpt-6.2-sol",
      "openai/gpt-6-luna",
      "anthropic/claude-opus-5-5",
      "unlimited/m",
      "explore",
    ]) {
      expect(v2.key(raw)).toBe(v1.getConcurrencyKey(raw))
      expect(v2.limit(raw)).toBe(v1.getConcurrencyLimit(raw))
    }
    expect(new ConcurrencyPools(() => ({})).limit("explore")).toBe(5)
  })

  test("#given a full pool #then waiters are served first in first out as slots are released", async () => {
    const pools = new ConcurrencyPools(() => ({ providerConcurrency: { anthropic: 1 } }))
    const order: string[] = []
    await pools.acquire("anthropic/a", "t1")
    const second = pools.acquire("anthropic/b", "t2").then(() => void order.push("t2"))
    const third = pools.acquire("anthropic/a", "t3").then(() => void order.push("t3"))

    expect(pools.tryAcquire("anthropic/c")).toBe(false)
    pools.release("anthropic/a")
    await second
    pools.release("anthropic/b")
    await third

    expect(order).toEqual(["t2", "t3"])
  })

  test("#given a cancelled waiter #then it is rejected with V1's message and skipped", async () => {
    const pools = new ConcurrencyPools(() => ({ defaultConcurrency: 1 }))
    await pools.acquire("explore", "t1")
    const cancelled = pools.acquire("explore", "t2")
    const next = pools.acquire("explore", "t3")
    pools.cancelWaiter("explore", "t2")

    await expect(cancelled).rejects.toThrow("Concurrency queue cancelled for task: t2")
    pools.release("explore")
    await next
    expect(pools.tryAcquire("explore")).toBe(false)
  })

  test("#given a limit of 0 #then acquiring never waits", async () => {
    const pools = new ConcurrencyPools(() => ({ defaultConcurrency: 0 }))
    for (let index = 0; index < 50; index++) await pools.acquire("explore", `t${index}`)
    expect(pools.tryAcquire("explore")).toBe(true)
  })
})
