// A local OpenAI-compatible chat-completions server for real-host QA, so a session can run a full model turn without a
// network call or an API key. Replies are scripted from the conversation:
// - a user message containing `[[tool:NAME {json}]]` gets a call to tool NAME with that input;
// - a turn whose last message is a tool result gets `MOCK-DONE: <first 200 chars of the result>`;
// - anything else gets `MOCK-REPLY: <first 80 chars of the last user text>`.
// A request for the model `mock-flaky` always fails with HTTP 429, as a rate-limited provider does.
// A last user message containing `[[delay:MS]]` (outside a tool directive) holds the reply for MS milliseconds, so a
// turn stays running.
// Every request body is kept, so a check can assert what the model was sent.

type ChatMessage = { role: string; content?: unknown; tool_calls?: unknown }
type ChatTool = { type?: string; function?: { name?: string; description?: string; parameters?: unknown } }
type ChatRequest = { model?: string; stream?: boolean; messages?: ChatMessage[]; tools?: ChatTool[] }

export type MockModel = {
  url: string
  requests: ChatRequest[]
  stop: () => Promise<void>
}

const TOOL_DIRECTIVE = /\[\[tool:([\w.-]+)\s+(\{[\s\S]*?\})\]\]/
const DELAY_DIRECTIVE = /\[\[delay:(\d+)\]\]/

function text(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("")
}

type Reply = { content: string } | { tool: { name: string; arguments: string } }

function scriptedReply(messages: readonly ChatMessage[]): Reply {
  const last = messages.at(-1)
  if (last?.role === "tool") return { content: `MOCK-DONE: ${text(last.content).slice(0, 200)}` }
  const user = [...messages].reverse().find((message) => message.role === "user")
  const prompt = text(user?.content)
  const directive = TOOL_DIRECTIVE.exec(prompt)
  if (directive && last?.role === "user") return { tool: { name: directive[1] ?? "", arguments: directive[2] ?? "{}" } }
  return { content: `MOCK-REPLY: ${prompt.trim().slice(0, 80)}` }
}

const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }

function chunk(model: string, delta: Record<string, unknown>, finish: string | null): string {
  const body = {
    id: "mock",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  }
  return `data: ${JSON.stringify(finish === null ? body : { ...body, usage })}\n\n`
}

function streamed(model: string, reply: Reply): Response {
  const events =
    "content" in reply
      ? [chunk(model, { role: "assistant", content: reply.content }, null), chunk(model, {}, "stop")]
      : [
          chunk(
            model,
            {
              role: "assistant",
              tool_calls: [{ index: 0, id: "call_mock_1", type: "function", function: reply.tool }],
            },
            null,
          ),
          chunk(model, {}, "tool_calls"),
        ]
  return new Response(`${events.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
}

function whole(model: string, reply: Reply): Response {
  const message =
    "content" in reply
      ? { role: "assistant", content: reply.content }
      : {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_mock_1", type: "function", function: reply.tool }],
        }
  const finish = "content" in reply ? "stop" : "tool_calls"
  return Response.json({
    id: "mock",
    object: "chat.completion",
    created: 0,
    model,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage,
  })
}

export function startMockModel(): MockModel {
  const requests: ChatRequest[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (request.method === "GET" && path.endsWith("/models")) {
        return Response.json({ object: "list", data: [{ id: "mock-1", object: "model" }] })
      }
      if (request.method !== "POST" || !path.endsWith("/chat/completions")) {
        return new Response(`mock model: unsupported ${request.method} ${path}`, { status: 404 })
      }
      const body = (await request.json()) as ChatRequest
      requests.push(body)
      if (body.model === "mock-flaky") {
        return Response.json(
          {
            error: {
              message: "Rate limit exceeded for mock-flaky",
              type: "rate_limit_error",
              code: "rate_limit_exceeded",
            },
          },
          { status: 429 },
        )
      }
      const last = body.messages?.at(-1)
      const delay = last?.role === "user" ? DELAY_DIRECTIVE.exec(text(last.content).replace(TOOL_DIRECTIVE, "")) : null
      if (delay) await Bun.sleep(Number(delay[1]))
      const reply = scriptedReply(body.messages ?? [])
      const model = body.model ?? "mock-1"
      return body.stream === false ? whole(model, reply) : streamed(model, reply)
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    stop: async () => {
      await server.stop(true)
    },
  }
}
