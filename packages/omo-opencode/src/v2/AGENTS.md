# v2/ - OpenCode V2 host

## Purpose

Native OpenCode V2 host for oh-my-openagent. This directory is additive. The V1 host in `../` stays unchanged and continues to serve OpenCode 1.

## Boundary

- Runtime code here does not import `@opencode-ai/*`, V1 hook handlers, the V1 plugin entry, or the OpenCode 1 client. It runs V1's config computation only through `compat/v1-config.ts` and translates the result in `compat/` (D-004). Parity tests may import V1 modules to read the V1 surface.
- Use `@opencode/plugin` and the `Context` domains.
- Reuse harness-neutral workspace packages from `packages/*-core` when a domain needs their logic.
- Do not add a production stub. A subsystem is either registered with real behavior or absent.

## Structure

```text
index.ts        Plugin.define entry, bootstrap RPC, cleanup composition
managers/       V2-native background, skill MCP, monitor, tmux managers
tools/          tool registration and execution
hooks/          tool, prompt, context, compaction, event, fallback
agents/         agent definitions and dynamic prompts
config/         .omo/omo.jsonc loading and domain transforms
commands/       command registration
mcp/            built-in and configured MCP servers
skills/         shared, user, project, and runtime skills
orchestration/  background agents, todos, goal, boulder, team, monitor
tui/            OpenCode 2 TUI entry
compat/         V1 config adapter (v1-config.ts) and V1-to-V2 translations (agent.ts, ...)
rpc/            diagnostic RPCs
parity/         V1 surface inventory and its drift test
```

## Parity

`parity/inventory.ts` lists every V1 surface with its owning slice. When a merge from `code-yeongyu/oh-my-openagent` adds a V1 surface, `parity/inventory.test.ts` fails until the surface gets a row. Flip a row to `passing` only with a behavior test and real-host evidence.

## Verification

Every change under this directory needs the `opencode-qa` skill and real-host evidence under `.omo/evidence/`. Unit tests are necessary but not sufficient.

## Decisions

See `docs/DECISIONS_V2.md` at the repository root. Update that file when a decision changes.
