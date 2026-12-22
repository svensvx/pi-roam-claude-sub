// pi-ai's `calculateCost` as version 1.10/1.11 computes it. A local copy on purpose: the provider
// runs in the bridge process (`bridge/main.ts`), which has no pi-ai runtime.

import type { AnyModel, ModelCostRates, Usage } from "@earendil-works/pi-roam/v1/worker";

export function calculateCost(model: AnyModel, usage: Usage): Usage["cost"] {
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	const tiers = (model.cost as { tiers?: readonly (ModelCostRates & { inputTokensAbove: number })[] }).tiers ?? [];
	let rates: ModelCostRates = model.cost;
	let matchedThreshold = -1;
	for (const tier of tiers) {
		if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
			rates = tier;
			matchedThreshold = tier.inputTokensAbove;
		}
	}
	// Anthropic charges 2x base input for 1h cache writes.
	const longWrite = usage.cacheWrite1h ?? 0;
	const shortWrite = usage.cacheWrite - longWrite;
	// Image models price image tokens at `imageOutput` and the rest of output at `output`.
	const imageRate = (model.cost as { imageOutput?: number }).imageOutput;
	const imageTokens = imageRate === undefined ? 0 : Math.min(usage.output, usage.imageOutput ?? usage.output);
	usage.cost.input = (rates.input / 1_000_000) * usage.input;
	usage.cost.output = (rates.output * (usage.output - imageTokens) + (imageRate ?? 0) * imageTokens) / 1_000_000;
	usage.cost.cacheRead = (rates.cacheRead / 1_000_000) * usage.cacheRead;
	usage.cost.cacheWrite = (rates.cacheWrite * shortWrite + rates.input * 2 * longWrite) / 1_000_000;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
	usage.cost.totalFromProvider = false;
	return usage.cost;
}
