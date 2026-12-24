// The provider with the installed Claude Code (or the one that PI_CLAUDE_SDK_CLAUDE_PATH names) and a stand-in for
// Anthropic. Claude Code gets a made-up login in a temporary configuration folder, so this needs no account and no
// network, and uses nothing on a plan. It checks what an update of Claude Code can change: what a new process sends of a
// conversation, what a closed one still sends, how its end in the middle of an answer looks, how large a request may
// get, and the text of the reminder that the relay removes.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-roam/v1/worker";
import { AnchorRegistry } from "../bridge/anchors.ts";
import { claudeExecutable, findClaude } from "../bridge/claude.ts";
import { resolveConfig } from "../bridge/config.ts";
import { projectDir } from "../bridge/history.ts";
import type { TurnMessage } from "../bridge/protocol.ts";
import { ClaudeCodeProvider, type Route } from "../bridge/provider.ts";
import { type Relay, startRelay } from "../bridge/relay.ts";

const { executable: chosen } = resolveConfig(process.env);
const skip = chosen === undefined && findClaude(process.env) === undefined && "Claude Code is not installed";

const EMAIL = "person@example.com";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/**
 * The models of the tests, with their context windows. Claude Code sends its own context to newer models as system
 * messages, to older ones as reminders. The last id stands for a model that is newer than this Claude Code.
 */
const MODELS = { "claude-opus-5-6": 1_000_000, "claude-haiku-4-5": 200_000, "claude-opus-99-1": 1_000_000 };
type ModelId = keyof typeof MODELS;

// Nothing of the machine's Claude Code settings or login reaches these processes.
const TEMP = mkdtempSync(join(tmpdir(), "claude-sub-code-"));
for (const name of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC)/.test(name)) delete process.env[name];
process.env.CLAUDE_CONFIG_DIR = join(TEMP, "claude");
process.env.CLAUDE_CODE_OAUTH_TOKEN = "made-up";
mkdirSync(process.env.CLAUDE_CONFIG_DIR);
writeFileSync(
	join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"),
	JSON.stringify({
		hasCompletedOnboarding: true,
		oauthAccount: {
			accountUuid: "00000000-0000-4000-8000-000000000001",
			organizationUuid: "00000000-0000-4000-8000-000000000002",
			emailAddress: EMAIL,
		},
	}),
);

// ---- The stand-in for Anthropic -----------------------------------------------------------------------------------------

type Sent = { readonly role: string; readonly content: unknown };

/** The messages of each request, as Anthropic gets them. */
const requests: Sent[][] = [];
/**
 * The next answers: their tool calls, the size of the request that they report, and whether they stop after their first
 * text. Then: "OK", and 1 token.
 */
const script: { readonly calls?: number; readonly tokens?: number; readonly hold?: boolean }[] = [];
const log: string[] = [];
let toolCalls = 0;
let relay: Relay;

const server = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (chunk: Buffer) => chunks.push(chunk));
	req.on("end", () => {
		if (!/^\/v1\/messages(\?|$)/.test(req.url ?? "")) {
			res.writeHead(404).end();
			return;
		}
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; messages: Sent[] };
		requests.push(body.messages);
		const { calls = 0, tokens = 1, hold = false } = script.shift() ?? {};
		const usage = { input_tokens: tokens, output_tokens: 1 };
		const id = `msg_${requests.length}`;
		const send = (type: string, data: object) =>
			res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
		const block = (index: number, start: object, delta: object) => {
			send("content_block_start", { index, content_block: start });
			send("content_block_delta", { index, delta });
			send("content_block_stop", { index });
		};
		res.writeHead(200, { "content-type": "text/event-stream" });
		send("message_start", {
			message: { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage },
		});
		if (hold) {
			send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
			send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "half" } });
			return;
		}
		if (calls === 0) block(0, { type: "text", text: "" }, { type: "text_delta", text: "OK" });
		for (let i = 0; i < calls; i++) {
			const call = { type: "tool_use", id: `toolu_${++toolCalls}`, name: "mcp__pi__look", input: {} };
			block(i, call, { type: "input_json_delta", partial_json: `{"at":"${toolCalls}"}` });
		}
		send("message_delta", {
			delta: { stop_reason: calls > 0 ? "tool_use" : "end_turn", stop_sequence: null },
			usage,
		});
		send("message_stop", {});
		res.end();
	});
});

