// The provider kind on a session's worker: the request code of the kind (pi-ai's provider over the bridge, `client.ts`)
// and the plan reports. One bridge process per worker holds the Claude Code processes of the session's conversations;
// it stops with the worker's object.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { BACKGROUND_CONTEXT, contribute, defineFacet, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { createProvider, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import {
	type HeldThing,
	HeldThings,
	type Holding,
	SessionSettings,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { Bridge } from "./client.ts";
import { ClaudeSubKind, LOGIN_KEY, MODEL_BASE_URL, type PlanReport, PROVIDER_NAME, PROVIDER_TYPE } from "./contract.ts";
import { claudeSubPlugin } from "./plugin.ts";

/** The kind's part gives the agent nothing: it only holds the provider thing, for the plan reports. */
const NOTHING = {};

export default defineFacet((host, self) => {
	thingHarness(self, ClaudeSubKind, () => NOTHING);
	// The bridge's script in this plugin's folder: the facet's loader binds `pluginFile` to it.
	const script = pluginFile("bridge/main.ts");
	contribute(host, claudeSubPlugin.id("bridge"), (part) => {
		const runtime = part.registry(WorkerRuntime);
		const settings = part.registry(SessionSettings);
		const held = part.registry(HeldThings);
		const bridge = part.open(
			async () =>
				new Bridge({
					script,
					args: [join(runtime.value.dir, "claude-code-anchors.jsonl")],
					folder: () => claudeCodeFolder(settings.value, held.value),
					onPlan: (plan) => report(plan, held.value),
				}),
			(opened) => opened.close(),
		);
		const provider = createProvider({
			id: PROVIDER_TYPE,
			name: PROVIDER_NAME,
			baseUrl: MODEL_BASE_URL,
			// pi-ai needs a key to count the provider as signed in. Claude Code uses its own login.
			auth: { apiKey: { name: "Claude Code login", resolve: async () => ({ auth: { apiKey: LOGIN_KEY } }) } },
			models: [],
			api: {
				stream: (model, context, options) => bridge.value.stream(model, context, options),
				streamSimple: (model, context, options) => bridge.value.stream(model, context, options),
			},
		});
		part.contribute(ModelProviderCode, [{ kind: ClaudeSubKind.name, load: async () => provider }]);
	});
});

/**
 * Claude Code's working folder: the session's folder when it is on this machine, else the home folder. Claude Code
 * runs no tools there (Pi Roam's tools run through the bridge); the folder names its transcripts and its environment
 * line in the prompt.
 */
function claudeCodeFolder(settings: SessionSettings | undefined | null, holding: Holding | undefined | null): string {
	const location = settings?.known === true ? settings.location : null;
	if (location !== null && onThisDevice(location.machine, holding) && existsSync(location.folder))
		return location.folder;
	return homedir();
}

/** Whether machine `machine` is This device, as the agent holds it. */
function onThisDevice(machine: string, holding: Holding | undefined | null): boolean {
	for (const things of holding?.things.values() ?? [])
		if (things.some((t) => t.thing === machine && t.kind === ThisDevice.name)) return true;
	return false;
}

/** How long a plan report may take. */
const REPORT_MS = 10_000;

/** Reports `plan` to the provider things the agent holds. A report is best effort: a failed one waits for the next. */
function report(plan: PlanReport, holding: Holding | undefined | null): void {
	// The kind's slot holds only things of the kind.
	const things = (holding?.things.get(ClaudeSubKind.name) ?? []) as unknown as readonly HeldThing<
		typeof ClaudeSubKind
	>[];
	for (const { ref } of things) {
		// The `report` tick gives it to the agents; a reference without it reports nothing.
		if (ref.reportPlan === undefined) continue;
		const context = withAbortSignal(AbortSignal.timeout(REPORT_MS), BACKGROUND_CONTEXT);
		ref.reportPlan(plan, context).catch((error: unknown) => console.warn("claude-sub: a plan report failed:", error));
	}
}
