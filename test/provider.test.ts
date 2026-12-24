// The provider core with scripted Claude Code processes: the translation of Claude Code's stream into answer events,
// the routes (live, resume, synth, fresh), busy processes, the process pool, processes that end in the middle of an
// answer, and the failures a person can fix.

import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it, type TestContext } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-roam/v1/worker";
import { AnchorRegistry } from "../bridge/anchors.ts";
import { projectDir } from "../bridge/history.ts";
import type { AnswerEvent, ClaudeRequest, TurnMessage } from "../bridge/protocol.ts";
import { ClaudeCodeProvider, type ProviderOptions, USAGE_CREDITS_ERROR } from "../bridge/provider.ts";
import {
	type ClaudeSession,
	childEnv,
	exitOf,
	REFUSAL_MARGIN,
	type SessionEvent,
	type SessionSpec,
} from "../bridge/session.ts";
import type { UserBlock } from "../bridge/transcript.ts";
import { AsyncQueue } from "../bridge/util.ts";

// Every folder of the tests, Claude Code's transcripts included, is in one temp folder, removed at the end.
const TEMP = mkdtempSync(join(tmpdir(), "claude-sub-provider-"));
process.env.CLAUDE_CONFIG_DIR = join(TEMP, "claude");
after(() => rmSync(TEMP, { recursive: true, force: true }));

const SYSTEM = "system prompt";
/** The windows of models that don't have 1M tokens. */
const WINDOWS: Readonly<Record<string, number>> = { "claude-haiku-4-5": 200_000 };
const TOOLS = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }];

// ---- Claude Code's stream ------------------------------------------------------------------------------------------

type Scripted = { text: string } | { tool: string; id: string; args: object };

const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({
	input_tokens: input,
	output_tokens: output,
	cache_read_input_tokens: cacheRead,
	cache_creation_input_tokens: cacheWrite,
});

const ev = (event: object) => ({ type: "stream_event", event, parent_tool_use_id: null, uuid: "e", session_id: "s" });

/** One API response as Claude Code streams it. */
function apiMessage(id: string, blocks: Scripted[], stop: string, u = usage(10, 5, 100, 1)): object[] {
	const out: object[] = [
		ev({ type: "message_start", message: { id, model: "claude-sonnet-5-5", usage: { ...u, output_tokens: 1 } } }),
	];
	blocks.forEach((b, index) => {
		if ("text" in b) {
			out.push(ev({ type: "content_block_start", index, content_block: { type: "text", text: "" } }));
			out.push(ev({ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } }));
		} else {
			out.push(
				ev({
					type: "content_block_start",
					index,
					content_block: { type: "tool_use", id: b.id, name: `mcp__pi__${b.tool}`, input: {} },
				}),
			);
			out.push(
				ev({
					type: "content_block_delta",
					index,
					delta: { type: "input_json_delta", partial_json: JSON.stringify(b.args) },
				}),
			);
		}
		out.push(ev({ type: "content_block_stop", index }));
	});
	out.push(ev({ type: "message_delta", delta: { stop_reason: stop }, usage: u }));
	out.push(ev({ type: "message_stop" }));
	return out;
}

const result = { type: "result", subtype: "success", is_error: false, result: "" };

/** The SDK's frame of a complete API message: it carries the transcript entry's uuid. */
const entry = (messageId: string, uuid: string) => ({
	type: "assistant",
	uuid,
	parent_tool_use_id: null,
	message: { id: messageId, content: [] },
	session_id: "s",
});

/**
 * The end of the process, as `LiveSession` reports it: `exit` names the exit, none for an exit with code 0, which the
 * Agent SDK does not report. `stderr` is what Claude Code wrote before.
 */
const dies = (exit?: string, stderr = "") => ({ type: "dies", exit, stderr });

/** The start of an answer that is not complete. */
const cut = (id: string) => apiMessage(id, [{ text: "half an ans" }], "end_turn").slice(0, 3);

// ---- A scripted Claude Code process ----------------------------------------------------------------------------------

class FakeSession implements ClaudeSession {
	readonly spec: SessionSpec;
	readonly sessionId: string;
	model: string;
	chain: string;
	count: number;
	awaiting = new Set<string>();
	readonly servedByClaude = new Set<string>();
	dead = false;
	busy = false;
	lastUsed = Date.now();
	readonly events = new AsyncQueue<SessionEvent>();
	readonly exited: Promise<void>;
	stderr = "";
	closedFor: string | undefined;
	readonly sent: UserBlock[][] = [];
	readonly delivered: ToolResultMessage[] = [];
	interrupted = false;
	readonly #script: object[][];
	readonly #entries = new Map<string, string>();
	#markExited!: () => void;

	constructor(spec: SessionSpec, chain: string, count: number, script: object[][]) {
		this.spec = spec;
		this.#script = script;
		this.sessionId =
			spec.resume !== undefined && !spec.resume.fork
				? spec.resume.sessionId
				: `fake-${Math.random().toString(36).slice(2)}`;
		this.model = spec.model;
		this.chain = chain;
		this.count = count;
		this.exited = new Promise((resolve) => {
			this.#markExited = resolve;
		});
	}

