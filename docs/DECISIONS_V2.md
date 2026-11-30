# OpenCode V2 decisions

Status: active

Branch: `plan-b-v2-full`

Date opened: 2026-10-21

## Purpose

This file records the decisions for the additive OpenCode V2 host. It is the source of truth for scope, architecture, known gaps, and verification. If a later change contradicts a decision here, update this file in the same PR and explain why.

## Context

OpenCode 1 and OpenCode 2 use different plugin APIs. The `code-yeongyu/oh-my-openagent` `dev` branch loads on OpenCode 2 through a `setup` entry that only logs a notice. The V1 runtime remains behind the `server` entry. That project has declined a full V2 port and points users to OmO Native for the complete experience. This work implements the full plugin experience for OpenCode 2 in `mihok/oh-my-openagent`.

## Scope

In scope:

- The OpenCode plugin entry, tools, tool hooks, prompt and context hooks, agents, commands, MCP servers, skills, configuration, background orchestration, team mode, monitor, OpenClaw, and the TUI.
- V1 coexistence. The V1 entry stays unchanged and continues to load on OpenCode 1.
- A real-host parity matrix and an isolated QA harness.

Out of scope:

- The `omo` CLI and the OmO Native binary.
- The Codex and Senpi adapters.
- Desktop application code.
- Publishing a new npm package or changing the release workflow.

## Architecture

The V2 host lives in `packages/omo-opencode/src/v2/`. It is a sibling of the V1 source, not a wrapper around it.

```text
packages/omo-opencode/src/v2/
  index.ts              V2 Plugin.define entry and cleanup composition
  managers/             V2-native background, skill MCP, monitor, tmux managers
  tools/                tool registration and execution
  hooks/                tool, prompt, context, compaction, event, fallback
  agents/               agent definitions and dynamic prompts
  config/               .omo/omo.jsonc loading and domain transforms
  commands/             command registration
  mcp/                  built-in and configured MCP servers
  skills/               shared, user, project, and runtime skills
  orchestration/        background agents, todos, goal, boulder, team, monitor
  tui/                  OpenCode 2 TUI entry
  compat/               event, message, and schema adapters
  rpc/                  diagnostic RPCs
```

The V1 source continues to live in `packages/omo-opencode/src/` and is bundled to `dist/index.js` and `dist/tui.js`. The V2 host is bundled to `dist/v2/index.js` and `dist/v2/tui.js`. The two hosts share only harness-neutral workspace packages.

## Decision log

### D-001: additive dual host

Decision: keep V1 untouched and add a separate V2 host.

Rationale: the project requires zero V1 regressions and the maintainer rejected a V1 import of V2 SDK code. A separate package export keeps the V1 module graph unchanged.

Status: accepted.

### D-002: V2-native host, not a V1 bridge

Decision: implement against the V2 domains directly. Do not translate the V2 context into the V1 plugin context and replay the V1 pipeline.

Rationale: the bridge approach has known semantic holes in command interception, compaction, message identity, and TUI slots. A native host gives each feature an explicit V2 mapping.

Status: accepted.

### D-003: target the latest OpenCode release

Decision: target the latest OpenCode 2 release, currently 2.4.2. Pin `@opencode/plugin` to that exact version in both `package.json` and `packages/omo-opencode/package.json`, and validate on the same installed host version.

Rationale: staying current is the highest priority for this work. Each OpenCode release can change the plugin API, and a port built against an old surface stops being useful. An exact pin that matches the installed host makes every real-host run test the surface the code was written against.

Status: accepted. Supersedes the 2.0.32 pin with 2.0.25 host validation. See D-023 for the update process.

### D-004: no V1 imports in the V2 host

Decision: runtime code in `packages/omo-opencode/src/v2/` must not import `@opencode-ai/*`, V1 hook handlers, the V1 plugin entry, or the OpenCode 1 client. It may import harness-neutral workspace packages. It may run V1's pure config computation, the `config` hook that turns oh-my-openagent's config into agents, commands, MCP servers, and tool permissions ("config in, config out"), but only through `v2/compat/v1-config.ts`, and it translates the result into V2 shapes in `v2/compat/`. Test files may import V1 modules to read the V1 surface they check parity against.

Rationale: the V1 SDK types and client semantics differ from V2, and replaying V1's hook pipeline has the semantic holes D-002 lists. V1's config computation has none of them: it is a pure function of config and the model catalog. Reusing it keeps prompts, model resolution, overrides, and permissions identical to V1 and lets them follow upstream syncs, where a rewrite would duplicate about 30 files and drift. Tests never ship, and parity can only be checked against the real V1 code.

Status: accepted. Amended in slice 0b (V1 imports in parity tests) and slice 1 (V1 config computation through one adapter).

### D-005: configuration is loaded once and projected through transforms

