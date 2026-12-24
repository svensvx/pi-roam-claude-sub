# pi-claude-sub-roam

Pi Roam plugin `svx.claude-sub` (GitHub `svensvx/pi-roam-claude-sub`, not on npm): Claude models on the Claude Code login of the Pi's machine (a Claude Pro or Max subscription), through the Claude Agent SDK. README.md says what it does for users; this file is for work on it.

## Commands
Use the Pi runtime's Node 26 for checks and tests (the shell's `node` is 22): `R="$HOME/Library/Application Support/Pi/runtime/<hash>"; PATH="$R/node/bin:$PATH" bun run check`.
- Install: `bun install --ignore-scripts`
- Format: `bun run format`
- Check: `bun run check` (tsc, Biome, `pi-roam plugin check`; its dash warning about `claude-sub` is harmless: the kind has no tools).
- Offline tests: `bun run test`. `PI_CLAUDE_SDK_CLAUDE_PATH=<file> bun run test` runs them with another Claude Code. Anthropic's npm package `@anthropic-ai/claude-code-darwin-arm64@<version>` holds the executable of each version (`npm pack`).
- Live test (real Claude Code, about 4 small Haiku requests on the plan): `bun run test:live`. `CLAUDE_SUB_LIVE_LOG=1` prints the bridge's debug log. It must show the routes `fresh, live, resume`, `removed=1` and no `overage-in-use=true`.
- Package check before a release: `NODE=<node 26> bun run check:package` (clones the committed files, installs the packages as Pi Roam does, runs the bridge test there).
- Apply in the running Pi: `pi__control__plugins__apply({})`.

## Release
People install the plugin from GitHub, and their Pis follow `main`. So a push to `main` is a release: push only what is ready.
1. Give `package.json`, `plugin.json` and `plugin.ts` the new version, and `CHANGELOG.md` its heading (`test/imports.test.ts` compares them). Pi shows the new entries as "What's new".
2. Run `check`, `test`, `test:live` and `check:package`.
3. Commit, tag the commit `v<version>`, and push both.