	#reply(): void {
		for (const e of this.#script.shift() ?? []) {
			const m = e as { type: string; uuid?: string; message?: { id?: string }; exit?: string; stderr?: string };
			if (m.type === "dies") {
				this.stderr = m.stderr ?? "";
				this.end(m.exit);
				return;
			}
			if (m.type === "assistant" && m.message?.id && m.uuid) {
				this.#entries.set(m.message.id, m.uuid);
				// The entry in Claude Code's transcript, where a later request resumes.
				const folder = projectDir(this.spec.folder);
				mkdirSync(folder, { recursive: true });
				appendFileSync(join(folder, `${this.sessionId}.jsonl`), `${JSON.stringify({ uuid: m.uuid })}\n`);
			}
			this.events.push(e as SessionEvent);
		}
	}

	send(content: UserBlock[]): void {
		this.sent.push(content);
		this.#reply();
	}

	deliver(r: ToolResultMessage): void {
		this.delivered.push(r);
		this.awaiting.delete(r.toolCallId);
		if (this.awaiting.size === 0) this.#reply();
	}

	async entryUuid(messageId: string) {
		return this.#entries.get(messageId);
	}

	async setModel(model: string) {
		this.model = model;
	}

	async interrupt() {
		this.interrupted = true;
	}

	close(why?: string): void {
		if (this.dead) return;
		this.closedFor = why;
		this.#end();
	}

	/** The process ends by itself (see `dies`). */
	end(exit?: string): void {
		if (exit !== undefined) this.events.push({ type: "bridge_error", error: `Claude Code process: ${exit}`, exit });
		this.#end();
	}

	#end(): void {
		this.dead = true;
		this.events.close();
		this.#markExited();
	}
}

function harness(
	script: object[][],
	options: Partial<ProviderOptions> & { folder?: string; anchors?: AnchorRegistry } = {},
) {
	const folder = options.folder ?? mkdtempSync(join(TEMP, "folder-"));
	const anchors = options.anchors ?? new AnchorRegistry(join(mkdtempSync(join(TEMP, "anchors-")), "a.jsonl"));
	const created: FakeSession[] = [];
	const signedIn: boolean[] = [];
	const provider = new ClaudeCodeProvider({
		anchors,
		clientApp: "test/0",
		executable: async () => "claude",
		onSignedIn: (value) => signedIn.push(value),
		...options,
		createSession: (spec, chain, count) => {
			const s = new FakeSession(spec, chain, count, script);
			created.push(s);
			return s;
		},
	});
	const call = async (messages: TurnMessage[], signal?: AbortSignal, model = "claude-sonnet-5-5") => {
		const events: AnswerEvent[] = [];
		const request: ClaudeRequest = {
			model,
			maxTokens: 128_000,
			contextWindow: WINDOWS[model] ?? 1_000_000,
			systemPrompt: SYSTEM,
			tools: TOOLS,
			messages,
			thinking: { type: "adaptive", effort: "medium" },
			noCache: false,
			folder,
		};
		await provider.request(request, (e) => events.push(e), signal);
		const end = events.at(-1);
		assert.ok(end?.type === "done" || end?.type === "error", "the answer ends with done or error");
		return { msg: end.message, route: provider.lastRoute, events };
	};
	return { provider, created, call, folder, anchors, signedIn };
}