Decision: `.omo/omo.jsonc` remains the source of truth. Load and validate it in memory. Apply it through `agent.transform`, `command.transform`, `mcp.transform`, `provider.transform`, `model.transform`, `tool.transform`, and `skill.transform`. Do not rewrite the user's config file.

Rationale: V2 has no single `config` mutation hook. Per-domain transforms are the supported surface. In-memory normalization preserves rollback and avoids destructive config edits.

Status: accepted. Implemented in slices 1 and 2 (`v2/projection.ts`): each refresh loads the config with V1's loader (`validatePluginConfig`), runs V1's config computation, and projects agents (`agent.transform`), V1's config-level permissions (D-027), and providers (`provider.transform`). It refreshes on `model.updated`, `provider.updated`, and `config.updated`, and reloads only a domain whose projection changed, so the events a reload emits settle. V1's one-time startup migration of legacy config files runs before the first load, as in V1; it is the one place the host writes the user's config files, and only because V1 does. Commands, MCP servers, and skills join the projection in their slice.

### D-006: agents use transform upsert

Decision: register agents through `ctx.agent.transform` with `editor.update(id, ...)`. On 2.4.x, `update` creates the agent from `Agent.Info.default(id)` when the ID does not exist. Do not write agent markdown files.

Rationale: the documented 2.4.x `AgentEditor` creates missing agents, so the markdown fallback is unnecessary and would write outside the plugin's own state.

Status: accepted. Verified on the real 2.4.2 host in slice 1: `editor.update` creates a new agent, and editing a shipped agent (`build`) works.

### D-007: one ordered context composer

Decision: all context mutation runs through one ordered `session.hook("context")` composer. The order is:

1. runtime agent prompt reconciliation
2. skill and category catalog
3. rules and AGENTS.md injection
4. keyword and mode detection
5. BTW, team, and monitor context
6. tool-pair and message repair
7. model parameter and header projection

Rationale: multiple independent context hooks would produce order-dependent message corruption. One composer makes ordering explicit and testable.

Status: accepted.

### D-008: identity-safe message writes

Decision: when adapting V2 context messages to a transform view, keep a `WeakMap` from the view to the source message. Never write transformed messages back by array index.

Rationale: inserting or removing a message by index moves content between neighboring messages and breaks tool-call/tool-result pairing. A prior bridge implementation hit this bug.

Status: accepted.

### D-009: tools use the V2 tool domain

Decision: register tools with `ctx.tool.transform` and intercept calls with `ctx.tool.hook("execute.before")` and `ctx.tool.hook("execute.after")`. Convert tool input schemas to the V2 JSON schema shape at registration.

Rationale: this is the direct V2 surface for tools and per-call guards.

Status: accepted.

### D-010: own commands only

Decision: register all OmO commands through `ctx.command.transform`. Do not promise interception of third-party slash commands. Own commands implement their behavior directly.

Rationale: the V2 command editor adds commands but does not expose a general pre-execution hook. A documented limitation is better than a silent behavior change.

Status: accepted.

### D-011: compaction uses the session hook

Decision: use `ctx.session.hook("compaction")` for compaction context and todo preservation. Implement auto-continue with an event-driven resume path. If the host cannot support a safe resume, document the limitation at startup.

Rationale: V2 does not expose the V1 `experimental.compaction.autocontinue` flag. The behavior must be rebuilt, not assumed.

Status: accepted. Auto-continue design is pending.

### D-012: todos use session metadata

Decision: store OmO todos in session metadata under a reserved key. Do not assume a native V2 todo API.

Rationale: the V2 client surface does not expose the V1 todo store.

Status: accepted.

### D-013: TUI uses the V2 slot and keymap API

Decision: use `ctx.ui.slot`, `ctx.keymap.layer`, `ctx.data`, `ctx.storage`, and Solid rendering. Do not use raw stdin or renderer internals.

Rationale: the V2 TUI context is the supported surface and is richer than the V1 TUI API object.

Status: accepted.

### D-014: no toast dependency

Decision: do not require a toast API. Route user-facing notifications through the TUI notification surface when available, otherwise log them.

Rationale: V2 has no stable toast API. Missing toasts must not break a tool or hook.

Status: accepted.

### D-015: typed event subscriptions with an explicit name map

Decision: subscribe through the V2 event domain and keep a checked V1-to-V2 event name map. Test renamed and split events.

Rationale: V2 event names and payloads differ from V1. A wildcard assumption would silently drop events.

Status: accepted.

### D-016: model catalog is lazy

Decision: do not snapshot the model catalog during setup. Resolve models and fallbacks lazily after catalog updates.

Rationale: the catalog is empty at setup and populates asynchronously. A setup-time snapshot sends agents to the wrong fallback.

Status: accepted. On 2.4.2 `ctx.model.list()` already returns models during setup and gains more shortly after. The agents slice computes at setup and recomputes on every `model.updated` and `provider.updated` event, then calls `ctx.agent.reload()`. V2's available models are published to the provider-models cache V1's model resolution reads.

