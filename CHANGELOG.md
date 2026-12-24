## [0.2.1]

### Fixed

- A run goes on by itself when Claude Code stops in the middle of an answer: Pi Roam sends the request again, and a new
  process goes on from the last answer. The error says why Claude Code stopped.
- A sleep of the machine no longer ends a running answer: the idle time counts only the time awake.
- When the bridge is stopped, its requests go to a new bridge.

## [0.2.0]

### Changed

- The plugin uses the Claude Code that is installed on the Pi's machine. It no longer downloads a copy of its own: an
  installation needs 32 MB instead of 369 MB. A new Claude model works as soon as your Claude Code supports it.

### Added

- An error that says what to do when Claude Code is missing, or older than 2.1.304.

## [0.1.0]

### Added

- Model provider **Claude Subscription** (`svx.claude-sub.provider`), in Global: the Claude models of Pi Roam's Anthropic
  catalog with pi.dev's newer catalog over it (checked every 4 hours, and with Refresh models), on the Claude Code
  login of the Pi's machine.
- A bridge process that runs the Claude Agent SDK for each session, with one Claude Code process per conversation:
  Pi Roam's tools as an MCP server, live tool rounds, resumes from Claude Code's transcripts, synthesized history.
- Claude Code gets each model's context window from the catalog, so a model that Claude Code does not know yet keeps its
  full window, and Pi Roam compacts before Claude Code refuses a request.
- Claude gets long tool results in full. Without a limit from the tool, Claude Code shows it only the start of a result
  over 50,000 characters.
- Later system prompt changes go to Claude Code as reminders, so the prompt cache stays.
- When the bridge goes away (an apply, a crash), Pi Roam sends the request again to a new one.
- The plan usage (5-hour and 7-day limits) in the composer's status row while a conversation runs on one of its
  models, with the reset times in a popover; the same in the provider's Settings.
- A relay that removes the account email from the requests, and a guard that stops a turn that Anthropic charges to
  usage credits.
