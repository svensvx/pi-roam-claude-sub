# pi-claude-sub-roam

Pi Roam plugin `svx.claude-sub`: Claude models through the Claude Agent SDK on the Claude Code login (Pro/Max subscription). Pi Roam port of `~/projects/agent-setup/packages/pi-claude-sub`; the core transport is shared by copy, the Pi Roam glue is new.

## Commands
- Install: `bun install --ignore-scripts` (Pi Roam installs plugins with `npm install --omit=dev --legacy-peer-deps --ignore-scripts`).
- Check: `bun run check` — tsc, Biome, `pi-roam plugin check`. Needs Node 26.15.1 or newer (the Pi runtime's `node/bin`).
- Tests: `bun run test` — offline tests, needs Node 26 too.
- Apply in Pi: `pi__control__plugins__apply({})` or `pi-roam apply`.
- Live check: pick **Claude Code → Claude Opus 5.5** in a session, or spawn a subagent with the provider's id and `model: "claude-opus-5-5"`. A 400 "Third-party apps now draw from your extra usage" means Anthropic's routing changed: check the prompt before changing code.

## Layout
- `contract.ts`: the `svx.claude-sub.provider` kind (implements `ModelProvider`, seeded in Pi as "Claude Code"), the provider id `claude-sdk`, API `claude-agent-sdk`.
- `server.ts`: `thingServer` (info, models, authorize, prompt cache) and the `ModelDefinitions` contribution. Models come from `src/catalog.ts`, which reads pi-ai's Anthropic catalog through `loadProvider("anthropic")`.
- `worker.ts`: `thingHarness` and `ModelProviderCode`; forks the bridge through `pluginFile("bridge/main.ts")` and gives it the session's location folder.
- `bridge/main.ts`: the helper process. It imports the SDK and `src/provider.ts`; runs `ClaudeSdkProvider`, the relay and the debug log; speaks Node IPC.
- `bridge/protocol.ts`: IPC message types (plain data).
- `src/bridge.ts`: the worker facet's side: child process, request ids, abort forwarding, host `AssistantMessageEventStream`, `createProvider`.
- `src/provider.ts`, `src/session.ts`, `src/relay.ts`, `src/convert.ts`, `src/transcript.ts`, `src/anchors.ts`, `src/cc-sessions.ts`, `src/models.ts`, `src/cost.ts`, `src/stream.ts`, `src/usage.ts`, `src/config.ts`, `src/util.ts`: ported core.
- `test/`: unit, relay, provider (fake Claude Code session), server (`modelProviderCases`), bridge (fake helper).

## Gotchas
- **Facets are bundled by Pi Roam.** The Claude Agent SDK cannot be in a facet: the build refuses its `import.meta.url`, and the SDK needs its files and dependencies on disk. Keep all SDK and pi-ai runtime use in `bridge/main.ts` (and the files it imports). The worker facet imports only `@earendil-works/pi-roam/v1`, `/v1/worker`, `@earendil-works/chord/plugins` (`pluginFile`) and `src/bridge.ts`.
- **The helper runs under plain Node 26 type stripping** from the plugin folder. Files it loads (`src/*`, `bridge/*`) may import from `@earendil-works/pi-roam/v1/worker` for types only (`import type`); no runtime import of host packages or pi-ai. That is why `src/transcript.ts` and `src/cost.ts` are local copies of pi-ai helpers: `test/unit.test.ts` pins them to Pi Roam's own.
- The plugin's production install has only its `dependencies` (`@anthropic-ai/claude-agent-sdk`, `@modelcontextprotocol/sdk`), not the dev dependency `@earendil-works/pi-roam`. Never rely on pi-roam in the helper.
- `@earendil-works/pi-roam` stays a peer and dev dependency. The local dev dependency is 1.11.0 (the published version) while the runtime here is 1.10.0; `/v1` is stable.
- The `claude-agent-sdk` version is pinned (0.3.304, Claude Code 2.1.304): Anthropic classifies the request from the bundled Claude Code. Update it on purpose.
- The provider is a seeded thing in Pi: no `make`, one per Pi, removed only by turning the plugin off. Its id is a UUID; find it with `pi__providers__model_provider__models` (provider name "Claude Code").
- Anchors live in `~/.pi/roam/claude-sub/anchors.jsonl` (override: `PI_CLAUDE_SDK_ANCHORS`). Claude Code's transcripts live in `~/.claude/projects/<sanitized session folder>/`; live runs leave them there.
- The bridge child inherits the worker's `process.env`; config env vars (`PI_CLAUDE_SDK_*`) must be in the Pi server's environment. It exits on IPC disconnect and is killed on worker stop.
- `pi-roam plugin check` warns about the dash in `svx.claude-sub` (tool names read it as `_`); the kind has no agent tools, so it is harmless.