before(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	relay = await startRelay({ upstream: `http://127.0.0.1:${port}`, log: (text) => log.push(text) });
});

after(async () => {
	// After a failed test, Claude Code may still run.
	for (const provider of providers) await provider.shutdown();
	await relay.close();
	server.closeAllConnections();
	server.close();
	rmSync(TEMP, { recursive: true, force: true });
});

// ---- Conversations ------------------------------------------------------------------------------------------------------

const providers: ClaudeCodeProvider[] = [];

/** A provider that asks `model` in a new folder named `name`. Another text for its one tool starts another process. */
function start(model: ModelId, name = "folder") {
	const root = join(TEMP, String(providers.length));
	const folder = join(root, name);
	mkdirSync(folder, { recursive: true });
	const provider = new ClaudeCodeProvider({
		anchors: new AnchorRegistry(join(root, "anchors.jsonl")),
		clientApp: "test/0",
		executable: claudeExecutable({ env: process.env, ...(chosen ? { chosen } : {}) }),
		relayUrl: async () => relay.url,
	});
	providers.push(provider);
	const ask = async (messages: TurnMessage[], tool = "Looks."): Promise<AssistantMessage> => {
		const answer = await tryAsk(messages, tool);
		assert.notEqual(answer.stopReason, "error", answer.errorMessage);
		return answer;
	};
	/** As `ask`, for an answer that may be an error. `onText` runs at the first piece of the answer. */
	const tryAsk = async (messages: TurnMessage[], tool = "Looks.", onText?: () => void): Promise<AssistantMessage> => {
		let answer: AssistantMessage | undefined;
		const parameters = { type: "object", properties: { at: { type: "string" } } };
		const request = {
			model,
			maxTokens: 64_000,
			contextWindow: MODELS[model],
			systemPrompt: "You are a test assistant.",
			tools: [{ name: "look", description: tool, parameters }],
			messages,
			thinking: { type: "disabled" as const },
			noCache: false,
			folder,
		};
		await provider.request(request, (event) => {
			if (event.type === "delta") onText?.();
			if (event.type === "done" || event.type === "error") answer = event.message;
		});
		assert.ok(answer !== undefined);
		return answer;
	};
	return { provider, folder, ask, tryAsk };
}

const text = (value: string) => ({ type: "text" as const, text: value });
const user = (content: string): TurnMessage => ({ role: "user", content, timestamp: 1 });
const call = (id: string): ToolCall => ({ type: "toolCall", id, name: "look", arguments: {} });
const callsOf = (message: AssistantMessage) => message.content.filter((c): c is ToolCall => c.type === "toolCall");
const result = (toolCallId: string, content: ToolResultMessage["content"], isError = false): ToolResultMessage => ({
	role: "toolResult",
	toolCallId,
	toolName: "look",
	content,
	isError,
	timestamp: 1,
});
/** An answer that another provider gave. */
const other = (...content: AssistantMessage["content"]): AssistantMessage => ({
	role: "assistant",
	content,
	api: "openai-responses",
	provider: "other",
	model: "other-model",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
	timestamp: 1,
});

// ---- What Anthropic got -------------------------------------------------------------------------------------------------

interface Block {
	readonly type: string;
	readonly text?: string;
	readonly tool_use_id?: string;
	readonly content?: unknown;
}

const blocksOf = (content: unknown): Block[] =>
	typeof content === "string" ? [text(content)] : ((content ?? []) as Block[]);

/** The texts of a request's tool results, by call id, without the reminders that Claude Code puts behind them. */
function resultsOf(messages: readonly Sent[]): Record<string, string> {
	const results = messages.flatMap((m) => blocksOf(m.content)).filter((block) => block.type === "tool_result");
	const ownText = (block: Block) =>
		blocksOf(block.content)
			.map((b) => b.text ?? "")
			.filter((t) => !t.startsWith("<system-reminder>"))
			.join("")
			.trimEnd();
	return Object.fromEntries(results.map((block) => [block.tool_use_id, ownText(block)]));
}

