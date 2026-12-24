# Claude Subscription

A Pi Roam plugin that gives your Pi the Claude models of your Claude Pro or Max subscription. The requests go through
the [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview) with the Claude Code login of the machine
that runs your Pi.

Pi Roam keeps its own agent loop, tools, prompt and compaction. Claude Code is only the model transport: its own tools,
CLAUDE.md files, memory and compaction are off.

This is an independent project. Anthropic did not make it and does not endorse it.

## Requirements

- Pi Roam 1.10 or newer.
- [Claude Code](https://code.claude.com/docs/en/setup) 2.1.304 or newer, signed in, on the machine that runs your Pi: run
  `claude` in a terminal, then `/login`.
- A Claude Pro or Max plan. Anthropic's terms for your plan apply to its use through the Agent SDK.
- Git, and [Node.js](https://nodejs.org) with npm, on the same machine: Pi installs the plugin with them.

## Install and use

1. On the Plugins page of your Pi, choose **Add plugin** and enter this address:

   ```text
   https://github.com/svensvx/pi-roam-claude-sub
   ```

   Or run `pi-roam plugin install` with the address.
2. The plugin adds the model provider **Claude Subscription** to Global. Every session of your Pi can use its models.
3. Choose your model under **Session defaults** on Home, or in a session. Until you choose one, Pi takes the first model
   by name, which is a Claude Fable model. A Pro plan does not include Fable: choose Opus or Sonnet there.

Pi checks for updates once a day, and the Plugins page shows them. The plugin uses your installed Claude Code and never
updates it. When a new Claude model does not work, run `claude update`.

While a conversation runs on one of these models, the row below the message field shows the plan usage of the last
answer at its end, beside the context and the cost, for example `5h 12% · 7d 31%`. It turns the warning colour from 80%
of a limit, and red at a limit or when Claude Code is not signed in. Click it to see when each limit resets. A narrow
composer leaves it out.

The Settings of **Claude Subscription** show the same usage under the provider's name, the models, and the 5-hour and 7-day
limits with their reset times.

The models are those of Pi Roam's Anthropic catalog, with pi.dev's newer catalog over it, as Pi Roam's own Anthropic
sign-in has them. The plugin checks pi.dev every 4 hours; **Refresh models** in the Settings checks at once. So a new
Claude model shows without a Pi Roam update. The plugin follows `PI_ROAM_MODEL_CATALOG`, as Pi Roam does.

## Settings

All settings are optional. Pi Roam starts its server with the environment of your login shell: add the settings to
your shell's profile (for example `export PI_CLAUDE_SDK_DEBUG=/tmp/claude-sub.log` in `~/.zprofile`), then restart Pi.

| Variable | Effect |
| --- | --- |
| `PI_CLAUDE_SDK_ALLOW_USAGE_CREDITS=1` | Let a turn go on when Anthropic charges it to usage credits (see "Billing and privacy"). |
| `PI_CLAUDE_SDK_RELAY=0` | No relay: Claude Code talks to Anthropic directly. The account email then stays in the model's context, and the plan usage does not show. |
| `PI_CLAUDE_SDK_DEBUG=<file>` | Log the routes, the relay's results, the rate-limit events and the lost processes to this file. |
| `PI_CLAUDE_SDK_CLAUDE_PATH=<file>` | The Claude Code executable. Default: `claude` on the PATH, then `~/.local/bin/claude`. |
| `PI_CLAUDE_SDK_MAX_SESSIONS=<1-16>` | The most idle Claude Code processes of a session. Default 3. |
| `PI_CLAUDE_SDK_IDLE_MINUTES=<1-1440>` | Close a Claude Code process after this many minutes with no sign of life. The time that the machine sleeps does not count. Default 20. |

## Billing and privacy

- **Usage credits.** When Anthropic charges a request to usage credits (extra usage) instead of your plan limits, the
  turn stops with a `Claude billing` error. Pi Roam does not try such a turn again. Fable models on a Pro plan are
  charged this way.
- **Plan limits.** When you reach a limit of your plan, the turn stops with an error that names the reset time.
- **Account email.** Claude Code adds your account email to each request. A relay on `127.0.0.1` with a random path
  removes it, and reads the plan usage from Anthropic's response headers. The relay forwards everything else unchanged.
- **Identity.** The requests identify themselves as an Agent SDK app (`pi-roam-claude-sub/<version>`).
- **A shared Pi.** The provider uses the Claude Code login of your Pi's machine, for every session of the Pi. If you
  share your Pi, hide **Claude Subscription** (Disable here) in the places where other people work.

## How it works

```text
Pi Roam worker ──IPC──▶ bridge process ──Agent SDK──▶ Claude Code process ──▶ relay ──▶ Anthropic
 (worker.ts,             (bridge/main.ts:             (one per conversation,      (removes the
  client.ts)              one per session)             Pi Roam's tools as MCP)     account email)
```

- **The worker** turns each Pi Roam request into a plain request: the system prompt, the tools, the messages, and how
  the model thinks. Later changes of the system prompt go in their place as reminders, so the cached prefix stays.
- **The bridge** is an ordinary Node process in the plugin's folder. Pi Roam bundles the plugin's facets, and the Agent
  SDK can't be bundled: it reads its own files on disk.
- **Claude Code** is the one that you installed. The Agent SDK normally brings its own copy (340 MB): `package.json`
  replaces it with the empty package `no-claude-code/`.
- **One Claude Code process per conversation.** The process gets Pi Roam's system prompt and Pi Roam's tools as the
  tools of an in-process MCP server. A tool call waits in the MCP server until Pi Roam sends the tool result with the
  next request; then the same API conversation goes on, with a warm prompt cache.
- **A conversation that left its process** (an abort, a branch, a restart, an idle close) resumes from Claude Code's
  own transcript, at the last answer. Claude Code then sends the same bytes again, so the prompt cache stays.
- **History from another provider** goes in as a Claude Code transcript that the bridge writes. The same happens when
  Claude Code has deleted its transcript, which it does after 30 days.
- **When the bridge goes away** (an apply, a crash), Pi Roam sends the request again to a new bridge.
- **When Claude Code stops in the middle of an answer**, Pi Roam sends the request again, up to 3 times. A new process
  goes on from the last complete answer and gets the tool results after it once more. The half answer is not used.

## Troubleshooting

| Error | What to do |
| --- | --- |
| `Claude Code is not signed in on this machine` | Run `claude` in a terminal on the Pi's machine, then `/login`. |
| `Claude Code is not installed on this machine` | Install it and sign in. If it is installed, set `PI_CLAUDE_SDK_CLAUDE_PATH` to its file. |
| `Claude Code ... is too old` | Run `claude update`, or update it with the package manager that installed it. |
| `Claude plan usage limit reached (quota exceeded)` | Wait until the reset time in the message, or use another model. |
| `Claude billing: ... usage credits` | Choose another model, or see "Billing and privacy". |
| `installing its dependencies failed` | Install Node.js with npm on the Pi's machine, restart Pi, then add the plugin again. |
| `connection lost: the plugin was reloaded` | Nothing: Pi sends the request again. |
| `connection lost: the Claude Code bridge stopped` | Nothing at first: Pi sends the request again. If the run still ends, the message shows the bridge's last error lines. Check that the plugin's packages are installed, then apply again. |
| `connection lost: Claude Code stopped in the middle of an answer` | Nothing at first: Pi sends the request again. The message says why it stopped: an exit code, a signal, or no event for 20 minutes. If the run still ends, run `claude` in a terminal to see if it starts. |
| `connection lost: Claude Code did not switch to ...` | Nothing: Pi sends the request again, and a new process starts with the model. |

For more detail, set `PI_CLAUDE_SDK_DEBUG` and read the log, or read Pi's server log.

## Limits

- The model calls the tools `mcp__pi__<name>`. Pi Roam's tool descriptions are unchanged.
- Claude Code adds a short preamble and an environment block (the machine, the folder, the date) to the prompt.
- Each conversation in use has a Claude Code process. A session keeps at most 3 idle ones, and closes them after 20
  minutes with no request. The time that the machine sleeps does not count.
- Claude Code keeps its transcripts in `~/.claude/projects/`, by working folder.
- Tested on macOS only. Linux and Windows are not tested yet: please open an issue when something fails there.

## Develop

```sh
bun install --ignore-scripts
bun run format
bun run check            # TypeScript, Biome, pi-roam plugin check
bun run test             # offline tests, some with your installed Claude Code: they use no account and no plan
bun run test:live        # the bridge with your login: about 4 small Claude Haiku requests on your plan
bun run check:package    # the committed files, installed as Pi Roam installs them, run the bridge
```

The checks and tests need Node 26.15.1 or newer.

## License

MIT. The bridge's core started as [pi-claude-subscription](https://github.com/jkeskikangas/pi-claude-subscription) by
Jarno Keskikangas.