## Layout
- Facets (Pi Roam bundles them): `contract.ts` (the kind, the plan schemas), `server.ts` (models, auth, plan reports), `worker.ts` (request code, plan reports), `web.tsx` + `web.module.css` (Settings status line and rows; the composer footer figure, which `web.module.css` moves to the row's end through `[data-composer-footer]`), `messages.ts` (en, de), `catalog.ts` (models: Pi Roam's Anthropic catalog with pi.dev's newer one over it, checked every 4 hours, saved in the server's cache folder as `svx.claude-sub/anthropic.json`), `client.ts` (the worker's side of the bridge: request building, thinking, IPC, partial message, costs).
- `bridge/` runs in the bridge process under plain Node: `main.ts` (IPC entry), `protocol.ts` (the IPC messages; types only), `provider.ts` (routes, stream translation, billing and login errors), `session.ts` (one Claude Code process, its MCP server, its environment), `transcript.ts` (hashes, Anthropic blocks), `history.ts` (synthesized transcripts), `anchors.ts`, `relay.ts` (removes the account email, reads plan usage), `claude.ts` (finds the installed Claude Code and checks its version), `config.ts` (environment settings), `util.ts`.
- `no-claude-code/`: an empty package. The `overrides` of `package.json` put it in place of the Agent SDK's eight platform packages, so an install brings no copy of Claude Code.
- `test/`: `provider` (scripted Claude Code), `transcript`, `relay`, `client` (fake bridge in `fixtures/`), `bridge` (the real bridge process with a fake Claude Code in `fixtures/`; `check:package` runs it without pi-ai, so it can't import pi-ai), `claude` (which Claude Code is used), `claude-code` (the installed Claude Code with a stand-in for Anthropic: no account, no plan use), `server` (`modelProviderCases`, plan reports), `imports` (the import rules below), `live` (opt-in).

## Rules
- A facet never imports the Agent SDK, the MCP SDK or `bridge/*` at runtime (only `bridge/protocol.ts` types). The facet build refuses the SDK (`import.meta.url`), and the SDK needs its files on disk. `test/imports.test.ts` checks it.
- `bridge/*` imports Pi Roam and `../contract.ts` for types only (`import type`): the production install has no Pi Roam package. pi-ai logic (costs, thinking levels, transcript helpers) belongs in the worker, which has pi-ai.
- Only erasable TypeScript in `bridge/` (Node strips the types; `erasableSyntaxOnly` is on).
- The provider id stays `claude-sdk` and the API `claude-agent-sdk`: stored messages name them.
- The plugin and its provider are named "Claude Subscription", never "Claude Code": [Anthropic's branding rules](https://code.claude.com/docs/en/agent-sdk/overview) for the Agent SDK do not permit that as a product name. Texts say Claude Code only where they mean the program.
- A kind's contract is its version: the things store records it, and a changed contract at the same version is refused
  (`contract_mismatch`). The kind is at version 2 (`ClaudeSubKindV1` kept for the store's v1; v2 adds `plan`,
  `reportPlan` and the `report` tick). Every change of members or ticks is the next `ClaudeSubKind.evolve(...)`; every
  change of a thing value is the next version with a migration (`pi:data`). `test/server.test.ts` pins the
  fingerprint of every version: add the new one there.
- `@anthropic-ai/claude-agent-sdk` is pinned, but Claude Code is not: each person runs the installed one, and it builds the requests. Anthropic classifies them (plan limits or usage credits) from them. So an update of Claude Code can break the plugin for everyone at once. Run `test` and `test:live` with the newest Claude Code before a release, and when a problem comes up.
- `OLDEST_CLAUDE` in `bridge/claude.ts` is the oldest Claude Code that passes the tests. 2.1.280 can't go on from a synthesized transcript that ends with a tool call. Raise it when the plugin needs something newer, also in the README.
- After an update of the Agent SDK, compare its `optionalDependencies` with the `overrides`: a new platform package would bring a copy of Claude Code again.
- Claude Code refuses a request about 23,000 tokens before the window it assumes: "Prompt is too long", a synthetic
  message with no request to Anthropic. `childEnv` gives it the catalog's window plus that margin
  (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`), so Pi Roam's compaction comes first. `test/claude-code.test.ts` checks
  that the margin still holds.
- The relay's filter matches Claude Code 2.1.355's reminder text, also inside the last tool result. If the live test shows `removed=0`, the text changed: update `SESSION_CONTEXT` in `bridge/relay.ts`.

## Gotchas
- The catalog follows pi's model-catalog protocol, as Pi Roam's providers plugin does (`plugins/providers/pi-dev-catalog.ts`):
  `GET <origin>/api/models/providers/anthropic?types=…&pi-version=<pi-ai version>`, revalidated with the ETag. A pi.dev
  catalog not newer than the shipped one is not used. Kind tests have no origin (`ServerRuntime.modelCatalogOrigin`
  is `null`): `test/catalog.test.ts` tests the live path against a local stand-in.
- Pi Roam's `testPlugin` can't build these facets: the build refuses the copies of Pi Roam's own contracts from the repository's `node_modules`. An apply in a Pi builds them.
- Pi Roam installs a plugin's packages with `npm install --omit=dev --legacy-peer-deps --ignore-scripts`: no peer packages and no install scripts. The plugin's folder is the root of that install, so npm follows its `overrides`. `check:package` proves it.
- An apply restarts the bridge only when a facet file changed, because Pi Roam does not see an edit in `bridge/`. After such an edit, stop the old processes while no session runs: `pkill -TERM -f pi-claude-sub-roam/bridge/main`. In both cases the Claude Code processes end, and the next request of each conversation starts a new bridge and resumes from its anchor. Anchors live in the worker's private folder (`claude-code-anchors.jsonl`).
- Live runs leave Claude Code transcripts in `~/.claude/projects/<folder slug>/`. The live test removes its own.
- An account with extra usage off is safe for tests: a request that Anthropic would charge to usage credits fails with a 400 and costs nothing.
- Pi Roam lists the models by name and starts with the first one while no default is set. A new Pi thus starts with Fable, which a Pro plan does not include. A plugin can't change this order (`ModelRows` in Pi Roam's providers plugin).
- Pi Roam sends a request again only when its error matches pi-ai's list (`RETRYABLE_PROVIDER_ERROR_PATTERN`), at most 3 times. The errors of a closed bridge (`client.ts`) and of a lost Claude Code process (`LOST` in `bridge/provider.ts`) start with "connection lost" for that reason: without it, an apply ends the runs of all other sessions. A failure that a new try does not change (login, billing, a plan limit, no Claude Code) must not match that list: the tests check it with pi-ai's own function.
- The Agent SDK reports an exit code and a signal as an error. For an exit with code 0, and after `close()`, its messages just end. `ClaudeSession.closedFor` then says if the bridge closed the process.
- The clock goes on while the Mac sleeps, and a lid-closed Mac wakes for some seconds about every 15 minutes. So the idle sweep adds the time that its timer missed to `lastUsed` (`#tick` in `bridge/provider.ts`). Without that, the first sweep after a wake ended the running answers.
- A bridge that gets SIGTERM does not report the requests it loses (`report` in `bridge/main.ts`): the worker fails them when the process is gone. Else Pi Roam's next try would reach the same bridge, which ends.

## Open
- The usage-credits switch and the debug log as Admin switches in the provider's Settings instead of environment variables (kind version 3).
- Page tests for the composer figure and the Settings.
