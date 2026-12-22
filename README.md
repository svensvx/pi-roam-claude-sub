# Claude Code (subscription)

Pi Roam plugin `svx.claude-sub`. It runs Claude models through the [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview), authenticated by the local Claude Code login (Claude Pro/Max subscription). Pi Roam keeps its own agent loop, tools, prompt and compaction; Claude Code serves only as the authenticated model transport.

This is the Pi Roam port of [`pi-claude-sub`](../agent-setup/packages/pi-claude-sub). The core transport (event translation, routing, anchors, relay, synthesized history) comes from there; the Pi Roam glue is new.

## Requirements

- Pi Roam 1.10 or newer.
- Claude Code logged in on This device (`claude`, then `/login`). The plugin uses Claude Code's own login; it never reads pi's credentials. It clears `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and the Bedrock/Vertex/Foundry switches from Claude Code's environment, so none of them can move a request to API billing.

## Use

1. Install the plugin (`pi-roam plugin install` for this folder, or **Add plugin** on the Plugins page).
2. Open Pi's Settings, **Model provider**: a seeded thing named **Claude Code** lives in Pi. It lists the Claude models from Pi Roam's Anthropic catalog (undated ids only).
3. Pick a model in a session's composer or with **Change model…**, for example **Claude Opus 5.5**.

The provider is seeded at Pi: every session's agents may use it, and an Admin at Pi may change its prompt cache settings. Turn the plugin off to remove it.

## How it works

- **Server facet** (`server.ts`): the `svx.claude-sub.provider` kind implements `ModelProvider`. Its models come from pi-ai's Anthropic catalog through `loadProvider("anthropic")`; each model's definition swaps the API to `claude-agent-sdk` and the provider id to `claude-sdk`. `authorize` returns a non-empty placeholder key (Claude Code authenticates itself). No sign-in flow and no live catalog refresh.
- **Worker facet** (`worker.ts`): contributes the kind's request code (`ModelProviderCode`) through a bridge to a helper process.
- **Bridge process** (`bridge/main.ts`): an ordinary Node process forked from the plugin folder. Pi Roam bundles each plugin facet; the Claude Agent SDK cannot be bundled (it reads its own files through `import.meta.url`) and needs its dependencies on disk. The worker sends the model, transcript context and request options over Node's IPC channel; the helper runs `ClaudeSdkProvider` (from `src/`) with the plugin's installed `@anthropic-ai/claude-agent-sdk`, and streams assistant events back into Pi Roam's event stream. One helper per worker holds the Claude Code process pool, the reminder relay and the debug log.
- **Same core as pi-claude-sub**: one live Claude Code process per conversation, a loopback relay that removes Claude Code's account-email reminder, the usage-credit guard, anchor-based forks on divergence and synthesized history for foreign turns. The transcript helpers and cost calculation are local copies (`src/transcript.ts`, `src/cost.ts`) so the helper needs no pi-ai runtime.
- **Working folder**: Claude Code gets the session's location folder when it exists on This device, else the home folder. Claude Code runs no file tools here (Pi Roam's tools run through the MCP bridge), so this only shapes its environment block and where it keeps its own session files.

## Configuration

From the server's environment (inherited by the worker and the bridge):

- `PI_CLAUDE_SDK_CLAUDE_PATH`: the Claude Code executable (default: the Agent SDK's bundled one).
- `PI_CLAUDE_SDK_MAX_SESSIONS`: live Claude Code processes kept (1–16, default 3).
- `PI_CLAUDE_SDK_IDLE_MINUTES`: close a process idle this long (1–1440, default 20).
- `PI_CLAUDE_SDK_RELAY=0`: no reminder relay; Claude Code talks to Anthropic directly (the account email stays in the context).
- `PI_CLAUDE_SDK_ALLOW_USAGE_CREDITS=1`: let turns continue that Anthropic charges to usage credits instead of plan limits.
- `PI_CLAUDE_SDK_DEBUG=/path/log`: routing decisions, relay results and rate-limit events.
- `PI_CLAUDE_SDK_ANCHORS`: the anchor file (default `~/.pi/roam/claude-sub/anchors.jsonl`).

## Develop

```sh
bun install --ignore-scripts
bun run format
bun run check        # TypeScript, Biome, pi-roam plugin check (needs Node 26.15.1 or newer)
bun run test         # offline tests (needs Node 26.15.1 or newer)
```

The tests cover the ported core (event translation, routing, relay, anchors) and the bridge IPC, plus the `ModelProvider` contract cases from `@earendil-works/pi-roam/v1/testing`.

## Limitations

- Tool names reach the model as `mcp__pi__<name>` (Pi Roam's code-mode tools keep their own names, e.g. `mcp__pi__codemode`).
- Claude Code adds a short preamble (billing header, SDK identity) and an environment block; the relay removes the account email.
- Plan usage is read from Anthropic's response headers but not shown in the UI yet.
- Using a subscription through the Agent SDK is subject to Anthropic's terms for your plan.
