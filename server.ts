// The provider kind on the server: its models (Pi Roam's Anthropic catalog with pi.dev's newer one over it,
// `catalog.ts`), the request auth (a placeholder: Claude Code uses its own login), its prompt cache settings, and the
// plan usage that the session workers report. There is no sign-in flow: the login is the Claude Code login of this
// machine.

import { join } from "node:path";
import {
	defineFacet,
	invalid,
	type JsonValue,
	method,
	obj,
	PluginError,
	reportError,
	unknown,
} from "@earendil-works/pi-roam/v1";
import {
	DEFAULT_PROMPT_CACHE,
	ModelId,
	type ModelProviderInfo,
	ModelsRefreshedAt,
	PromptCache,
	messages as providersMessages,
} from "@earendil-works/pi-roam/v1/providers";
import { ServerRuntime, thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, ModelRows, modelRows, setPromptCache } from "@earendil-works/pi-roam/v1/server/providers";
import { type ClaudeCatalog, LiveCatalog, shippedModels } from "./catalog.ts";
import {
	ClaudeSubKind,
	LOGIN_KEY,
	type PlanState,
	PlanState as PlanStateSchema,
	PROVIDER_NAME,
	PROVIDER_TYPE,
} from "./contract.ts";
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

/**
 * The models now, one object for the server (every provider thing reads it): their rows, when pi.dev was checked last,
 * a model's definition (plain JSON; `null`: none), and a check now. Chord reads an ordered member only through a
 * reference, so it is an object of this plugin.
 */
const CatalogObject = claudeSubPlugin.local("catalog", {
	version: 1,
	params: {},
	members: {
		rows: ModelRows,
		refreshedAt: ModelsRefreshedAt,
		definition: method(obj({ model: ModelId }), unknown()),
		refresh: method(obj({})),
	},
});

/** The catalog's state: the models and when pi.dev was checked last. */
type CatalogState = { readonly catalog: ClaudeCatalog; readonly refreshedAt: ModelsRefreshedAt };

/** Nothing loaded yet. */
const NO_CATALOG: CatalogState = { catalog: { definitions: new Map(), rows: [] }, refreshedAt: { kind: "none" } };

/** The auth of every request. */
const AUTH = { auth: { apiKey: LOGIN_KEY }, source: "Claude Code login" };

/** An abort signal that never fires. */
const NEVER = new AbortController().signal;

export default defineFacet((host, self) => {
	host.serve(CatalogObject, (_params, object) => {
		const runtime = object.registry(ServerRuntime);
		// A test's server has no catalog origin and may have no cache folder: then the shipped models only.
		const { modelCatalogOrigin: origin, cacheDir } = runtime.value;
		const state = object.writable<CatalogState>(NO_CATALOG);
		const live = new LiveCatalog({
			origin,
			file: typeof cacheDir === "string" ? join(cacheDir, "svx.claude-sub", "anthropic.json") : undefined,
			shipped: shippedModels,
			onChange: (catalog, refreshedAt) => state.set({ catalog, refreshedAt }),
			report: (reason) => reportError("claude-sub: the Claude models were not refreshed", reason),
		});
		// Live once the saved catalog is read: no reader sees the shipped models while a saved catalog would change them.
		object.open(
			() => live.load(),
			() => {},
		);
		object.onLive((ctx) => live.run(ctx));
		return {
			rows: modelRows(
				object,
				object.derive([state], ([now]) => now.catalog.rows),
			),
			// A member is a derive: the writable is the object's own.
			refreshedAt: object.derive([state], ([now]) => now.refreshedAt),
			definition: async ({ model }) => state.value.catalog.definitions.get(model) ?? null,
			refresh: async (_args, ctx) => {
				if (origin === null)
					throw invalid("args", "claude-sub: this Pi fetches no model catalogs", {
						message: messages.message("refreshRefused"),
					});
				const outcome = await live.check(ctx.abortSignal ?? NEVER);
				if (outcome.kind === "failed")
					throw new PluginError("svx.claude-sub.refresh-failed", `claude-sub: ${outcome.reason}`, {
						message: providersMessages.message("refreshFailed"),
					});
				return null;
			},
		};
	});
	thingServer(host, ClaudeSubKind, {
		values: [PromptCacheValue, PlanValue],
		implement: ({ thing, self: object }) => {
			const catalog = object.get(CatalogObject, {});
			const promptCache = PromptCacheValue.at(object, thing);
			const plan = PlanValue.at(object, thing);
			return {
				info: object.derive(
					[plan.value],
					([now]): ModelProviderInfo => ({
						providerType: PROVIDER_TYPE,
						providerName: PROVIDER_NAME,
						method: "oauth",
						status: now.signedIn === false ? "signInAgain" : "signedIn",
						catalog: { kind: "listed" },
					}),
				),
				// Read whole: a model list shows every model of its provider.
				models: object.list("models", catalog.rows).value,
				authorize: async () => AUTH,
				signInAgain: async () => {
					throw invalid("args", "claude-sub: Claude Code signs in on this machine (claude, then /login)", {
						message: messages.message("signInRefused"),
					});
				},
				modelsRefreshedAt: object.derive([catalog.refreshedAt], ([at]) => at),
				refreshModels: (_args, ctx) => catalog.refresh({}, ctx),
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
			definition: async (_thing, model, ctx) => {
				const catalog = await ctx.get(CatalogObject, {});
				// The definitions are plain JSON (`modelDefinition` made them so; `unknown` in the schema).
				return ((await catalog.definition({ model }, ctx)) ?? undefined) as JsonValue | undefined;
			},
		},
	]);
});