const user = (text: string): UserMessage => ({ role: "user", content: text, timestamp: 1 });
const toolResult = (id: string, text: string): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "read",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 1,
});
const update = (content: string): TurnMessage => ({ role: "system", content, timestamp: 2 });
const text = (m: AssistantMessage) => m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
const foreign = (
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage => ({
	role: "assistant",
	content,
	api: "openai-responses",
	provider: "openai",
	model: "gpt",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason,
	timestamp: 1,
});
const reply = (id: string) => [...apiMessage(id, [{ text: id }], "end_turn"), result];
const running = (h: ReturnType<typeof harness>) => h.created.filter((s) => !s.dead).length;
const pause = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- Events -----------------------------------------------------------------------------------------------------------

describe("answer events", () => {
	it("reports each piece of text once, as start, block, delta, end and done", async () => {
		const h = harness([
			[...apiMessage("m1", [{ text: "hello" }, { tool: "read", id: "toolu_1", args: { p: 1 } }], "tool_use")],
		]);
		const a = await h.call([user("hi")]);
		assert.deepEqual(
			a.events.map((e) => e.type),
			["start", "block", "delta", "end", "block", "delta", "end", "done"],
		);
		assert.deepEqual(a.events[1], { type: "block", index: 0, block: { type: "text", text: "" } });
		assert.deepEqual(a.events[2], { type: "delta", index: 0, delta: "hello" });
		assert.deepEqual(a.events[6], {
			type: "end",
			index: 1,
			block: { type: "toolCall", id: "toolu_1", name: "read", arguments: { p: 1 } },
		});
	});

	it("starts a retried response's block at the index of the broken one", async () => {
		const broken = apiMessage("m1", [{ text: "garbled" }], "end_turn").slice(0, 3);
		const h = harness([[...broken, ...apiMessage("m1b", [{ text: "clean" }], "end_turn"), result]]);
		const a = await h.call([user("hi")]);
		assert.equal(text(a.msg), "clean");
		const blocks = a.events.filter((e) => e.type === "block");
		assert.deepEqual(
			blocks.map((e) => e.index),
			[0, 0],
			"the retry's block replaces the broken one",
		);
	});
});

// ---- Translation ------------------------------------------------------------------------------------------------------

describe("event translation", () => {
	it("runs a tool loop on one live process", async () => {
		const h = harness([
			apiMessage("m1", [{ tool: "read", id: "toolu_1", args: { path: "a.txt" } }], "tool_use"),
			[...apiMessage("m2", [{ text: "done" }], "end_turn"), result],
		]);
		const history: TurnMessage[] = [user("read a.txt")];
		const a1 = await h.call(history);
		assert.equal(a1.route, "fresh");
		assert.equal(a1.msg.stopReason, "toolUse");
		assert.deepEqual(a1.msg.content, [
			{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a.txt" } },
		]);
		history.push(a1.msg, toolResult("toolu_1", "hello"));
		const a2 = await h.call(history);
		assert.equal(a2.route, "live");
		assert.equal(h.created.length, 1);
		assert.equal(h.created[0]!.delivered[0]!.toolCallId, "toolu_1");
		assert.equal(text(a2.msg), "done");
		assert.equal(a2.msg.stopReason, "stop");
		assert.deepEqual(h.signedIn, [true, true]);
	});

	it("folds Claude Code's own continuation of a turn into one message", async () => {
		const h = harness([
			[
				...apiMessage("m1", [{ text: "part one, " }], "max_tokens", usage(10, 50, 100, 2)),
				...apiMessage("m2", [{ text: "part two" }], "end_turn", usage(3, 20, 120, 4)),
				result,
			],
			[...apiMessage("m3", [{ text: "second answer" }], "end_turn"), result],
		]);
		const history: TurnMessage[] = [user("long answer please")];
		const a1 = await h.call(history);
		assert.equal(text(a1.msg), "part one, part two");
		assert.equal(a1.msg.stopReason, "stop");
		assert.equal(a1.msg.usage.output, 70);
		assert.equal(a1.msg.usage.input, 13);
		assert.equal(a1.msg.usage.cacheRead, 220);
		assert.equal(a1.msg.usage.cacheWrite, 6);
		assert.equal(a1.msg.usage.totalTokens, 3 + 20 + 120 + 4, "the context size of the last response");
		history.push(a1.msg, user("next"));
		const a2 = await h.call(history);
		assert.equal(a2.route, "live");
		assert.equal(text(a2.msg), "second answer", "the next turn gets its own response");
	});

	it("ends at a tool call that follows a continuation", async () => {
		const h = harness([
			[
				...apiMessage("m1", [{ text: "thinking out loud" }], "max_tokens"),
				...apiMessage("m2", [{ tool: "read", id: "toolu_9", args: { path: "b" } }], "tool_use"),
			],
		]);
		const a = await h.call([user("go")]);
		assert.equal(a.msg.stopReason, "toolUse");
		assert.deepEqual(
			a.msg.content.map((c) => c.type),
			["text", "toolCall"],
		);
	});

	it("folds text and usage of every response of a turn (property)", async () => {
		let seed = 7;
		const rand = (n: number) => {
			seed = (seed * 1103515245 + 12345) % 2 ** 31;
			return Math.floor(seed / 65536) % n;
		};
		for (let round = 0; round < 25; round++) {
			const parts = Array.from({ length: 1 + rand(4) }, (_, i) => `p${round}.${i}:${"x".repeat(rand(5))} `);
			const outs = parts.map(() => 1 + rand(100));
			const events = parts.flatMap((p, i) =>
				apiMessage(
					`m${i}`,
					[{ text: p }],
					i === parts.length - 1 ? "end_turn" : "max_tokens",
					usage(1, outs[i]!, 0, 0),
				),
			);
			const h = harness([[...events, result]]);
			const a = await h.call([user("q")]);
			assert.equal(text(a.msg), parts.join(""));
			assert.equal(
				a.msg.usage.output,
				outs.reduce((x, y) => x + y, 0),
			);
		}
	});

	it("reports an error result and closes the process", async () => {
		const h = harness([
			[{ type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"] }],
			[...apiMessage("m2", [{ text: "ok" }], "end_turn"), result],
		]);
		const a = await h.call([user("hi")]);
		assert.equal(a.msg.stopReason, "error");
		assert.match(a.msg.errorMessage ?? "", /boom/);
		assert.equal(h.created[0]!.dead, true);
	});

	it("aborts: interrupts Claude Code, closes the process and does not use it again", async () => {
		const h = harness([
			[ev({ type: "message_start", message: { id: "m1", model: "x", usage: usage(1, 1) } })],
			[...apiMessage("m2", [{ text: "fresh" }], "end_turn"), result],
		]);
		const ac = new AbortController();
		const pending = h.call([user("hi")], ac.signal);
		await pause(20);
		ac.abort();
		const a = await pending;
		assert.equal(a.msg.stopReason, "aborted");
		assert.equal(h.created[0]!.interrupted, true);
		assert.equal(h.created[0]!.dead, true);
		const b = await h.call([user("hi")]);
		assert.equal(h.created.length, 2);
		assert.equal(text(b.msg), "fresh");
	});

	it("refuses a conversation that ends with an answer", async () => {
		const h = harness([]);
		const a = await h.call([user("hi"), foreign([{ type: "text", text: "hey" }], "stop")]);
		assert.equal(a.msg.stopReason, "error");
		assert.equal(h.created.length, 0);
	});
});

// ---- Routes -----------------------------------------------------------------------------------------------------------

describe("routes", () => {
	it("keeps the live process when the prompt changes later: the change goes in as a reminder", async () => {
		const h = harness([reply("m1"), reply("m2")]);
		const a1 = await h.call([user("one")]);
		const a2 = await h.call([
			user("one"),
			a1.msg,
			update('Updated system prompt section "where":\n\nhere'),
			user("two"),
		]);
		assert.equal(a2.route, "live");
		assert.equal(h.created.length, 1);
		assert.deepEqual(h.created[0]!.sent[1], [
			{
				type: "text",
				text: '<system-reminder>\nUpdated system prompt section "where":\n\nhere\n</system-reminder>',
			},
			{ type: "text", text: "two" },
		]);
	});

	it("forks at the uuid streamed with the assistant message", async () => {
		const h = harness([
			[...apiMessage("msg_A", [{ text: "first" }], "end_turn"), entry("msg_A", "uuid-streamed"), result],
		]);
		const a1 = await h.call([user("one")]);
		await h.provider.shutdown();
		const sid = h.created[0]!.sessionId;
		const h2 = harness([reply("msg_B")], { anchors: h.anchors, folder: h.folder });
		const a2 = await h2.call([user("one"), a1.msg, user("two")]);
		assert.equal(a2.route, "resume");
		assert.deepEqual(h2.created[0]!.spec.resume, { sessionId: sid, at: "uuid-streamed", fork: true });
		assert.equal(text(a2.msg), "msg_B");
	});

	it("writes the history anew when Claude Code deleted its transcript", async () => {
		const h = harness([[...apiMessage("msg_A", [{ text: "first" }], "end_turn"), entry("msg_A", "uuid-A"), result]]);
		const a1 = await h.call([user("one")]);
		await h.provider.shutdown();
		rmSync(projectDir(h.folder), { recursive: true });
		const h2 = harness([reply("msg_B")], { anchors: h.anchors, folder: h.folder });
		const a2 = await h2.call([user("one"), a1.msg, user("two")]);
		assert.equal(a2.route, "synth");
		assert.equal(h2.created[0]!.spec.resume?.fork, false);
		assert.deepEqual(h2.created[0]!.sent[0], [{ type: "text", text: "two" }]);
	});

	it("does not resume an anchor of another folder", async () => {
		const h = harness([[...apiMessage("msg_A", [{ text: "first" }], "end_turn"), entry("msg_A", "uuid-A"), result]]);
		const a1 = await h.call([user("one")]);
		await h.provider.shutdown();
		const h2 = harness([reply("msg_B")], { anchors: h.anchors });
		const a2 = await h2.call([user("one"), a1.msg, user("two")]);
		assert.equal(a2.route, "synth");
	});

	it("synthesizes a transcript for history from another provider", async () => {
		const h = harness([reply("m")]);
		const a = await h.call([
			user("hello"),
			foreign([{ type: "text", text: "hi from gpt" }], "stop"),
			user("continue"),
		]);
		assert.equal(a.route, "synth");
		assert.ok(h.created[0]!.spec.resume?.at);
		assert.deepEqual(h.created[0]!.sent[0], [{ type: "text", text: "continue" }]);
	});

	it("synthesizes, instead of resuming past them, another provider's turns after a switch back", async () => {
		const h = harness([[...apiMessage("msg_A", [{ text: "first" }], "end_turn"), entry("msg_A", "uuid-A"), result]]);
		const a1 = await h.call([user("one")]);
		await h.provider.shutdown();
		const h2 = harness([reply("msg_B")], { anchors: h.anchors, folder: h.folder });
		const a2 = await h2.call([
			user("one"),
			a1.msg,
			user("two"),
			foreign([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "x" } }], "toolUse"),
			toolResult("call_1", "x contents"),
			foreign([{ type: "text", text: "x says hi" }], "stop"),
			user("three"),
		]);
		assert.equal(a2.route, "synth", "the anchor before the other provider's turns is not resumed");
		assert.deepEqual(h2.created[0]!.sent[0], [{ type: "text", text: "three" }], "no tool result without its call");
	});

	it("never gives a busy process to a second request", async () => {
		const h = harness([[], reply("b")]);
		const ac = new AbortController();
		const first = h.call([user("same")], ac.signal);
		await pause();
		const second = await h.call([user("same")]);
		assert.equal(h.created.length, 2, "the busy process was not shared");
		assert.equal(text(second.msg), "b");
		ac.abort();
		await first;
	});
});

// ---- Busy processes and the pool ----------------------------------------------------------------------------------------

describe("busy processes", () => {
	it("a resume never closes a process that another request reads", async () => {
		const h = harness([reply("msg_A"), [], reply("msg_C")]);
		const a1 = await h.call([user("one")]);
		const ac = new AbortController();
		const pending = h.call([user("one"), a1.msg, user("two")], ac.signal); // no reply: stays busy
		await pause();
		const b = await h.call([user("one"), a1.msg, user("branch")]);
		assert.equal(h.created[0]!.dead, false, "the busy process lives");
		assert.equal(h.created.length, 2);
		assert.equal(text(b.msg), "msg_C");
		ac.abort();
		await pending;
	});

	it("is busy from the moment it is chosen, also while its model switch waits", async () => {
		const h = harness([reply("m1"), reply("m2"), reply("m3")]);
		const a1 = await h.call([user("one")]);
		let release!: () => void;
		h.created[0]!.setModel = (model: string) =>
			new Promise<void>((resolve) => {
				release = () => {
					h.created[0]!.model = model;
					resolve();
				};
			});
		const history = [user("one"), a1.msg, user("two")];
		const first = h.call(history, undefined, "claude-opus-5-5");
		await pause();
		const second = h.call(history, undefined, "claude-opus-5-5");
		await pause();
		release();
		await Promise.all([first, second]);
		assert.equal(h.created.length, 2, "the second request did not share the process that switched");
	});

	it("starts a new process for a model with another context window: a process keeps the window it started with", async () => {
		const h = harness([reply("m1"), reply("m2"), reply("m3")]);
		const a1 = await h.call([user("one")]);
		const same = await h.call([user("one"), a1.msg, user("two")], undefined, "claude-opus-5-5");
		assert.equal(same.route, "live", "the same window: the process switches its model");
		const history = [user("one"), a1.msg, user("two"), same.msg, user("three")];
		const other = await h.call(history, undefined, "claude-haiku-4-5");
		assert.notEqual(other.route, "live");
		assert.equal(h.created.length, 2);
		assert.equal(h.created[1]!.spec.contextWindow, 200_000);
	});

	it("a failed model switch closes the process instead of leaving it busy", async () => {
		const h = harness([reply("m1"), reply("m2")]);
		const a1 = await h.call([user("one")]);
		h.created[0]!.setModel = async () => {
			throw new Error("switch failed");
		};
		const failed = await h.call([user("one"), a1.msg, user("two")], undefined, "claude-opus-5-5");
		assert.equal(failed.msg.stopReason, "error");
		assert.match(failed.msg.errorMessage ?? "", /switch failed/);
		assert.ok(isRetryableAssistantError(failed.msg), "a new process starts with the model");
		assert.equal(h.created[0]!.dead, true);
		assert.equal(h.created[0]!.busy, false);
		const again = await h.call([user("one"), a1.msg, user("two")]);
		assert.equal(text(again.msg), "m2");
	});

	it("eviction and the idle sweep skip busy processes", async () => {
		const h = harness([[], [], reply("c")], { maxSessions: 1 });
		const ac = new AbortController();
		const a = h.call([user("a")], ac.signal);
		const b = h.call([user("b")], ac.signal);
		await pause();
		assert.equal(h.created.length, 2);
		assert.equal(h.created.filter((s) => s.dead).length, 0, "no process of a request went");
		ac.abort();
		await Promise.all([a, b]);
	});
});

describe("process lifetime", () => {
	it("keeps at most maxSessions processes after many conversations", async () => {
		const h = harness(Array.from({ length: 40 }, (_, i) => reply(`m${i}`)));
		for (let i = 0; i < 40; i++) await h.call([user(`conversation ${i}`)]);
		assert.equal(h.created.length, 40);
		assert.ok(running(h) <= 3, `${running(h)} processes run`);
	});

	it("keeps at most maxSessions processes after parallel requests", async () => {
		const h = harness(Array.from({ length: 30 }, (_, i) => reply(`m${i}`)));
		for (let round = 0; round < 10; round++)
			await Promise.all([0, 1, 2].map((k) => h.call([user(`round ${round} sample ${k}`)])));
		assert.ok(running(h) <= 3, `${running(h)} processes run`);
	});

	it("closes a process whose busy flag outlived its request", async () => {
		const h = harness(Array.from({ length: 10 }, (_, i) => reply(`m${i}`)));
		await h.call([user("stuck")]);
		h.created[0]!.busy = true; // as if a path did not release it
		for (let i = 0; i < 6; i++) await h.call([user(`other ${i}`)]);
		assert.equal(h.created[0]!.dead, true);
		assert.ok(running(h) <= 3, `${running(h)} processes run`);
	});

	it("does not sweep a request's process within the idle time", async () => {
		const h = harness([[]]);
		const ac = new AbortController();
		const pending = h.call([user("silent")], ac.signal);
		await pause();
		h.provider.sweep(Date.now() + 60_000);
		assert.equal(h.created[0]!.dead, false);
		ac.abort();
		await pending;
	});

	it("ends a request whose process stopped answering for longer than the idle time", async () => {
		const h = harness([[]]);
		const pending = h.call([user("silent")]);
		await pause();
		h.provider.sweep(Date.now() + 21 * 60_000);
		const r = await pending;
		assert.equal(r.msg.stopReason, "error");
		assert.match(r.msg.errorMessage ?? "", /the bridge closed it after 20 minutes without an event/);
		assert.ok(isRetryableAssistantError(r.msg));
		assert.equal(running(h), 0);
	});

	/** A provider with one request that Claude Code does not answer, on a mocked clock. Its sweep runs. */
	async function silent(t: TestContext) {
		t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_800_000_000_000 });
		const h = harness([reply("first"), [], reply("again")]);
		await h.call([user("first")]);
		let settled = false;
		const pending = h.call([user("silent")]).finally(() => {
			settled = true;
		});
		await pause();
		return { h, pending, settled: () => settled };
	}

	it("keeps a request's process when the machine slept for longer than the idle time", async (t) => {
		const { h, pending, settled } = await silent(t);
		// A night: the machine wakes up for a moment every 23 minutes. The clock jumps, then the timer runs.
		for (let i = 0; i < 20; i++) {
			t.mock.timers.setTime(Date.now() + 23 * 60_000);
			t.mock.timers.tick(60_000);
			await pause(1);
			if (i === 0) assert.equal(settled(), false, "the first wake");
		}
		// 20 minutes of time awake have passed now, all without an event.
		t.mock.timers.tick(60_000);
		await pause();
		assert.equal(settled(), true, "a process that hangs still ends");
		assert.ok(isRetryableAssistantError((await pending).msg));
		await h.provider.shutdown();
	});

	it("ends a request whose process hangs while the machine is awake", async (t) => {
		const { h, pending, settled } = await silent(t);
		for (let i = 0; i < 20; i++) t.mock.timers.tick(60_000);
		await pause();
		assert.equal(settled(), false, "not before the idle time");
		t.mock.timers.tick(60_000);
		await pause();
		assert.equal(settled(), true);
		assert.match((await pending).msg.errorMessage ?? "", /without an event/);
		await h.provider.shutdown();
	});

	it("closes an idle process that waits for tool results; the next request resumes it", async () => {
		const h = harness([
			[...apiMessage("m1", [{ tool: "read", id: "toolu_1", args: {} }], "tool_use"), entry("m1", "uuid-1")],
			reply("m2"),
		]);
		const a1 = await h.call([user("read")]);
		h.provider.sweep(Date.now() + 21 * 60_000);
		assert.equal(running(h), 0, "the waiting process went");
		const a2 = await h.call([user("read"), a1.msg, toolResult("toolu_1", "data")]);
		assert.equal(a2.route, "resume");
		const sent = h.created[1]!.sent[0]![0] as { type: string; tool_use_id: string };
		assert.equal(sent.type, "tool_result");
		assert.equal(sent.tool_use_id, "toolu_1");
	});

	it("shutdown closes every process", async () => {
		const h = harness(
			Array.from({ length: 5 }, (_, i) => reply(`m${i}`)),
			{ maxSessions: 16 },
		);
		for (let i = 0; i < 5; i++) await h.call([user(`c${i}`)]);
		await h.provider.shutdown();
		assert.equal(running(h), 0);
	});
});

