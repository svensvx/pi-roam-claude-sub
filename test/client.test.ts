// The worker's side of the bridge: the plain request it makes of Pi Roam's request, the thinking it chooses, and the
// bridge process it runs (a stand-in here, `fixtures/fake-bridge.ts`): pi-ai's events and partial message, costs,
// aborts, a crash, the close, and plan reports.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Model,
	normalizeContext,
	type SystemMessage,
	type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import { Bridge, claudeRequest, thinkingOf } from "../client.ts";
import type { PlanReport } from "../contract.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-bridge.ts", import.meta.url));

/** A Claude model as the provider defines it. */
function claude(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "claude-test",
		name: "Claude Test",
		api: "claude-agent-sdk",
		provider: "claude-sdk",
		baseUrl: "claude-agent-sdk://local",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		compat: { forceAdaptiveThinking: true } as never,
		thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
		...overrides,
	};
}

const TOOL = { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } };
const TOOL_2 = { name: "write", description: "Write a file", parameters: { type: "object", properties: {} } };

function context(said: string, later: SystemMessage[] = []): TranscriptContext {
	const base = normalizeContext({
		systemPrompt: "base prompt",
		tools: [TOOL],
		messages: [{ role: "user", content: "first", timestamp: 1 }],
	});
	return { ...base, messages: [...base.messages, ...later, { role: "user", content: said, timestamp: 3 }] };
}

describe("claudeRequest", () => {
	it("keeps the first system prompt, and turns later prompt changes into updates in their place", () => {
		const later: SystemMessage[] = [
			{ role: "system", content: "", sections: { where: "<where>here</where>" }, timestamp: 2 },
			{ role: "system", content: "", toolsAdded: [TOOL_2], timestamp: 2 },
		];
		const request = claudeRequest(claude(), context("go", later), { maxTokens: 500, cacheRetention: "none" }, "/f");
		assert.equal(request.systemPrompt, "base prompt");
		assert.deepEqual(
			request.messages.map((m) => m.role),
			["user", "system", "user"],
			"a change of the tools alone has no text",
		);
		assert.match((request.messages[1] as { content: string }).content, /^Updated system prompt section "where":/);
		assert.deepEqual(
			request.tools.map((t) => t.name),
			["read", "write"],
			"the tools in effect now",
		);
		assert.equal(request.maxTokens, 500);
		assert.equal(request.contextWindow, 1_000_000);
		assert.equal(request.noCache, true);
		assert.equal(request.folder, "/f");
		assert.equal(claudeRequest(claude(), context("go"), undefined, "/f").maxTokens, 64_000);
	});
});

describe("thinkingOf", () => {
	it("chooses no thinking, an effort or a budget as pi-ai's Anthropic provider does", () => {
		assert.deepEqual(thinkingOf(claude(), undefined), { type: "disabled" });
		assert.deepEqual(thinkingOf(claude(), "high"), { type: "adaptive", effort: "high" });
		assert.deepEqual(thinkingOf(claude(), "max"), { type: "adaptive", effort: "max" });
		assert.deepEqual(thinkingOf(claude(), "minimal"), { type: "adaptive", effort: "low" });
		assert.deepEqual(
			thinkingOf(claude({ thinkingLevelMap: { max: "max" } }), "xhigh"),
			{ type: "adaptive", effort: "high" },
			"a model without xhigh gets high",
		);
		const budgets = claude({ compat: undefined, thinkingLevelMap: undefined });
		assert.deepEqual(thinkingOf(budgets, "low"), { type: "enabled", budgetTokens: 2048 });
		assert.deepEqual(thinkingOf(budgets, "max"), { type: "enabled", budgetTokens: 16_384 });
	});
});

describe("Bridge", () => {
	let bridge: Bridge | undefined;
	const plans: PlanReport[] = [];
	const open = (folder = "/tmp") => {
		bridge = new Bridge({ script: FAKE, args: [], folder: () => folder, onPlan: (plan) => plans.push(plan) });
		return bridge;
	};
	afterEach(() => {
		bridge?.close();
		bridge = undefined;
		plans.length = 0;
	});

	async function collect(stream: AsyncIterable<AssistantMessageEvent> & { result(): Promise<AssistantMessage> }) {
		const events: AssistantMessageEvent[] = [];
		for await (const e of stream) events.push(e);
		return { events, message: await stream.result() };
	}

	it("turns the bridge's events into pi-ai's events over one partial message, with costs", async () => {
		const { events, message } = await collect(open("/work").stream(claude(), context("hi"), { reasoning: "medium" }));
		assert.deepEqual(
			events.map((e) => e.type),
			["start", "text_start", "text_delta", "text_delta", "text_end", "done"],
		);
		const partials = new Set(events.flatMap((e) => ("partial" in e ? [e.partial] : [])));
		assert.equal(partials.size, 1, "every event carries the same partial message");
		const echo = JSON.parse((message.content[0] as { text: string }).text);
		assert.deepEqual(echo, {
			folder: "/work",
			model: "claude-test",
			thinking: { type: "adaptive", effort: "medium" },
			systemPrompt: "base prompt",
			roles: ["user", "user"],
		});
		assert.equal(message.api, "claude-agent-sdk");
		assert.equal(message.provider, "claude-sdk");
		assert.ok(message.usage.cost.total > 0, "the worker computes the cost");
	});

	it("sends an abort to the bridge", async () => {
		const ac = new AbortController();
		const stream = open().stream(claude(), context("hold"), { signal: ac.signal });
		setTimeout(() => ac.abort(), 100);
		const { message } = await collect(stream);
		assert.equal(message.stopReason, "aborted");
	});

	it("fails the requests of a bridge that crashed, with its error output, and starts a new one", async () => {
		const b = open();
		const crashed = await collect(b.stream(claude(), context("crash")));
		assert.equal(crashed.message.stopReason, "error");
		assert.match(
			crashed.message.errorMessage ?? "",
			/connection lost: the Claude Code bridge stopped \(exit 3\)[\s\S]*a crash for the test/,
		);
		const next = await collect(b.stream(claude(), context("hi")));
		assert.equal(next.message.stopReason, "stop");
	});

	// "connection lost" is one of the texts by which pi-ai knows that a request can be sent again.
	it("fails the requests under way when it closes, and every request after, so that Pi sends them again", async () => {
		const b = open();
		const pending = collect(b.stream(claude(), context("hold")));
		await new Promise((resolve) => setTimeout(resolve, 100));
		b.close();
		assert.match((await pending).message.errorMessage ?? "", /connection lost: the plugin was reloaded/);
		const after = await collect(b.stream(claude(), context("hi")));
		assert.match(after.message.errorMessage ?? "", /connection lost: the plugin was reloaded/);
	});

	it("gives the plan reports to its listener", async () => {
		await collect(open().stream(claude(), context("plan")));
		assert.deepEqual(plans, [{ signedIn: true, fiveHour: { used: 0.25 } }]);
	});
});
