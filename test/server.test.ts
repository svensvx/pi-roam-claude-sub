// The provider kind on the server: the ModelProvider contract cases (`modelProviderCases`), and the
// seeded thing's Claude models from Pi Roam's Anthropic catalog.

import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type InterfaceRef,
	type PiRoamPrincipal,
	until,
} from "@earendil-works/pi-roam/v1";
import type { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import {
	ids,
	type KindServer,
	kindServer,
	type ModelProviderUnderTest,
	modelProviderCases,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { ClaudeSubKind } from "../contract.ts";
import { claudeSubPlugin } from "../plugin.ts";
import claudeServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Starts the kind's server, finds its seeded thing in Pi and gives the kit its parties. */
async function setup(t: TestContext): Promise<ModelProviderUnderTest> {
	const k: KindServer<typeof ClaudeSubKind> = await kindServer(
		{ name: claudeSubPlugin.name, root: ROOT, server: claudeServer },
		ClaudeSubKind,
		context,
	);
	t.after(() => k.close());
	const provider = await k.thingIn(k.pi, "Claude Code");
	const maker = await k.person("Maker");
	await k.role(k.pi, provider, { kind: "person", person: maker.person }, "admin");
	const reader = await k.person("Reader");
	const outsider = await k.person("Outsider");
	await k.role(k.pi, k.pi, { kind: "person", person: outsider.person }, "none");
	// An agent with a role at Pi: its session's worker gets Participant on things at Pi.
	const session = ids.session("s1");
	await k.role(k.pi, k.pi, { kind: "agent", session }, "editor");
	const agent: Extract<PiRoamPrincipal, { kind: "worker" }> = { kind: "worker", session };
	return { host: k.host, Kind: ClaudeSubKind, workspace: k.pi, provider, maker, reader, outsider, agent };
}

modelProviderCases("svx.claude-sub.provider", setup);

describe("svx.claude-sub.provider: its Claude models", () => {
	it("lists Claude models from Pi Roam's Anthropic catalog, undated ids only", async () => {
		const k = await kindServer(
			{ name: claudeSubPlugin.name, root: ROOT, server: claudeServer },
			ClaudeSubKind,
			context,
		);
		try {
			const maker = await k.person("Maker");
			const provider = await k.thingIn(k.pi, "Claude Code");
			const rows = await k.holding(
				{ kind: "person", person: maker.person, name: maker.name },
				k.pi,
				provider,
				(ref, ctx) =>
					until(
						(ref as unknown as InterfaceRef<typeof ModelProvider>).models,
						(list) => list.rows.length > 0,
						within("the models", ctx),
					),
			);
			const names = rows.rows.map(({ model }) => model as string);
			assert.ok(names.includes("claude-opus-5-5"), names.join(", "));
			assert.ok(names.includes("claude-sonnet-5-5"), names.join(", "));
			assert.ok(!names.some((name) => /-\d{8}$/.test(name)), "no dated aliases");
		} finally {
			await k.close();
		}
	});
});
