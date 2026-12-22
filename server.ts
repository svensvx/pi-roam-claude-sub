// The provider kind on the server: its models (from Pi Roam's Anthropic catalog), its request auth
// (none: Claude Code keeps its own login), and its prompt cache settings. No sign-in flow, no live
// catalog: the Claude Code login and the shipped model list are This device's.

import { constant, defineFacet, invalid } from "@earendil-works/pi-roam/v1";
import {
	DEFAULT_PROMPT_CACHE,
	type ModelInfo,
	type ModelsRefreshedAt,
	PromptCache,
} from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, ModelRows, modelRows, setPromptCache } from "@earendil-works/pi-roam/v1/server/providers";
import { ClaudeSubKind, LOGIN_KEY, PROVIDER_TYPE } from "./contract.ts";
import { claudeSubPlugin } from "./plugin.ts";
import { claudeCatalog } from "./src/catalog.ts";

/** The provider's prompt cache settings. */
const PromptCacheValue = claudeSubPlugin.thingValue(ClaudeSubKind, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

/** The provider's models as rows, for its `models` list. */
const ModelRowsLocal = claudeSubPlugin.local("model-rows", { version: 1, params: {}, members: { rows: ModelRows } });

export default defineFacet((host, self) => {
	host.serve(ModelRowsLocal, (_params, object) => {
		const list = object.writable<ModelInfo[]>([]);
		object.open(
			async () => {
				list.set((await claudeCatalog()).rows);
				return null;
			},
			() => {},
		);
		return {
			rows: modelRows(
				object,
				object.derive([list], ([rows]) => rows),
			),
		};
	});
	thingServer(host, ClaudeSubKind, {
		values: [PromptCacheValue],
		implement: ({ thing, self: object }) => {
			const promptCache = PromptCacheValue.at(object, thing);
			return {
				info: constant({
					providerType: PROVIDER_TYPE,
					providerName: "Claude Code",
					method: "oauth" as const,
					status: "signedIn" as const,
					catalog: { kind: "listed" as const },
				}),
				models: object.list("models", object.get(ModelRowsLocal, {}).rows).value,
				authorize: async () => ({ auth: { apiKey: LOGIN_KEY }, source: "Claude Code login" }),
				signInAgain: async () => {
					throw invalid(
						"args",
						"claude-sub: sign in with Claude Code on this machine: run `claude`, then `/login`.",
					);
				},
				modelsRefreshedAt: constant<ModelsRefreshedAt>({ kind: "none" }),
				refreshModels: async () => {
					throw invalid(
						"args",
						"claude-sub: the models come from Pi Roam's Anthropic catalog, so there is no live catalog to refresh.",
					);
				},
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
			};
		},
	});
	self.contribute(ModelDefinitions, [
		{
			kind: ClaudeSubKind.name,
			definition: async (_thing, model) => (await claudeCatalog()).definitions.get(model) ?? undefined,
		},
	]);
});