// ---- Processes that end in the middle of an answer ----------------------------------------------------------------------

describe("a process that ends in the middle of an answer", () => {
	const logged = () => {
		const lines: string[] = [];
		return { lines, log: (line: string) => void lines.push(line) };
	};

	for (const [name, exit] of [
		["exits with code 0", undefined],
		["exits with an error code", "exit code 1"],
		["is killed", "signal SIGKILL"],
	] as const) {
		it(`that ${name}: the error says why, and Pi Roam sends the request again`, async () => {
			const { lines, log } = logged();
			const h = harness([[...cut("m1"), dies(exit, "one line\n")], reply("m2")], { log });
			const history: TurnMessage[] = [user("hi")];
			const lost = await h.call(history);
			assert.equal(lost.msg.stopReason, "error");
			assert.equal(
				lost.msg.errorMessage,
				`claude-sub: connection lost: Claude Code stopped in the middle of an answer (${exit ?? "exit code 0"})\none line`,
			);
			assert.ok(isRetryableAssistantError(lost.msg));
			const line = `lost session=${h.created[0]!.sessionId} why=${exit ?? "exit code 0"}`;
			assert.ok(lines.includes(line), lines.join("\n"));
			// Pi Roam keeps the half answer in its history.
			const again = await h.call([...history, lost.msg]);
			assert.equal(text(again.msg), "m2");
			assert.equal(h.created.length, 2);
			assert.deepEqual(h.created[1]!.sent, [[{ type: "text", text: "hi" }]]);
		});
	}

	for (const [route, frames] of [
		["resume", [entry("m1", "uuid-1")]],
		["synth", []],
	] as const) {
		it(`right after the tool results: the next process gets each result once (${route})`, async () => {
			const calls = [
				{ tool: "read", id: "toolu_1", args: { path: "a" } },
				{ tool: "read", id: "toolu_2", args: { path: "b" } },
			];
			const h = harness([
				[...apiMessage("m1", calls, "tool_use"), ...frames],
				[dies("signal SIGKILL")],
				[...cut("m2"), dies("exit code 1")],
				reply("m3"),
			]);
			const history: TurnMessage[] = [user("read a and b")];
			history.push((await h.call(history)).msg, toolResult("toolu_1", "A"), toolResult("toolu_2", "B"));
			const first = await h.call(history);
			assert.equal(first.route, "live");
			assert.equal(h.created[0]!.delivered.length, 2);
			assert.ok(isRetryableAssistantError(first.msg));
			history.push(first.msg);
			// The next process ends too.
			const second = await h.call(history);
			assert.equal(second.route, route);
			assert.ok(isRetryableAssistantError(second.msg));
			history.push(second.msg);
			const third = await h.call(history);
			assert.equal(third.route, route);
			assert.equal(text(third.msg), "m3");
			for (const s of h.created.slice(1)) {
				assert.equal(s.delivered.length, 0);
				assert.deepEqual(
					s.sent.map((blocks) => blocks.map((b) => (b.type === "tool_result" ? b.tool_use_id : b.type))),
					[["toolu_1", "toolu_2"]],
				);
				if (route === "resume")
					assert.deepEqual(s.spec.resume, { sessionId: h.created[0]!.sessionId, at: "uuid-1", fork: true });
			}
		});
	}

	it("says so when the bridge stops", async () => {
		const h = harness([cut("m1")]);
		const pending = h.call([user("hi")]);
		await pause();
		await h.provider.shutdown();
		const { msg } = await pending;
		assert.match(msg.errorMessage ?? "", /connection lost: .*\(the bridge stopped\)$/);
		assert.ok(isRetryableAssistantError(msg));
	});

	it("keeps the abort of a person, also when the process ends at the same time", async () => {
		for (const ending of [dies(), dies("exit code 143")]) {
			const h = harness([cut("m1")]);
			const ac = new AbortController();
			const pending = h.call([user("hi")], ac.signal);
			await pause();
			// The process ends first, and the abort comes before the provider reads that.
			h.created[0]!.end(ending.exit);
			ac.abort();
			const { msg } = await pending;
			assert.equal(msg.stopReason, "aborted");
			assert.equal(h.created[0]!.dead, true);
		}
	});

	it("does not send a failure again that another try does not change", async () => {
		const failure = (error: string) => ({ ...entry("m1", "u"), error });
		const limit = {
			type: "rate_limit_event",
			rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1_900_000_000 },
		};
		const cases: [object[], RegExp][] = [
			[[dies("exit code 1", "Not logged in · Please run /login")], /^Claude Code is not signed in/],
			[[...cut("m1"), failure("authentication_failed"), dies("exit code 1")], /^Claude Code is not signed in/],
			[[...cut("m1"), failure("billing_error"), dies("exit code 1")], /^Claude billing error/],
			[[...cut("m1"), limit, dies()], /^Claude plan usage limit reached \(quota exceeded\)/],
			[[...cut("m1"), failure("model_not_found"), dies("exit code 1")], /exit code 1/],
			[
				[{ type: "bridge_error", error: "Claude Code native binary not found at /claude." }, dies()],
				/^Claude Code native binary not found/,
			],
		];
		for (const [events, expected] of cases) {
			const { msg } = await harness([events]).call([user("hi")]);
			assert.equal(msg.stopReason, "error");
			assert.match(msg.errorMessage ?? "", expected);
			assert.equal(isRetryableAssistantError(msg), false, msg.errorMessage);
		}
	});

	it("reads from the Agent SDK's error how the process ended", () => {
		assert.equal(exitOf("Claude Code process exited with code 143. stderr: x"), "exit code 143");
		assert.equal(exitOf("Claude Code process terminated by signal SIGKILL"), "signal SIGKILL");
		for (const other of [
			"Claude Code native binary not found at /claude.",
			"Failed to spawn Claude Code process: spawn EACCES",
			"Claude Code process ended by the SDK, which refused the session.",
			// A Claude Code that is too old for the Agent SDK ends like this each time.
			"Claude Code process exited with code 1. stderr: error: unknown option '--await-initialize'",
		])
			assert.equal(exitOf(other), undefined, other);
	});
});