### D-017: QA is real-host and isolated

Decision: every slice needs an isolated OpenCode 2 run with its own `HOME` and XDG roots, a behavior assertion, and evidence under `.omo/evidence/`. Unit tests are necessary but not sufficient.

Rationale: the repository QA contract requires proof on the real harness. V2 plugin load alone does not prove feature behavior.

Status: accepted.

### D-018: repository roles

Decision: `mihok/oh-my-openagent` is the upstream for this work, and every V2 PR targets its `dev` branch. `code-yeongyu/oh-my-openagent` `dev` is the source of V1 changes. Merge it into the V2 branches regularly so new V1 features become parity rows. Do not open V2 PRs against `code-yeongyu/oh-my-openagent`.

Rationale: `code-yeongyu/oh-my-openagent` has declined the full port. Tracking its `dev` keeps V1 parity current without depending on its review.

Status: accepted.

### D-019: license, provenance, and clean-room implementation

Decision: preserve the repository license and third-party notices. Implement the V2 host only from this repository's V1 source and the official OpenCode V2 documentation and packages. Do not read, copy, or adapt code from third-party V2 ports.

Rationale: a clean-room implementation keeps provenance simple and auditable.

Status: accepted. Supersedes the earlier use of `fazulfi/omo-v2` as reference material.

### D-020: atomic PR slices

Decision: deliver the work as small PRs. The first PR is the scaffold. Each later PR owns one subsystem and flips its parity rows.

Rationale: a full port in one PR cannot be reviewed or tested. The project's review workflow requires small, independently verifiable slices.

Status: accepted.

### D-021: build outputs are additive

Decision: add a `v2-index` build node that emits `dist/v2/index.js`. Add `v2-tui` when the TUI slice lands. Keep the existing `index`, `tui`, and `cli` nodes unchanged.

Rationale: V1 and V2 must remain independently buildable and rollback-safe.

Status: accepted.

### D-022: rollback stays one config change

Decision: the V2 config points at `dist/v2`. Switching back to `dist` returns to the current V1/load-only behavior. No user config is rewritten.

Rationale: a failed V2 deploy must not require a rebuild or a config migration.

Status: accepted.

### D-024: agent sampling settings apply per request

Decision: V1 sets sampling and provider settings on agents (`temperature`, `top_p`, `maxTokens`, `thinking`, `reasoningEffort`, `textVerbosity`, `options`). OpenCode 2 keeps an agent's `request.body` but does not send it, and expects sampling on model variants. The agents slice carries these settings in the agent state (`V2AgentFields.sampling`); the context slice applies them to each request through the `session.hook("context")` options (D-007 step 7). A V1 `variant` maps directly to the V2 model reference's `variant`.

Rationale: setting them on the agent would look applied and do nothing. Model variants are shared by every agent using the model, so they cannot carry per-agent values.

Status: accepted. Projection lands with the context slice.

### D-025: agent ownership

Decision: oh-my-openagent owns the agents it defines or reshapes: its built-in agents, agents named in its config, `OpenCode-Builder`, and V2's `build` and `plan`, which V1 hides and demotes. An owned agent's permissions restart from the base policy every V2 agent gets, followed by V1's rules, so an omo agent that replaces a shipped one (`explore`) behaves as V1's did rather than inheriting the shipped agent's narrower policy. An agent V2 already has that omo does not own (for example one from `.opencode/agents`) is left to V2, because V1 also loads OpenCode's agent folders. An agent V1 marks `disable: true` is removed, as OpenCode 1 did. V1's default agent becomes V2's default through `editor.default`.

Rationale: V2 loads OpenCode's own agent folders natively. Re-registering them from V1 would replace V2's parsing of the user's agents with a translation.

Status: accepted.

### D-026: config-key rows

Decision: a config key's parity row passes when the host loads the key exactly as V1 does (it uses V1's loader) and applies the key's OpenCode-level effect, if it has one (agents, permissions, providers). What a key changes inside a hook or tool (`disabled_hooks`, `disabled_tools`, most of `experimental`, `model_capabilities`) is verified by that hook's or tool's own row when its slice ports it, and those slices must read the key from the loaded config the same way V1 does. A key read by one subsystem only is owned by that subsystem's slice. A key read only by V1's `run` CLI (`default_run_agent`) is out of scope.

Rationale: most config keys are read by many subsystems. One row cannot wait for all of them, and keeping the consumer's behavior on the consumer's row puts the evidence where the code is.

Status: accepted.

### D-027: V1's config-level permissions