/** The messages as text, without the cache breakpoints: those move with each request. */
const plain = (messages: readonly Sent[]) =>
	messages.map((m) => JSON.stringify([m.role, blocksOf(m.content)]).replace(/,"cache_control":\{[^}]*\}/g, ""));

/** Checks that request `next` starts with all of `earlier`. Else Anthropic's prompt cache does not apply. */
const assertContinues = (next: readonly Sent[], earlier: readonly Sent[]) =>
	assert.deepEqual(plain(next).slice(0, earlier.length), plain(earlier));

for (const model of Object.keys(MODELS) as ModelId[]) {
	describe(`Claude Code with ${model}`, { skip }, () => {
		it("gives a new process the results of open tool calls, after the same conversation", async () => {
			const { provider, ask } = start(model);
			script.push({ calls: 1 }, { calls: 2 });
			const history = [user("look")];
			const first = await ask(history);
			const [one] = callsOf(first);
			history.push(first, result(one!.id, [text("first result")]));
			const second = await ask(history);
			assert.equal(provider.lastRoute, "live");
			const live = requests.at(-1)!;
			const [a, b] = callsOf(second);
			history.push(second, result(a!.id, [text("result a")]), result(b!.id, [text("result b")]));
			await ask(history, "Looks again.");
			assert.equal(provider.lastRoute, "resume");
			const resumed = requests.at(-1)!;
			assert.deepEqual(resultsOf(resumed), {
				[one!.id]: "first result",
				[a!.id]: "result a",
				[b!.id]: "result b",
			});
			assertContinues(resumed, live);
			const added = resumed.slice(live.length).map((m) => m.role);
			assert.deepEqual(added, ["assistant", "user"], "the calls and their results, nothing else");
			await provider.shutdown();
		});

		it("sends long tool results in full", async () => {
			const { provider, ask } = start(model);
			script.push({ calls: 2 });
			const history = [user("look")];
			const first = await ask(history);
			const long = "0123456789".repeat(6_000);
			history.push(first, ...callsOf(first).map((c) => result(c.id, [text(long)])));
			await ask(history);
			const sent = Object.values(resultsOf(requests.at(-1)!));
			assert.deepEqual(
				sent.map((t) => t.length),
				[long.length, long.length],
				sent[0]!.slice(0, 200),
			);
			await provider.shutdown();
		});

		it("sends nothing more once a process that waits for tool results closes", async () => {
			const { provider, ask } = start(model);
			script.push({ calls: 1 });
			await ask([user("look")]);
			const count = requests.length;
			await provider.shutdown();
			assert.equal(requests.length, count);
		});

		it("goes on when Claude Code deleted the transcript", async () => {
			const { provider, folder, ask } = start(model);
			const first = await ask([user("one")]);
			await provider.shutdown();
			rmSync(projectDir(folder), { recursive: true });
			await ask([user("one"), first, user("two")]);
			assert.equal(provider.lastRoute, "synth");
			assert.match(plain(requests.at(-1)!).join(), /one.*OK.*two/);
			await provider.shutdown();
		});

		it("goes on from another provider's history, whatever comes last", async () => {
			const { provider, ask } = start(model);
			const image = { type: "image" as const, data: PNG, mimeType: "image/png" };
			const endings: [TurnMessage[], Record<string, string>][] = [
				[[other(text("hello")), user("go on")], {}],
				[[other(call("t1")), result("t1", [text("found")])], { t1: "found" }],
				[[other(call("t1")), result("t1", [])], { t1: "(no output)" }],
				[[other(call("t1")), result("t1", [text("failed")], true)], { t1: "failed" }],
				[[other(call("t1")), result("t1", [text("seen"), image])], { t1: "seen" }],
				[[other(call("t1")), result("t1", [text("found")]), user("go on")], { t1: "found" }],
			];
			for (const [i, [ending, results]] of endings.entries()) {
				const history = [user("look"), ...ending];
				const answer = await ask(history, `Looks (${i}).`);
				assert.equal(provider.lastRoute, "synth");
				const written = requests.at(-1)!;
				assert.deepEqual(resultsOf(written), results);
				await ask([...history, answer, user("and then?")], `Looks (${i}).`);
				assert.equal(provider.lastRoute, "live");
				assertContinues(requests.at(-1)!, written);
			}
			await provider.shutdown();
		});

		it("sends every request that Pi Roam does not compact first", async () => {
			const { provider, ask } = start(model);
			// Pi Roam compacts at this size. Claude Code refuses a request some way before the window that it assumes.
			script.push({ tokens: MODELS[model] - 16_384 });
			const first = await ask([user("one")]);
			const count = requests.length;
			await ask([user("one"), first, user("two")]);
			assert.equal(requests.length, count + 1);
			await provider.shutdown();
		});
	});
}

