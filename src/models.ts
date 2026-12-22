// Thinking levels as the Agent SDK takes them. The model definitions (the Claude models the provider
// offers) are built on the server in `catalog.ts`; this file holds what a request needs.

const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/** Agent SDK thinking options, and the effort for adaptive-thinking models. */
export type Thinking =
	| { type: "adaptive"; display: "summarized" }
	| { type: "disabled" }
	| { type: "enabled"; budgetTokens: number; display: "summarized" };

/**
 * Map a pi thinking level to Agent SDK thinking options. pi resolves the level through the
 * model's thinkingLevelMap before it reaches the provider, so the value is already the
 * provider-native effort when the model declares one.
 */
export function thinkingOptions(
	level: string | undefined,
	hasLevelMap: boolean,
): { thinking: Thinking; effort?: "low" | "medium" | "high" | "xhigh" | "max" } {
	if (!level || level === "off") return { thinking: { type: "disabled" } };
	// "summarized" streams readable thinking text, as pi's built-in Anthropic provider asks for.
	// Claude Code's default sends only occasional updates, so pi showed an empty thinking block.
	if (hasLevelMap) {
		const effort = EFFORTS.has(level)
			? (level as "low" | "medium" | "high" | "xhigh" | "max")
			: level === "minimal"
				? "low"
				: "medium";
		return { thinking: { type: "adaptive", display: "summarized" }, effort };
	}
	// Budget-based models (e.g. Haiku 4.5).
	const budgets: Record<string, number> = {
		minimal: 1024,
		low: 4096,
		medium: 10240,
		high: 20480,
		xhigh: 32000,
		max: 48000,
	};
	return { thinking: { type: "enabled", budgetTokens: budgets[level] ?? 10240, display: "summarized" } };
}
