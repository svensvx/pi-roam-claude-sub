// biome-ignore-all lint/suspicious/noExplicitAny: test options are passed as loose pi-ai stream options.
// The worker's bridge: a child process answers each request over Node's IPC channel, its events go
// into a host AssistantMessageEventStream. Driven by a fake bridge script that echoes the request.

import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { type Bridge, createBridge } from "../src/bridge.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-bridge.ts", import.meta.url));
const model = {
	id: "claude-test",
	name: "Claude Test",
	api: "claude-agent-sdk",
	provider: "claude-sdk",
	baseUrl: "claude-agent-sdk://local",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 1000,
} as unknown as Model<any>;
const context = {
	messages: [{ role: "user", content: "hi", timestamp: 1 }],
} as unknown as TranscriptContext;

let bridge: Bridge | undefined;
afterEach(() => {
	bridge?.close();
	bridge = undefined;
});

it("forwards the request's options and session folder, and returns the stream's result", async () => {
	bridge = createBridge(FAKE, { cwd: () => "/tmp/session-folder" });
	const stream = bridge.provider.streamSimple(model, context, { reasoning: "high" } as any);
	const types: string[] = [];
	for await (const event of stream) types.push(event.type);
	const message = (await stream.result()) as AssistantMessage;
	assert.equal(message.stopReason, "stop");
	assert.deepEqual(types, ["start", "done"]);
	const echo = JSON.parse((message.content[0] as { text: string }).text) as {
		cwd: string;
		reasoning: string;
		firstRole: string;
	};
	assert.equal(echo.cwd, "/tmp/session-folder");
	assert.equal(echo.reasoning, "high");
	assert.equal(echo.firstRole, "user");
});

it("aborts a request in the bridge when its signal fires", async () => {
	bridge = createBridge(FAKE, { cwd: () => undefined });
	const controller = new AbortController();
	const stream = bridge.provider.streamSimple(model, context, {
		reasoning: "hold",
		signal: controller.signal,
	} as any);
	// Let the bridge deliver the request, then abort it.
	await new Promise((resolve) => setTimeout(resolve, 100));
	controller.abort();
	const message = (await stream.result()) as AssistantMessage;
	assert.equal(message.stopReason, "aborted");
	assert.equal(message.errorMessage, "Request was aborted");
});

it("answers a cache-warming replay (maxTokens 1) without a helper", async () => {
	bridge = createBridge(FAKE, { cwd: () => undefined });
	const stream = bridge.provider.streamSimple(model, context, { maxTokens: 1 } as any);
	const message = (await stream.result()) as AssistantMessage;
	assert.equal(message.stopReason, "length");
	assert.deepEqual(message.content, []);
});

it("fails pending streams when the bridge closes", async () => {
	bridge = createBridge(FAKE, { cwd: () => undefined });
	const stream = bridge.provider.streamSimple(model, context, { reasoning: "hold" } as any);
	bridge.close();
	const message = (await stream.result()) as AssistantMessage;
	assert.equal(message.stopReason, "error");
	assert.equal(message.errorMessage, "Claude bridge is closed");
});
