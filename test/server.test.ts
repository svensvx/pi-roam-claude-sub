// The provider kind on the server: the model provider contract (`modelProviderCases`), the Claude models of Pi Roam's
// Anthropic catalog, and the plan reports of the session workers.

import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type PiRoamPrincipal, until } from "@earendil-works/pi-roam/v1";
import {
	ids,
	type KindServer,
	kindServer,
	type ModelProviderUnderTest,
	modelProviderCases,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { claudeDefinition } from "../catalog.ts";
import { ClaudeSubKind, ClaudeSubKindV1, PROVIDER_NAME } from "../contract.ts";
import { claudeSubPlugin } from "../plugin.ts";
import claudeServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** The kind's server with a provider in Pi, and the parties of the contract cases. */
async function provider(t: TestContext) {
	const k: KindServer<typeof ClaudeSubKind> = await kindServer(
		{ name: claudeSubPlugin.name, root: ROOT, server: claudeServer },
		ClaudeSubKind,
		context,
	);
	t.after(() => k.close());
	const thing = await k.thingIn(k.pi, PROVIDER_NAME);
	const maker = await k.person("Maker");
	await k.role(k.pi, thing, { kind: "person", person: maker.person }, "admin");
	const reader = await k.person("Reader");
	const outsider = await k.person("Outsider");
	await k.role(k.pi, k.pi, { kind: "person", person: outsider.person }, "none");
	const session = ids.session("s1");
	await k.role(k.pi, k.pi, { kind: "agent", session }, "editor");
	const agent: Extract<PiRoamPrincipal, { kind: "worker" }> = { kind: "worker", session };
	return { k, thing, maker, reader, outsider, agent };
}

modelProviderCases("svx.claude-sub.provider", async (t): Promise<ModelProviderUnderTest> => {
	const { k, thing, maker, reader, outsider, agent } = await provider(t);
	return { host: k.host, Kind: ClaudeSubKind, workspace: k.pi, provider: thing, maker, reader, outsider, agent };
});

describe("svx.claude-sub.provider", () => {
	it("lists the Claude models of Pi Roam's Anthropic catalog, without dated ids", async (t) => {
		const { k, thing, reader } = await provider(t);
		const list = await k.holding(reader, k.pi, thing, (ref, ctx) =>
			until(ref.models, ({ rows }) => rows.length > 0, within("the models", ctx)),
		);
		const names = list.rows.map(({ model }) => model as string);
		assert.ok(names.includes("claude-opus-5-5"), names.join(", "));
		assert.ok(names.includes("claude-sonnet-5-5"), names.join(", "));
		assert.ok(!names.some((name) => /-\d{8}$/.test(name)), "no dated aliases");
	});

	it("takes a plan report from the agents only, and shows the login in its status", async (t) => {
		const { k, thing, reader, agent } = await provider(t);
		await k.holding(reader, k.pi, thing, async (ref) => assert.equal(ref.reportPlan, undefined));
		await k.holding(agent, k.pi, thing, async (ref, ctx) => {
			await ref.reportPlan!({ signedIn: false }, ctx);
			await until(ref.info, ({ status }) => status === "signInAgain", within("signed out", ctx));
			await ref.reportPlan!({ signedIn: true, fiveHour: { used: 0.42, resetsAt: 1_900_000_000_000 } }, ctx);
			await until(ref.info, ({ status }) => status === "signedIn", within("signed in", ctx));
		});
		const plan = await k.holding(reader, k.pi, thing, (ref, ctx) =>
			until(ref.plan, ({ at }) => at > 0, within("the plan", ctx)),
		);
		assert.equal(plan.signedIn, true);
		assert.deepEqual(plan.fiveHour, { used: 0.42, resetsAt: 1_900_000_000_000 });
	});
});

describe("kind versions", () => {
	it("keeps every recorded version of the kind as it was", () => {
		// A Pi's things store records each version of the kind it served. A changed contract at a recorded version is
		// refused (`contract_mismatch`), and the provider drops out of every session. A change is the next version
		// (`ClaudeSubKind.evolve`); then add its fingerprint here.
		assert.equal(ClaudeSubKind.name, ClaudeSubKindV1.name);
		assert.deepEqual(
			ClaudeSubKind.info.versions.map((v) => [v.contract.version, v.contract.fingerprint]),
			[
				[1, "2826a4f2c688be5f"],
				[2, "ec14ce6ea986f067"],
			],
		);
	});
});

describe("claudeDefinition", () => {
	it("changes only the API, provider and address of a catalog model, and drops its prompt cache tiers", () => {
		const source = {
			id: "claude-sonnet-5-5",
			name: "Claude Sonnet 5.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			thinkingLevelMap: { low: "low", high: "high" },
			compat: { forceAdaptiveThinking: true },
			promptCache: { short: 300, long: 3600 },
			inputLimits: { maxRequestBytes: 1000 },
		} as const;
		const d = claudeDefinition(source as never) as unknown as Record<string, unknown>;
		assert.equal(d.api, "claude-agent-sdk");
		assert.equal(d.provider, "claude-sdk");
		assert.equal(d.baseUrl, "claude-agent-sdk://local");
		assert.equal(d.promptCache, undefined);
		assert.deepEqual(d.compat, { forceAdaptiveThinking: true }, "the thinking mode stays");
		assert.deepEqual(d.inputLimits, { maxRequestBytes: 1000 }, "the image limits stay");
		assert.deepEqual(d.thinkingLevelMap, { low: "low", high: "high" });
	});
});
