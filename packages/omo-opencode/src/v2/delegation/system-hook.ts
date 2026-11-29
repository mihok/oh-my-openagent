import type { Context } from "@opencode/plugin/promise/plugin"

/**
 * The system text `task` gives each delegated session: the category's prompt append and the loaded skills. It is
 * appended to the system prompt of every request in that session, as V1's prompt `system` field was (D-031).
 */
export class DelegatedSystemText {
  private readonly texts = new Map<string, string>()

  set(sessionID: string, text: string | undefined): void {
    if (text) this.texts.set(sessionID, text)
    else this.texts.delete(sessionID)
  }

  get(sessionID: string): string | undefined {
    return this.texts.get(sessionID)
  }

  delete(sessionID: string): void {
    this.texts.delete(sessionID)
  }

  async register(ctx: Pick<Context, "session">): Promise<{ dispose: () => Promise<void> }> {
    return ctx.session.hook("context", (input) => {
      const text = this.texts.get(input.sessionID)
      if (text) input.system.push({ type: "text", text } as never)
    })
  }
}
