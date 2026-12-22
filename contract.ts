// The Claude subscription provider kind (`svx.claude-sub.provider`): a model provider that runs
// Claude models through the Claude Agent SDK on the local Claude Code login. One seeded thing in Pi,
// so every session can use its models; the plugin's worker code makes the requests.

import { obj } from "@earendil-works/pi-roam/v1";
import { ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { claudeSubPlugin } from "./plugin.ts";

/** The pi-ai provider id of its models (made here, the provider kind's own). */
export const PROVIDER_TYPE = "claude-sdk" as ProviderTypeId;

/** The API of its models: one of its own; Claude Code makes the requests, not pi-ai's HTTP code. */
export const API = "claude-agent-sdk";

/** Its models' placeholder address: Claude Code talks to Anthropic itself. */
export const MODEL_BASE_URL = "claude-agent-sdk://local";

/** The non-empty key pi-ai needs to treat the provider as configured; Claude Code authenticates itself. */
export const LOGIN_KEY = "claude-code-login";

/**
 * Claude models through the Claude Agent SDK, authenticated by the local Claude Code login (Pro/Max
 * subscription). Pi Roam keeps its own agent loop, tools, prompt and compaction; Claude Code serves
 * only as the authenticated model transport.
 */
export const ClaudeSubKind = claudeSubPlugin.thing("provider", {
	implements: ModelProvider,
	version: 1,
	// One in Pi: the login and the Claude Code executable are This device's. People rename it; nobody
	// removes or moves it (turn the plugin off to remove it).
	seed: { name: "Claude Code", input: {} },
	input: obj({}),
	// None of its own: the interface's Read, Use and Manage.
	ticks: {},
});