// ---- Environment, relay, billing, login ----------------------------------------------------------------------------------

describe("child environment", () => {
	const spec = { maxOutputTokens: 1000, contextWindow: 1_000_000, noCache: false, clientApp: "test/0" };

	it("removes every switch that would move Claude Code off the subscription", () => {
		const env = childEnv(
			{
				PATH: "/bin",
				ANTHROPIC_API_KEY: "k",
				ANTHROPIC_AUTH_TOKEN: "t",
				CLAUDE_CODE_USE_BEDROCK: "1",
				CLAUDE_CODE_USE_VERTEX: "1",
				CLAUDE_CODE_USE_FOUNDRY: "1",
				CLAUDECODE: "1",
			},
			spec,
		);
		for (const k of [
			"ANTHROPIC_API_KEY",
			"ANTHROPIC_AUTH_TOKEN",
			"CLAUDE_CODE_USE_BEDROCK",
			"CLAUDE_CODE_USE_VERTEX",
			"CLAUDE_CODE_USE_FOUNDRY",
			"CLAUDECODE",
		])
			assert.equal(env[k], undefined, k);
		assert.equal(env.PATH, "/bin");
		assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "1000");
		assert.equal(env.CLAUDE_AGENT_SDK_CLIENT_APP, "test/0");
		assert.equal(env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER, "off");
		assert.equal(env.DISABLE_PROMPT_CACHING, undefined);
		assert.equal(childEnv({}, { ...spec, noCache: true }).DISABLE_PROMPT_CACHING, "1");
	});

	it("gives Claude Code the model's window, so that Pi Roam compacts before Claude Code refuses a request", () => {
		// Pi Roam's default `reserveTokens`: it compacts this many tokens before the window.
		const reserve = 16_384;
		for (const contextWindow of [200_000, 1_000_000]) {
			const env = childEnv({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: "5" }, { ...spec, contextWindow });
			const refusesAt = Number(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS) - REFUSAL_MARGIN;
			assert.ok(refusesAt > contextWindow - reserve, `${contextWindow}: ${refusesAt}`);
		}
	});

	it("points Claude Code at the relay when there is one", () => {
		const base = { ANTHROPIC_BASE_URL: "http://proxy" };
		assert.equal(
			childEnv(base, { ...spec, baseUrl: "http://127.0.0.1:9/r" }).ANTHROPIC_BASE_URL,
			"http://127.0.0.1:9/r",
		);
		assert.equal(
			childEnv(base, spec).ANTHROPIC_BASE_URL,
			"http://proxy",
			"without a relay the inherited value stays",
		);
	});
});