/** The Claude Code processes that this test process started. */
function ownProcesses(): number[] {
	return execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" })
		.split("\n")
		.map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
		.filter((m) => m !== null && Number(m[2]) === process.pid && m[3]!.includes("stream-json"))
		.map((m) => Number(m![1]));
}

describe("Claude Code", { skip }, () => {
	const signal = (name: NodeJS.Signals) => () => {
		const pids = ownProcesses();
		assert.equal(pids.length, 1, "the one process of this conversation");
		process.kill(pids[0]!, name);
	};
	const ends: [string, RegExp, (provider: ClaudeCodeProvider) => void][] = [
		["a kill", /\(signal SIGKILL\)/, signal("SIGKILL")],
		["a request to stop", /\((exit code \d+|signal SIGTERM)\)/, signal("SIGTERM")],
		["the idle time", /\(the bridge closed it after 20 min/, (p) => p.sweep(Date.now() + 21 * 60_000)],
	];
	for (const [name, why, end] of ends) {
		it(
			`goes on after ${name} in the middle of an answer, with each tool result once`,
			{ skip: process.platform === "win32" && "no signals" },
			async (t) => {
				const { provider, ask, tryAsk } = start("claude-opus-5-6");
				t.after(() => provider.shutdown());
				script.push({ calls: 2 }, { hold: true });
				const history = [user("look")];
				const first = await ask(history);
				const [a, b] = callsOf(first);
				history.push(first, result(a!.id, [text("result a")]), result(b!.id, [text("result b")]));
				const lost = await tryAsk(history, undefined, () => end(provider));
				assert.equal(lost.stopReason, "error");
				assert.match(lost.errorMessage ?? "", /^claude-sub: connection lost: /);
				assert.match(lost.errorMessage ?? "", why);
				const cut = requests.at(-1)!;
				await ask([...history, lost]);
				const again = requests.at(-1)!;
				// A killed process can lose the end of its transcript: the bridge then writes the history itself.
				const route: Route | undefined = provider.lastRoute;
				if (name !== "a kill") assert.equal(route, "resume");
				if (route === "resume") {
					assert.equal(again.length, cut.length, "the same request once more");
					assertContinues(again, cut.slice(0, -1));
				}
				assert.deepEqual(resultsOf(again), { [a!.id]: "result a", [b!.id]: "result b" });
				const types = again.flatMap((m) => blocksOf(m.content)).map((block) => block.type);
				assert.deepEqual(
					types.filter((type) => type.startsWith("tool_")),
					["tool_use", "tool_use", "tool_result", "tool_result"],
				);
			},
		);
	}

	it("finds its transcripts in a folder with a long name, and in one with accents", async () => {
		const long = Array.from({ length: 5 }, () => "a-folder-with-a-long-name-for-this-test-only").join("/");
		for (const name of [long, "\u00dcbung", "U\u0308bung"]) {
			const { provider, ask } = start("claude-opus-5-6", name);
			// The first transcript is Claude Code's own, in the folder that it names.
			const first = await ask([user("one")]);
			await ask([user("one"), first, user("two")], "Looks again.");
			assert.equal(provider.lastRoute, "resume");
			// The second one is the bridge's.
			await ask([user("one"), other(text("from another provider")), user("two")]);
			assert.equal(provider.lastRoute, "synth");
			assert.match(plain(requests.at(-1)!).join(), /one.*from another provider.*two/);
			await provider.shutdown();
		}
	});

	it("adds the account email to every request, and the relay removes it", () => {
		const relayed = log.filter((line) => line.includes(" POST /v1/messages "));
		assert.equal(relayed.length, requests.length);
		for (const line of relayed) assert.match(line, / removed=1 /);
		for (const messages of requests) assert.ok(!JSON.stringify(messages).includes(EMAIL));
	});
});
