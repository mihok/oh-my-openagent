/** The `background_task` keys that size the concurrency pools. */
export type ConcurrencySettings = {
  defaultConcurrency?: number
  providerConcurrency?: Record<string, number>
  modelConcurrency?: Record<string, number>
}

const DEFAULT_CONCURRENCY = 5

type Waiter = { taskId: string; resolve: () => void; reject: (error: Error) => void; settled: boolean }

/**
 * V1's concurrency pools. A raw key is `provider/model`, or the agent name when no model is set. A key with its own
 * `modelConcurrency` entry gets its own pool; otherwise a provider with a `providerConcurrency` entry shares one pool
 * across its models; otherwise each raw key gets a pool of `defaultConcurrency` (5). A limit of 0 is unlimited. Waiters
 * are served first in, first out, and a released slot passes straight to the next waiter.
 */
export class ConcurrencyPools {
  private readonly counts = new Map<string, number>()
  private readonly waiters = new Map<string, Waiter[]>()

  constructor(private readonly settings: () => ConcurrencySettings) {}

  key(raw: string): string {
    const { modelConcurrency, providerConcurrency } = this.settings()
    if (modelConcurrency?.[raw] !== undefined) return raw
    const provider = raw.split("/")[0] ?? raw
    if (providerConcurrency?.[provider] !== undefined) return provider
    return raw
  }

  limit(raw: string): number {
    const { modelConcurrency, providerConcurrency, defaultConcurrency } = this.settings()
    const provider = raw.split("/")[0] ?? raw
    const limit =
      modelConcurrency?.[raw] ?? providerConcurrency?.[provider] ?? defaultConcurrency ?? DEFAULT_CONCURRENCY
    return limit === 0 ? Number.POSITIVE_INFINITY : limit
  }

  tryAcquire(raw: string): boolean {
    const limit = this.limit(raw)
    if (limit === Number.POSITIVE_INFINITY) return true
    const key = this.key(raw)
    const count = this.counts.get(key) ?? 0
    if (count >= limit) return false
    this.counts.set(key, count + 1)
    return true
  }

  acquire(raw: string, taskId: string): Promise<void> {
    if (this.tryAcquire(raw)) return Promise.resolve()
    const key = this.key(raw)
    return new Promise<void>((resolve, reject) => {
      const queue = this.waiters.get(key) ?? []
      queue.push({ taskId, resolve, reject, settled: false })
      this.waiters.set(key, queue)
    })
  }

  release(raw: string): void {
    if (this.limit(raw) === Number.POSITIVE_INFINITY) return
    const key = this.key(raw)
    const queue = this.waiters.get(key) ?? []
    while (queue.length > 0) {
      const next = queue.shift()
      if (next === undefined || next.settled) continue
      next.settled = true
      next.resolve()
      return
    }
    this.counts.set(key, Math.max(0, (this.counts.get(key) ?? 0) - 1))
  }

  cancelWaiter(raw: string, taskId: string): void {
    const queue = this.waiters.get(this.key(raw)) ?? []
    for (const waiter of queue) {
      if (waiter.taskId !== taskId || waiter.settled) continue
      waiter.settled = true
      waiter.reject(new Error(`Concurrency queue cancelled for task: ${taskId}`))
    }
  }

  clear(): void {
    for (const [key, queue] of this.waiters) {
      for (const waiter of queue) {
        if (waiter.settled) continue
        waiter.settled = true
        waiter.reject(new Error(`Concurrency queue cancelled for model: ${key}`))
      }
    }
    this.waiters.clear()
    this.counts.clear()
  }
}