Decision: V1's `config` hook writes config-level `permission` and `tools` (subagent launching denied by default, V1-only tools such as `grep_app_*`, `task_*`, and `teammate` disabled). Plugins cannot add V2 global rules, so the host inserts them into every agent right after the base policy, where V2 places global rules, and before the agent's own rules. V1's `task` maps to both `subagent` (V2's own tool) and `task` (oh-my-openagent's delegation tool keeps that name on V2).

Rationale: matches V1's evaluation order: defaults, then config-level rules, then each agent's rules.

Status: accepted.

### D-028: oh-my-openagent's tools are direct tools

Decision: register every oh-my-openagent tool with `options.codemode: false` (`v2/tools/index.ts`), under its V1 name, after V1's `disabled_tools` filter and `experimental.max_tools` cap. The tools are rewritten natively in `v2/tools/` on the V2 domains; V1's code is the specification, and each tool's parity test compares its output with V1's code on the same input.

Rationale: OpenCode 2 otherwise registers a plugin tool as a Code Mode tool, callable only inside `execute`. V1's tools were direct tools, and the agents' prompts call them by name. Tool selection is part of the config projection, so a `disabled_tools` or `max_tools` change reloads the tools.

Status: accepted. Implemented in slice 3a with the session tools.

### D-029: V1's plugin telemetry is left behind

Decision: the V2 host sends no usage telemetry. V1's plugin telemetry (a startup report to upstream's PostHog, gated by the `telemetry` key) is not ported, and the `telemetry` config row is out of scope. The key still loads through V1's config loader without effect. Do not port `telemetry-core` reporting or V1's telemetry startup path into `v2/`, including when an upstream sync changes them.

Rationale: maintainer decision. The downstream port should not report to upstream's analytics.

Status: accepted.

### D-030: delegated sessions — background linked, sync unlinked

Decision (maintainer, slice 3b): a background task (`task` or `call_omo_agent` with `run_in_background`) runs in a child session created with `parentID`, and OpenCode 2's own `<background-result kind="subagent">` message, which carries the child's last reply and wakes the parent each time a child finishes, replaces V1's `<system-reminder>` notices and their batching. oh-my-openagent sends no parent notices of its own. A sync child is created without `parentID`, so the parent does not get its result a second time; oh-my-openagent records the parent in the session's metadata under `oh-my-openagent.parentSessionID`, and the spawn-depth walk follows that link as well as OpenCode's.

The V2 background manager (`v2/managers/background/`) keeps V1's `bg_` task ids, first-in-first-out concurrency pools (`defaultConcurrency`, `providerConcurrency`, `modelConcurrency`), spawn limits (`maxDepth`, `maxLiveDescendantsPerRoot`), and deletion of a finished child after `taskCleanupDelayMs`. It reads status from the child's `session.execution.*` events. Tool texts that named V1's notice now name `<background-result>`, and `background_output` also accepts the child's session id, which OpenCode's notice carries. Cancelling interrupts the child; OpenCode then tells the parent it was cancelled, where V1's `background_cancel` stayed silent. Without a configured model, `call_omo_agent` runs on the agent's own model, which the config projection resolved from V1's fallback chain; V1 sent the chain's first entry unchecked and relied on its fallback hook. The full-session view of `background_output` uses message ids, which V1 read from a field OpenCode 1 does not have.

Rationale: OpenCode 2 reports every linked child to its parent and offers no opt-out, so linking a background child and sending V1's notice as well would deliver every result twice. The maintainer kept OpenCode 2's session tree and native notices for background work over V1's notice wording and wake batching.

Status: accepted. Implemented in slice 3b-1 with `call_omo_agent`, `background_output`, and `background_cancel`; `task` follows in 3b-2.

### D-031: `task` delegation choices

Decision (maintainer, slice 3b-2):
- OpenCode 2's own `subagent` tool stays registered next to oh-my-openagent's `task`. Both are gated by the same permission (D-027). `task` keeps V1's interface: categories, `load_skills`, sync and background runs, `task_id`.
- A retired category name behaves exactly like the category it names, in every lookup: `task(category="deep")` gets `deep-low`'s fallback chain, its model-specific prompt append, and the user's `categories["deep-low"]` settings. V1 applied the alias only to the category's base settings.
- V1's unstable-model rule stays: a category marked `is_unstable_agent`, or one whose model name contains `gemini` or `minimax`, runs a sync call as a monitored background task.
- A user's settings take precedence. A category's own `variant` is never replaced by a fallback entry's, and a reasoning level that the model offers no variant for keeps its reasoning effort. V1 could replace the user's variant and dropped the effort. A reasoning level is lowered against the variants OpenCode's model catalog lists for the model, where V1 used its bundled capability snapshot.
- Category resolution is a native port (`v2/delegation/categories/`) that imports the harness-neutral model selection (`@oh-my-opencode/delegate-core`, `@oh-my-opencode/model-core`, `@oh-my-opencode/omo-config-core`). Where V1 used its own copy of `fuzzyMatchModel` to check a user's model list, the port uses model-core's, which breaks ties by provider rank instead of string length.
- The delegated system text (category append and skills) reaches the child through `ctx.session.hook("context")`, appended to the system prompt of every request in the child session, as V1's prompt `system` field did. Instruction entries would wrap it in `<context key=…>` tags.

