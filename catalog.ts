// The Claude models of the provider: Pi Roam's Anthropic catalog (the models of pi-ai's built-in `anthropic`
// provider), each with this plugin's API, provider id and address. Limits, prices, thinking levels and image limits
// stay Anthropic's. Server code.

import type { Api, JsonValue, Model } from "@earendil-works/pi-roam/v1";
import type { ModelInfo } from "@earendil-works/pi-roam/v1/providers";
import { isModelType, loadProvider } from "@earendil-works/pi-roam/v1/server";
import { modelDefinition, modelInfo } from "@earendil-works/pi-roam/v1/server/providers";
import { API, MODEL_BASE_URL, PROVIDER_TYPE } from "./contract.ts";

/** The models as the provider offers them: each definition by model id (plain JSON), and the rows of its list. */
export interface ClaudeCatalog {
	readonly definitions: ReadonlyMap<string, JsonValue>;
	readonly rows: ModelInfo[];
}

let loading: Promise<ClaudeCatalog> | undefined;

/** The catalog, made once. A failed load is tried again at the next call. */
export function claudeCatalog(): Promise<ClaudeCatalog> {
	loading ??= loadCatalog().catch((error: unknown) => {
		loading = undefined;
		throw error;
	});
	return loading;
}

async function loadCatalog(): Promise<ClaudeCatalog> {
	const anthropic = await loadProvider("anthropic");
	if (anthropic === undefined) throw new Error("claude-sub: Pi Roam has no Anthropic catalog");
	const definitions = new Map<string, JsonValue>();
	const rows: ModelInfo[] = [];
	for (const model of anthropic.getModels()) {
		// A dated id is an alias of an undated one. Claude Code resolves the undated ids itself.
		if (!isModelType(model, "chat") || /-\d{8}$/.test(model.id)) continue;
		const definition = claudeDefinition(model);
		definitions.set(definition.id, modelDefinition(definition));
		rows.push(modelInfo(definition));
	}
	return { definitions, rows };
}

/**
 * A model of the Anthropic catalog as a model of this provider. Only the API, provider id and address change. The
 * prompt cache tiers go: Claude Code writes its own one-hour cache entries, and Pi Roam's cache warmer does not apply.
 */
export function claudeDefinition(model: Model<Api>): Model<Api> {
	const { promptCache: _promptCache, headers: _headers, ...rest } = model;
	return { ...rest, api: API, provider: PROVIDER_TYPE, baseUrl: MODEL_BASE_URL };
}
