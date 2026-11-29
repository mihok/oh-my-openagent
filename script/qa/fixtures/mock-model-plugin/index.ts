// QA-only OpenCode 2 plugin, loaded next to oh-my-openagent in a real-host sandbox. It adds the `omo-qa-mock` provider
// served by `opencode-v2-mock-model.ts` (its URL comes from OMO_QA_MOCK_MODEL_URL) and an `omo-qa.session` RPC that runs
// one `ctx.session` operation, so a check can create sessions and prompt them the way a plugin does.
import * as Plugin from "@opencode/plugin/promise/plugin"
import type { Rpc } from "@opencode/plugin"
import { z } from "zod"
import { toV2Provider } from "../../../../packages/omo-opencode/src/v2/compat/provider"

const qaRpc = {
  id: "omo-qa",
  methods: {
    session: {
      input: z.object({ op: z.string(), input: z.unknown() }),
      output: z.object({ json: z.string() }),
    },
  },
  events: {},
} satisfies Rpc.PortableDefinition

export default Plugin.define({
  id: "omo-qa-mock",
  async setup(ctx) {
    const url = process.env.OMO_QA_MOCK_MODEL_URL
    const cleanups: Array<() => Promise<void>> = []
    if (url) {
      const mock = toV2Provider(
        "omo-qa-mock",
        {
          name: "OMO QA Mock",
          npm: "@ai-sdk/openai-compatible",
          env: ["OMO_QA_MOCK_MODEL_KEY"],
          options: { baseURL: url },
          models: {
            "mock-1": { name: "Mock 1", tool_call: true, limit: { context: 128000, output: 8000 } },
            "mock-2": { name: "Mock 2", tool_call: true, limit: { context: 128000, output: 8000 } },
            "mock-flaky": { name: "Mock Flaky", tool_call: true, limit: { context: 128000, output: 8000 } },
          },
        },
        { OMO_QA_MOCK_MODEL_KEY: "mock-key" },
      )
      const transform = await ctx.provider.transform((editor) => {
        if (editor.get(mock.info.id) === undefined) editor.add({ info: mock.info, models: mock.models })
      })
      cleanups.push(transform.dispose)
    }
    const sessions = ctx.session as unknown as Record<string, (input: unknown) => Promise<unknown>>
    const rpc = await ctx.rpc.register(qaRpc, {
      session: async ({ op, input }) => {
        const operation = sessions[op]
        if (typeof operation !== "function") throw new Error(`unknown session operation: ${op}`)
        const result = await operation.call(ctx.session, input)
        return { json: JSON.stringify(result ?? null) }
      },
    })
    cleanups.push(() => rpc.dispose())
    return async () => {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  },
})