Rationale: maintainer decisions on V1 behavior that was inconsistent or overrode the user's own configuration.

Status: accepted. Category resolution in slice 3b-2a; the `task` tool in slice 3b-2.

Implementation notes (slice 3b-2):
- `task` runs a category on the `sisyphus-junior` agent and a `subagent_type` on the served agent it matches by id or display name; outputs name a subagent by its id, which is V1's OpenCode 1 agent name. A sync child is unlinked (D-030) and gets V1's tool restrictions as session deny rules (`question`, `task` and `subagent` unless plan-family, the agent's own restrictions, and a category's denied tools). V1's `team_*` denylist joins when the team tools exist. A sync run retries on the next fallback model V2's catalog serves after a retryable model error, in a new child; background tasks gain fallback retry with the background manager's.
- `load_skills` resolves against `@oh-my-opencode/skills-loader-core`'s discovered and built-in skills, then OpenCode's own (`ctx.skill.list()`). Skills from config sources join when the skills slice ports V1's skill context, and `task` must then resolve against it.
- The sync wait is V1's inactivity window (`background_task.syncPollTimeoutMs`, 30 minutes by default), restarted whenever the child session updates. A sync `task_id` continuation of a linked background child also gets OpenCode's report in the parent.

### D-032: native OpenCode 2 support; this repository will fork away from upstream

Decision (maintainer, 2026-11-29): the OpenCode 2 host builds oh-my-openagent's ideas on OpenCode 2's own primitives instead of reproducing V1's tool contract. This repository aims to keep what oh-my-openagent was, an open project, and expects to break from `code-yeongyu/oh-my-openagent`, whose own direction (its CLA, and OmO Native, which its OpenCode 2 entry merely points to since commit `3145624ffa`) differs. Concretely:
- Delegation uses OpenCode 2's `subagent` tool. Each task category becomes a generated subagent (`subagent(agent="quick")`): Sisyphus-Junior's prompt with the category's prompt append, on the model the category resolver picks (D-031).
- A small oh-my-openagent tool keeps blocking (sync) delegation next to `subagent`, including V1's monitored run for unstable models.
- oh-my-openagent's tools that OpenCode 2 now provides natively are retired once the prompts no longer name them: `task`, `call_omo_agent`, `background_output`, `background_cancel`, `session_list`, `session_read`, `session_search`, `session_info`. Their parity rows, and the delegation hooks that only served `task`, become out of scope with "replaced by OpenCode 2 native …" as the reason.
- The host owns its prompts: the agent prompts, V1's prompt builders, and the Sisyphus prompts senpi ships move into the V2 host and are rewritten for OpenCode 2 (`subagent`, the sync tool, skills loaded through OpenCode's `skill` tool). D-004's V1 config adapter is phased out as each part moves in.
- V1 behavior that `subagent` lacks is rebuilt on OpenCode 2's session hooks, each verified on the real host: per-model concurrency pools (a gate in `session.hook("model.request")`), batched notices (the `context` hook holds intermediate `<background-result>` messages behind V1's progress line and releases them together; the parent still wakes per notice), a supervisor for stalls and tool-call loops (`tool.hook("execute.before")`), and per-error fallback chains (`session.hook("retry")` plus `switchModel`).
- The session runtime (`v2/delegation/runtime.ts`) rebuilds what V1's background agent did around delegated sessions, on OpenCode 2's hooks: per-model concurrency pools gate each delegated child's first `model.request` until a slot frees (a slot is held until its session finishes), the parent's `context` keeps an intermediate child's report behind V1's "still in progress" line until no sibling is running, stalled children are interrupted after `background_task.staleTimeoutMs`, repeated or excessive tool calls are refused with V1's circuit-breaker texts, and a failed model moves the session to the next model its agent's chain lists, then resumes it. Each behavior is checked against the real host's hook semantics recorded below and unit-tested against the same sequences.
- Upstream: the `upstream` branch keeps mirroring `code-yeongyu/oh-my-openagent` `dev`, and this repository keeps watching it. Taking upstream changes into `dev` is occasional and deliberate, not routine (see "UPSTREAM SYNC" in `AGENTS.md`).

Rationale: upstream does not port to OpenCode 2, and its prompts and tools are written for V1 and OmO Native; matching that contract on OpenCode 2 meant duplicating what OpenCode 2 now does itself. Over the last 100 upstream releases (v5.0.0-beta.63 to v5.1.86, about seven a week) prompt sources changed in 63, the core agent prompts in 9, and delegation wording in 33, so owning the prompts costs little once syncing stops being routine.

Status: accepted. Supersedes D-030 and D-031 where they conflict; earlier slices keep working until each piece is replaced.

