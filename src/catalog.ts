// The Claude models this provider offers, from the Anthropic catalog Pi Roam ships (pi-ai's models of
// the built-in `anthropic` provider, loaded from the host so no copy of pi-ai is bundled).

import type { Api, JsonValue, Model } from "@earendil-works/pi-roam/v1";
import type { ModelInfo } from "@earendil-works/pi-roam/v1/providers";
import { loadProvider } from "@earendil-works/pi-roam/v1/server";
import { modelDefinition, modelInfo } from "@earendil-works/pi-roam/v1/server/providers";
import { API, MODEL_BASE_URL, PROVIDER_TYPE } from "../contract.ts";

/** The Claude model definitions by id, and the rows the model provider lists. */
export interface ClaudeCatalog {
	readonly definitions: ReadonlyMap<string, JsonValue>;
	readonly rows: ModelInfo[];
}

let loaded: Promise<ClaudeCatalog> | undefined;

/** The catalog, loaded once (a failed load is tried again on the next call). */
export function claudeCatalog(): Promise<ClaudeCatalog> {
	loaded ??= loadCatalog().catch((error) => {
		loaded = undefined;
		throw error;
	});
	return loaded;
}

async function loadCatalog(): Promise<ClaudeCatalog> {
	const provider = await loadProvider("anthropic");
	const models = provider?.getModels() ?? [];
	const definitions = new Map<string, JsonValue>();
	const rows: ModelInfo[] = [];
	for (const model of models) {
		if (!isChat(model)) continue;
		// Dated aliases are skipped; Claude Code resolves the undated ids itself.
		if (/-\d{8}$/.test(model.id)) continue;
		const definition = claudeDefinition(model);
		definitions.set(model.id, modelDefinition(definition));
		rows.push(modelInfo(definition));
	}
	return { definitions, rows };
}

function isChat(model: Model<Api>): boolean {
	return (model as { type?: string }).type === undefined || (model as { type?: string }).type === "chat";
}

/**
 * A Claude model of Pi Roam's catalog as this provider's model: its limits, prices and thinking
 * levels stay Anthropic's; only the API, provider and address change (Claude Code makes the request).
 */
export function claudeDefinition(model: Model<Api>): Model<Api> {
	return {
		id: model.id,
		name: model.name,
		api: API,
		provider: PROVIDER_TYPE,
		baseUrl: MODEL_BASE_URL,
		reasoning: model.reasoning,
		input: [...model.input],
		cost: { ...model.cost },
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}),
		// No promptCache: Claude Code already writes one-hour cache entries, and Pi Roam's cache
		// warmer (a one-token replay of an earlier request) cannot be expressed through it.
	};
}
