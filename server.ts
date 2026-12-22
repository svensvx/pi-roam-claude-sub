// The provider kind on the server: its models (Pi Roam's Anthropic catalog), the request auth (a placeholder: Claude
// Code uses its own login), its prompt cache settings, and the plan usage that the session workers report. There is no
// sign-in flow and no live catalog: the login and the model list belong to this machine and this Pi Roam version.

import { constant, defineFacet, invalid } from "@earendil-works/pi-roam/v1";
import {
	DEFAULT_PROMPT_CACHE,
	type ModelInfo,
	type ModelProviderInfo,
	type ModelsRefreshedAt,
	PromptCache,
} from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, ModelRows, modelRows, setPromptCache } from "@earendil-works/pi-roam/v1/server/providers";
import { claudeCatalog } from "./catalog.ts";
import { ClaudeSubKind, LOGIN_KEY, type PlanState, PlanState as PlanStateSchema, PROVIDER_TYPE } from "./contract.ts";
import { messages } from "./messages.ts";
import { claudeSubPlugin } from "./plugin.ts";

/** The provider's prompt cache settings, which the interface requires. Claude Code keeps its own cache. */
const PromptCacheValue = claudeSubPlugin.thingValue(ClaudeSubKind, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

/** No plan report yet. */
const NO_PLAN: PlanState = { at: 0 };

/** The last plan report of a session worker, kept across restarts. */
const PlanValue = claudeSubPlugin.thingValue(ClaudeSubKind, "plan", {
	version: 1,
	schema: PlanStateSchema,
	empty: NO_PLAN,
});

/** The models as rows. An object of this plugin serves them: Chord reads an ordered member only through a reference. */
const ModelRowsObject = claudeSubPlugin.local("model-rows", { version: 1, params: {}, members: { rows: ModelRows } });

/** No live catalog: the models change only with Pi Roam's own catalog. */
const NO_REFRESH: ModelsRefreshedAt = { kind: "none" };

/** The auth of every request. */
const AUTH = { auth: { apiKey: LOGIN_KEY }, source: "Claude Code login" };

export default defineFacet((host, self) => {
	host.serve(ModelRowsObject, (_params, object) => {
		const rows = object.writable<ModelInfo[]>([]);
		object.open(
			async () => {
				rows.set((await claudeCatalog()).rows);
			},
			() => {},
		);
		// A member is a derive: the writable is the object's own.
		return {
			rows: modelRows(
				object,
				object.derive([rows], ([now]) => now),
			),
		};
	});
	thingServer(host, ClaudeSubKind, {
		values: [PromptCacheValue, PlanValue],
		implement: ({ thing, self: object }) => {
			const promptCache = PromptCacheValue.at(object, thing);
			const plan = PlanValue.at(object, thing);
			return {
				info: object.derive(
					[plan.value],
					([now]): ModelProviderInfo => ({
						providerType: PROVIDER_TYPE,
						providerName: "Claude Code",
						method: "oauth",
						status: now.signedIn === false ? "signInAgain" : "signedIn",
						catalog: { kind: "listed" },
					}),
				),
				// Read whole: a model list shows every model of its provider.
				models: object.list("models", object.get(ModelRowsObject, {}).rows).value,
				authorize: async () => AUTH,
				signInAgain: async () => {
					throw invalid("args", "claude-sub: Claude Code signs in on this machine (claude, then /login)", {
						message: messages.message("signInRefused"),
					});
				},
				modelsRefreshedAt: constant(NO_REFRESH),
				refreshModels: async () => {
					throw invalid("args", "claude-sub: the models come from Pi Roam's Anthropic catalog", {
						message: messages.message("refreshRefused"),
					});
				},
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
				plan: plan.value,
				reportPlan: async (report, ctx) => {
					await plan.update(() => ({ ...report, at: Date.now() }), ctx);
					return null;
				},
			};
		},
	});
	self.contribute(ModelDefinitions, [
		{
			kind: ClaudeSubKind.name,
			definition: async (_thing, model) => (await claudeCatalog()).definitions.get(model),
		},
	]);
});