Implementation:
- Category subagents (`v2/agents/categories.ts`): once the model catalog is known, the config projection registers each enabled category the resolver can serve as an owned subagent named after the category. Its prompt is the `sisyphus-junior` agent's prompt followed by the category's prompt append for the resolved model; its model, variant, and sampling come from the category's resolution; its permissions are Sisyphus-Junior's plus denials of `question`, `task`, `subagent`, and the category's denied tools; its description is V1's category description with the category's guidance for callers. A category the catalog cannot serve (for example a gated lane without its model), a category whose name another agent has, and every category while `sisyphus-junior` is disabled are left out, with the reason logged.
- `subagent_sync` (`v2/tools/subagent-sync/`): `subagent`'s arguments (`agent`, `description`, `prompt`, `model`, `sessionID`), waited on. It is gated by the `subagent` permission (the tool's `options.permission`, so only agents that may delegate are offered it, and `ctx.permission.assert` on the agent id, as `subagent` asserts). A new child is unlinked (D-030), records its caller in metadata, gets V1's delegated-session rules, and opens with `subagent`'s preamble; a `sessionID` must name one of the caller's own children, and switches its agent or model when asked. The answer comes back as `<subagent-result sessionID=… agent=… state=completed|error|cancelled description=…>`, wrapped in V1's SUPERVISED texts for an unstable model. The wait is V1's inactivity window, and V1's delayed deletion applies.

### D-033: the host owns its prompts

Decision: the V2 host writes and owns its agent prompts instead of inheriting V1's. The move happens in steps, each replacing V1 guidance with text written for OpenCode 2's tools:
- The delegation guidance lives in `v2/prompts/delegation-guide.ts`. Every agent this host owns that may delegate gets it appended to its prompt, and the task categories get the worker guidance instead. Where the host's guidance and V1's text differ, the host's is the one to follow.
- Slice 4b gives Sisyphus-Junior a prompt of this host's own (`v2/prompts/sisyphus-junior.ts`), used for the `sisyphus-junior` agent and as the base of every task category. The `@code-yeongyu/senpi` package ships built bundles rather than prompt sources, so this text is written here rather than copied. The Sisyphus prompt itself, and then the Atlas, Prometheus and ultrawork prompt markdown in `prompts-core/prompts`, follow the same way, and last the delegation references across the shared skills.
- Each step keeps V1's text readable as a reference until the next replaces it; step 5 retires the V1 prompt builders and the tools their text names.

Why in steps: about 230 files mention V1's delegation, mostly inside the prompts `prompts-core` and the senpi package ship. Copying and rewriting them at once would freeze a lot of text in one change; doing it per prompt set keeps each change reviewable, and each new text is checked against the tools that exist (D-032).

Rationale: upstream writes its prompts for V1 and OmO Native. For an OpenCode 2 native host, prompts that name `task`, `load_skills` and `background_output` would describe tools that no longer exist.

Status: accepted. The delegation guidance landed with slice 4a.

### D-023: OpenCode releases come first

Decision: when OpenCode publishes a new release, updating to it is the next piece of V2 work and preempts slice work. The update is one PR that:

1. installs the new host and bumps the `@opencode/plugin` pin in both manifests;
2. passes `bun run check:opencode-v2-version`, which fails when the pins disagree, are not exact, differ from the installed host, or trail the latest npm release;
3. passes the typecheck and unit tests;
4. reruns every passing parity row on the new host with `bun run qa:opencode-v2` and fixes what broke.

Rationale: D-003 makes currency the top priority. A fixed, scripted process keeps each update small and makes a missed release visible instead of silent.

Status: accepted.

## V1 to V2 mapping

| V1 surface | V2 surface | Notes |
|---|---|---|
| `PluginModule { id, server }` | `Plugin.define({ id, setup })` | Separate entry, not a V1 wrapper |
| `config` hook | domain `transform` calls | No single config hook |
| `tool` record | `ctx.tool.transform` | Schema conversion at registration |
| `tool.execute.before/after` | `ctx.tool.hook` | Direct mapping |
| `tool.definition` | `ctx.tool.transform` update | Per-tool definition changes |
| `chat.message` | `ctx.session.hook("prompt")` | Prompt and command detection |
| `chat.params` | `ctx.session.hook("context")` options | Provider-specific knobs |
| `chat.headers` | `ctx.session.hook("http.request")` | Request headers |
| `experimental.chat.messages.transform` | `ctx.session.hook("context")` | Identity-safe writes |
| `experimental.chat.system.transform` | `ctx.session.hook("context")` | System parts |
| `experimental.session.compacting` | `ctx.session.hook("compaction")` | Context and todo preservation |
| `experimental.compaction.autocontinue` | event-driven resume | No direct flag |
| `command.execute.before` | `ctx.command.transform` for own commands | Foreign interception is a gap |
| `event` | `ctx.event.subscribe` | Typed events and name map |
| `config` agents | `ctx.agent.transform` | Upsert or markdown fallback |
| `config` commands | `ctx.command.transform` | Add commands |
| `config` MCPs | `ctx.mcp.transform` | Add and override servers |
| `config` providers/models | `ctx.provider.transform` / `ctx.model.transform` | Lazy catalog |
| `config` tools | `ctx.tool.transform` | Enable, disable, trim |
| `config` skills | `ctx.skill.transform` | Shared and runtime skills |
| TUI slots and keymaps | `ctx.ui.slot` / `ctx.keymap.layer` | No raw stdin |