describe("relay", () => {
	it("gives new processes the relay's URL", async () => {
		const h = harness([reply("m1")], { relayUrl: async () => "http://127.0.0.1:9/r" });
		await h.call([user("hello")]);
		assert.equal(h.created[0]!.spec.baseUrl, "http://127.0.0.1:9/r");
	});

	it("fails the turn when there is no Claude Code to use, and writes no transcript", async () => {
		const executable = async () => {
			throw new Error("no Claude Code here");
		};
		const h = harness([], { executable });
		const history = [user("one"), foreign([{ type: "text", text: "two" }], "stop"), user("three")];
		const { msg } = await h.call(history);
		assert.equal(msg.stopReason, "error");
		assert.equal(msg.errorMessage, "no Claude Code here");
		assert.equal(h.created.length, 0);
		assert.ok(!existsSync(projectDir(h.folder)));
	});

	it("fails the turn when the relay can't start", async () => {
		const h = harness([], {
			relayUrl: async () => {
				throw new Error("listen EPERM");
			},
		});
		const a = await h.call([user("hello")]);
		assert.equal(a.msg.stopReason, "error");
		assert.match(a.msg.errorMessage ?? "", /EPERM/);
		assert.equal(h.created.length, 0, "no Claude Code process goes around the relay");
	});
});

