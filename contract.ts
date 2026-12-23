// The Claude Subscription provider kind (`svx.claude-sub.provider`): a model provider whose models run through the Claude Agent
// SDK on the Claude Code login of this machine. The plugin seeds one in Pi, so every session can use its models. The
// worker facet makes the requests; the provider thing shows the login and the plan usage that the workers report.
// Data only: every facet imports this file.

import { bool, nul, num, obj, oneOf, opt, type Static, viewer } from "@earendil-works/pi-roam/v1";
import { ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { messages } from "./messages.ts";
import { claudeSubPlugin } from "./plugin.ts";

/** The provider's name. A provider that a Pi has already keeps its own: the name is a thing's data. */
export const PROVIDER_NAME = "Claude Subscription";

/** The pi-ai provider id of the models. */
export const PROVIDER_TYPE = "claude-sdk" as ProviderTypeId;

/** The API of the models: the plugin's own. Claude Code makes the requests, not pi-ai's HTTP code. */
export const API = "claude-agent-sdk";

/** The address of the models: a placeholder, because Claude Code talks to Anthropic itself. */
export const MODEL_BASE_URL = "claude-agent-sdk://local";

/** The key a request gets: a placeholder that pi-ai needs. Claude Code uses its own login. */
export const LOGIN_KEY = "claude-code-login";

/** One window of the Claude plan's usage limits: the part used (0 to 1), when it resets (epoch ms), its status. */
export const PlanWindow = obj({
	used: num(),
	resetsAt: opt(num()),
	status: opt(oneOf("allowed", "allowed_warning", "rejected")),
});

/** One window of the Claude plan's usage limits (see `PlanWindow`). */
export type PlanWindow = Static<typeof PlanWindow>;

/**
 * What a session's worker knows about the Claude plan: whether Claude Code is signed in (absent: not known), and the
 * 5-hour and 7-day windows of the last answer (absent: not known).
 */
export const PlanReport = obj({
	signedIn: opt(bool()),
	fiveHour: opt(PlanWindow),
	sevenDay: opt(PlanWindow),
});

/** What a session's worker knows about the Claude plan (see `PlanReport`). */
export type PlanReport = Static<typeof PlanReport>;

/** The last plan report and when it came (`at`, epoch ms; 0: no report yet). */
export const PlanState = obj({
	signedIn: opt(bool()),
	fiveHour: opt(PlanWindow),
	sevenDay: opt(PlanWindow),
	at: num(),
});

/** The last plan report and when it came (see `PlanState`). */
export type PlanState = Static<typeof PlanState>;

/**
 * The provider kind, version 1: the interface's members and ticks only. Pi Roam's things store recorded it at that
 * version, and a kind's contract is its version: later versions grow from it with `evolve`.
 */
export const ClaudeSubKindV1 = claudeSubPlugin.thing("provider", {
	implements: ModelProvider,
	version: 1,
	// One in Pi: the Claude Code login is the login of this machine. Turn the plugin off to remove it.
	seed: { name: PROVIDER_NAME, input: {} },
	input: obj({}),
	ticks: {},
});

/**
 * Claude models on the Claude Code login of this machine (a Claude Pro or Max subscription). Pi Roam keeps its own
 * agent loop, tools, prompt and compaction; Claude Code is only the model transport. `plan` is plain: everyone let in
 * sees it. `reportPlan` is for the agents: their worker reports what Claude Code answered.
 */
export const ClaudeSubKind = ClaudeSubKindV1.evolve(
	(e) =>
		e
			.addState("plan", PlanState)
			.addMethod("reportPlan", PlanReport, nul())
			.addTick("report", { label: messages.message("tickReport"), gives: ["reportPlan"] }),
	{ for: { report: "agents" }, atLeast: { report: viewer } },
);