## Parity matrix

The matrix is behavior tests, not a prose claim.

- **Inventory:** `packages/omo-opencode/src/v2/parity/inventory.ts` lists every V1 surface (hook points, agents, tools, hooks, commands, MCP servers, shared and built-in skills, feature modules, config keys, and TUI registrations) with its owning slice and status. It is the source of truth for this table.
- **Drift check:** `parity/inventory.test.ts` reads each category from the running V1 code (for example, it builds the V1 tool registry and hook set with every optional feature on) and fails when V1 has a surface with no row or a row names a surface V1 no longer has. Merging `code-yeongyu/oh-my-openagent` `dev` therefore turns new V1 features into failing rows until they are assigned a slice (D-018).
- **Rows:** `parity-matrix.test.ts` emits one `test.todo` per pending row. A slice replaces its rows' todos with behavior tests and real-host evidence when it flips them to `passing` (D-017).

Live rows from the scaffold:

| Behavior | Status |
|---|---|
| V1 entry loads unchanged | passing |
| V2 entry loads and exposes `id` + `setup` | passing (real host 2.4.2) |
| `omo.status` RPC returns the bootstrap response | passing (real host 2.4.2) |

Rows per slice (241 total; the two agent/model guard hooks moved from agents to context in slice 1, because they react to each prompt):

| Slice | Rows | What it covers |
|---|---|---|
| agents | 12 | 11 built-in agents, the Claude Code agent loader (all passing in slice 1) |
| config | 19 | the `config` hook point, 17 config keys, the OpenGateway provider (17 passing in slice 2; `default_run_agent` and `telemetry` out of scope) |
| delegation | 19 | tool registration, 8 delegation and session tools, 6 hooks, background agents, 3 config keys (tool registration and the 4 session tools passing in slice 3a; `call_omo_agent`, `background_output`, `background_cancel` in slice 3b-1; `task` and the `categories` key in slice 3b-2) |
| context | 22 | 5 chat/context hook points, 13 injector, detector, and agent/model guard hooks, 3 context features, 1 config key |
| tools | 31 | 3 tool hook points, 7 tools, 18 tool guard and recovery hooks, tool metadata, 2 config keys |
| commands-mcp-skills | 65 | command interception, 2 hooks, 7 commands, 4 MCP servers, 20 shared and 14 built-in skills, 8 loaders, 9 config keys |
| continuation | 33 | event and compaction hook points, 7 task and goal tools, 13 hooks, 3 state features, 7 config keys |
| team-monitor-tui | 40 | 16 team and monitor tools, 8 hooks, 6 features, 7 config keys, 3 TUI registrations |

## OpenCode 2 host facts

Behavior observed on the real 2.4.2 host that the docs do not state, recorded so later slices do not rediscover it:

