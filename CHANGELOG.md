## [0.1.0]

### Added

- First version: Pi Roam port of `pi-claude-sub`.
- Model provider kind `svx.claude-sub.provider`, seeded in Pi as "Claude Code"; Claude models from Pi Roam's Anthropic catalog.
- Worker bridge to a helper process that runs the Claude Agent SDK from the plugin folder (the facet cannot bundle the SDK).
- Ported core: event translation, routing (live / resume / synth / fresh), reminder relay, usage-credit guard, anchors, synthesized history, prompt cache settings.