describe("usage credits and limits", () => {
	const limit = (info: object) => ({
		type: "rate_limit_event",
		rate_limit_info: { status: "allowed", ...info },
		uuid: "u",
		session_id: "s",
	});

	it("stops a turn that Anthropic charges to usage credits", async () => {
		const h = harness([
			[
				limit({ isUsingOverage: true, rateLimitType: "overage" }),
				...apiMessage("m1", [{ text: "charged" }], "end_turn"),
				result,
			],
			reply("ok"),
		]);
		const a = await h.call([user("hello")]);
		assert.equal(a.msg.stopReason, "error");
		assert.equal(a.msg.errorMessage, USAGE_CREDITS_ERROR);
		assert.equal(isRetryableAssistantError(a.msg), false);
		assert.equal(h.created[0]!.interrupted, true);
		assert.equal(h.created[0]!.dead, true);
		const b = await h.call([user("hello")]);
		assert.equal(h.created.length, 2, "the next turn starts a new process");
		assert.equal(text(b.msg), "ok");
	});

	it("lets turns on the plan limits through", async () => {
		const h = harness([
			[
				limit({ isUsingOverage: false, rateLimitType: "five_hour" }),
				...apiMessage("m1", [{ text: "ok" }], "end_turn"),
				result,
			],
		]);
		const a = await h.call([user("hello")]);
		assert.equal(a.msg.stopReason, "stop");
	});

	it("lets usage-credit turns through when allowed", async () => {
		const h = harness(
			[[limit({ isUsingOverage: true }), ...apiMessage("m1", [{ text: "ok" }], "end_turn"), result]],
			{
				allowUsageCredits: true,
			},
		);
		const a = await h.call([user("hello")]);
		assert.equal(a.msg.stopReason, "stop");
	});

	it("names a reached plan limit as a quota, which Pi Roam does not retry", async () => {
		const h = harness([
			[
				limit({ status: "rejected", rateLimitType: "five_hour", resetsAt: 1_900_000_000 }),
				{
					type: "assistant",
					error: "rate_limit",
					uuid: "u",
					parent_tool_use_id: null,
					message: { id: "x", content: [{ type: "text", text: "5-hour limit reached" }] },
					session_id: "s",
				},
			],
		]);
		const a = await h.call([user("hello")]);
		assert.equal(a.msg.stopReason, "error");
		assert.match(a.msg.errorMessage ?? "", /quota exceeded/);
		assert.equal(isRetryableAssistantError(a.msg), false);
		assert.match(a.msg.errorMessage ?? "", /5-hour limit reached/);
	});
});

describe("login", () => {
	it("says how to sign in when Claude Code is not signed in, and reports it", async () => {
		const h = harness([
			[
				{
					type: "assistant",
					error: "authentication_failed",
					uuid: "u",
					parent_tool_use_id: null,
					message: { id: "x", content: [{ type: "text", text: "Invalid API key · Please run /login" }] },
					session_id: "s",
				},
			],
		]);
		const a = await h.call([user("hello")]);
		assert.equal(a.msg.stopReason, "error");
		assert.match(a.msg.errorMessage ?? "", /not signed in.*`claude`.*`\/login`/);
		assert.equal(isRetryableAssistantError(a.msg), false);
		assert.deepEqual(h.signedIn, [false]);
	});
});