- Shipped agents: `build`, `plan`, `general`, `explore`, and the hidden `compaction`, `title`, and `summary`.
- `GET /api/agent` lists the default agent first.
- A new session has no agent until its first prompt; it takes the default agent then.
- `POST /api/session/{id}/agent` accepts an agent ID that does not exist (HTTP 204).
- The RPC encoder rejects output objects with keys holding `undefined` ("Server failed to encode its response"); leave absent fields out.
- API responses wrap their payload in `data`.
- With a placeholder `OPENAI_API_KEY`, OpenCode lists OpenAI's models without calling OpenAI, which lets a real-host check exercise model resolution for GPT-only agents.
- The V2 bundle runs V1 code that reads the shared skills from `dist/skills` at import time, so `dist/v2` needs the full build (`bun run build`), not the `v2-index` node alone.
- Changing OpenCode's own `opencode.jsonc` emits `config.updated` to plugins. Changing `.omo/omo.jsonc` emits nothing, as in V1, where OpenCode 1 re-ran the `config` hook only when its own config reloaded.
- `ctx.provider.reload()` emits `provider.updated` and `model.updated`, so a plugin that refreshes on those events must skip reloads that change nothing.
- Provider `settings` (including an API key) are returned by the model and provider APIs to authenticated local clients; OpenCode does the same for providers configured with a key.
- A plugin tool is a Code Mode tool unless it sets `options.codemode: false`. A model that calls a Code Mode tool directly gets it run through `execute` with a `<tool-repair>` note prepended to the result.
- A tool's `input` may be a zod schema (Standard Schema); the host derives the JSON Schema the model receives, descriptions included.
- `ctx.session.context` returns a session's whole history, compaction markers and `idle` entries included, not only the window after the last compaction. User, synthetic, and assistant entries are the conversation; `list({ parentID: null })` returns top-level sessions, newest first by last update, paged with `cursor.next`. `list({ search })` matched nothing in a fresh session. OpenCode 2 has no todo API, so the session tools read only the Claude Code todo files V1 falls back to; the continuation slice must add oh-my-openagent's own todos (D-012) to `session_read` and `session_info` when it defines them.
- A child session created with `parentID` reports to its parent when it finishes: OpenCode admits a synthetic `<background-result kind="subagent" sessionID=… state=completed|error|cancelled|running description=…>` message (the child's last reply, or `Subagent cancelled` / the error) with `metadata.source = "subagent"`, and wakes the parent unless it has a staged revert. This applies to children a plugin creates and to a child a tool call is still waiting on, whose result then reaches the parent twice. Only automation sessions (`ses_aut_…`) are exempt. `parentID` cannot be changed after creation.
- Plugins receive `session.execution.started`, `.succeeded`, `.failed`, and `.interrupted` events with `data.sessionID`. `ctx.session.interrupt` stops a running session (`{ interrupted: true }`) and `ctx.session.wait` returns once it is idle. Session `metadata` is a JSON record that children inherit unless their creator supplies one; `create` also takes `permissions`, `agent`, `model`, and `title`.
- `ctx.session.hook("context")` can push `{ type: "text", text }` onto `input.system`; the text is appended to the end of the system prompt on every request of that session, including each step after a tool call. `ctx.session.instructions.entry.put` renders a value as `<context key="…">…</context>` in the system prompt and later changes as "supersedes the previous value" notes (at most 256 KiB per value).
- A plugin tool is listed to an agent only when the agent's permissions allow it: V1's config denies `task` to every agent except those it allows (D-027), so `build` is not offered `task` or `subagent`.
- OpenCode's `subagent` tool lists the subagents the caller may use, with their descriptions, in its own description, and opens a new subagent's first prompt with "You are a subagent spawned by another session."
- A plugin can hold a session's model call by awaiting in `session.hook("model.request")`; `session.hook("retry")` receives a provider error with a mutable `{ retry, delay }` decision; `ctx.session.switchModel` changes a session's model across providers, and a `synthetic` message with `resume: true` continues it; throwing in `tool.hook("execute.before")` refuses the call and returns the error to the model; the `context` hook may rewrite `messages`. The `prompt` hook does not see a child's report, and OpenCode wakes the parent after admitting one.
- A plugin tool's `options.permission` names the permission action that decides which agents are offered it. A plugin can run OpenCode's own permission check with `ctx.permission.assert({ sessionID, agent, action, resources, save, source })`, which prompts when approval is needed.
- A configured plugin path must be a directory; its `index.ts` (or built `index.js`) is the entry. `GET /api/tool` answers `null`.
- Real-host checks run full model turns against a local OpenAI-compatible mock (`script/qa/opencode-v2-mock-model.ts`), added by the QA-only plugin `script/qa/fixtures/mock-model-plugin`, so no request leaves the machine.
- V1's own startup migration drops some legacy keys (for example `disabled_agents`) and keeps an existing `.omo/omo.jsonc` unchanged when both exist; the host runs it unchanged.

## Known gaps and mitigations

| Gap | Mitigation | Status |
|---|---|---|
| No general slash-command interception | Own commands register their behavior; foreign interception is documented as unsupported | accepted |
| No compaction auto-continue flag | Event-driven resume; if unsafe, log a startup warning and leave auto-continue off | open |
| No single config hook | Per-domain transforms with in-memory config | accepted |
| Agent add may be unavailable | 2.4.x `editor.update` creates missing agents (D-006) | resolved, verify in agents slice |
| No toast API | TUI notification or log | accepted |
| No native todo API | Session metadata | accepted |
| No `session_prompt` TUI slot | `prompt.footer` plus reactive data | accepted |
| Model catalog empty at setup | Lazy resolution and catalog updates | accepted |
| Event renames and splits | Explicit checked event map | accepted |

## QA plan

Every slice runs:

1. Unit tests for the new modules and the parity rows it owns.
2. `bun run typecheck:packages` and `bun run check:opencode-v2-version`.
3. A real OpenCode 2 run in an isolated home and XDG sandbox (`bun run qa:opencode-v2 --evidence-dir <dir>`).
4. A behavior assertion for each flipped parity row.
5. Evidence written under `.omo/evidence/<date>-<slug>/` and summarized in the PR body.
6. A V1 regression check that the V1 entry still loads and still exposes `server`.

The real-host harness uses the installed OpenCode binary, a temporary config root, and a temporary data root. It never reads or writes the user's real OpenCode database.

## Open decisions

- The exact auto-continue mechanism after compaction.
- The minimum TUI surface for the first TUI slice.
- Whether the V2 host ships as a package `./v2` export, a separate `dist/v2` directory, or both. The current plan is both: the export for package consumers and the directory for local plugin configs.
