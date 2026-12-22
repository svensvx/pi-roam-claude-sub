// biome-ignore-all lint/suspicious/noExplicitAny: ported tests (SDK frames and Anthropic request blocks are untyped JSON).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type AssistantMessage, type Message, normalizeContext } from "@earendil-works/pi-roam/v1/worker";
import { AnchorRegistry } from "../src/anchors.ts";
import { claudeCatalog, claudeDefinition } from "../src/catalog.ts";
import { synthesizeSession } from "../src/cc-sessions.ts";
import { fingerprint, piToolName, readTranscript, toolUseId, userTurnBlocks } from "../src/convert.ts";
import { thinkingOptions } from "../src/models.ts";
import { formatUsage, parseUsageHeaders } from "../src/usage.ts";
import { AsyncQueue, stableStringify } from "../src/util.ts";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const assistant = (content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
	role: "assistant",
	content,
	api: "claude-agent-sdk",
	provider: "claude-sdk",
	model: "claude-sonnet-5-5",
	usage,
	stopReason: content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
	timestamp: 1,
	...extra,
});
const user = (text: string, timestamp = 1): Message => ({ role: "user", content: text, timestamp });
const tools = [
	{
		name: "read",
		description: "Read a file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
];

describe("readTranscript", () => {
	it("drops failed assistant turns and the tool results answering them", () => {
		const ctx = normalizeContext({
			systemPrompt: "sys",
			tools,
			messages: [
				user("a"),
				assistant([{ type: "toolCall", id: "t1", name: "read", arguments: { path: "x" } }], {
					stopReason: "aborted",
				}),
				{
					role: "toolResult",
					toolCallId: "t1",
					toolName: "read",
					content: [{ type: "text", text: "aborted" }],
					isError: true,
					timestamp: 1,
				},
				user("b"),
			],
		});
		const t = readTranscript(ctx);
		assert.equal(t.systemPrompt, "sys");
		assert.deepEqual(
			t.messages.map((m) => m.role),
			["user", "user"],
		);
		assert.equal(t.chain.length, 3);
	});

	it("chain hashes ignore timestamps and usage but not content", () => {
		const a = readTranscript(normalizeContext({ systemPrompt: "s", messages: [user("hi", 1)] }));
		const b = readTranscript(normalizeContext({ systemPrompt: "s", messages: [user("hi", 999)] }));
		const c = readTranscript(normalizeContext({ systemPrompt: "s", messages: [user("hi!", 1)] }));
		const d = readTranscript(normalizeContext({ systemPrompt: "s2", messages: [user("hi", 1)] }));
		assert.equal(a.chain[1], b.chain[1]);
		assert.notEqual(a.chain[1], c.chain[1]);
		assert.notEqual(a.chain[1], d.chain[1]);
	});

	it("fingerprints tool arguments independently of key order", () => {
		const x = assistant([{ type: "toolCall", id: "t", name: "read", arguments: { a: 1, b: { c: 2, d: 3 } } }]);
		const y = assistant([{ type: "toolCall", id: "t", name: "read", arguments: { b: { d: 3, c: 2 }, a: 1 } }]);
		assert.equal(fingerprint(x), fingerprint(y));
		assert.equal(stableStringify({ b: 1, a: [2, { d: 1, c: 0 }] }), '{"a":[2,{"c":0,"d":1}],"b":1}');
	});
});

describe("conversion", () => {
	it("puts tool results first and keeps user text and images", () => {
		const blocks = userTurnBlocks([
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
				],
				timestamp: 1,
			},
			{ role: "toolResult", toolCallId: "call|1", toolName: "read", content: [], isError: true, timestamp: 1 },
		]);
		assert.equal(blocks[0].type, "tool_result");
		assert.equal(blocks[0].is_error, true);
		assert.match(blocks[0].tool_use_id, /^[a-zA-Z0-9_-]+$/);
		assert.deepEqual(blocks[0].content, [{ type: "text", text: "(no output)" }]);
		assert.equal(blocks[1].text, "look");
		assert.equal(blocks[2].source.media_type, "image/png");
	});

	it("sanitizes foreign tool ids deterministically and keeps Anthropic ids", () => {
		assert.equal(toolUseId("toolu_01AbC"), "toolu_01AbC");
		assert.equal(toolUseId("call_1|fc_2"), toolUseId("call_1|fc_2"));
		assert.match(toolUseId("call_1|fc_2"), /^toolu_x[0-9a-f]{24}$/);
		assert.equal(piToolName("mcp__pi__bash"), "bash");
		assert.equal(piToolName("Bash"), "Bash");
	});
});

describe("synthesizeSession", () => {
	it("writes a parent-linked Claude Code transcript ending at the last assistant message", () => {
		process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "ccdir-"));
		const cwd = mkdtempSync(join(tmpdir(), "cwd-"));
		const { sessionId, at } = synthesizeSession(cwd, "claude-sonnet-5-5", [
			user("q"),
			assistant([
				{ type: "thinking", thinking: "hmm", thinkingSignature: "sig" },
				{ type: "toolCall", id: "call|x", name: "read", arguments: { path: "a" } },
			]),
			{
				role: "toolResult",
				toolCallId: "call|x",
				toolName: "read",
				content: [{ type: "text", text: "data" }],
				isError: false,
				timestamp: 1,
			},
			assistant([{ type: "text", text: "done" }], { api: "openai-responses", provider: "openai", model: "gpt" }),
		]);
		const dir = readdirOne(join(process.env.CLAUDE_CONFIG_DIR, "projects"));
		const lines = readFileSync(join(dir, `${sessionId}.jsonl`), "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		delete process.env.CLAUDE_CONFIG_DIR;
		assert.deepEqual(
			lines.map((l) => l.type),
			["user", "assistant", "user", "assistant"],
		);
		assert.equal(lines[0].parentUuid, null);
		for (let i = 1; i < lines.length; i++) assert.equal(lines[i].parentUuid, lines[i - 1].uuid);
		assert.equal(at, lines[3].uuid);
		const toolUse = lines[1].message.content.find((c: any) => c.type === "tool_use");
		assert.equal(toolUse.name, "mcp__pi__read");
		assert.equal(lines[2].message.content[0].tool_use_id, toolUse.id);
		// Thinking from an earlier turn is not replayed (signature checks only apply to the current tool loop).
		assert.ok(
			lines[1].message.content.some((c: any) => c.type === "thinking"),
			"thinking in the trailing tool loop is kept",
		);
	});
});

describe("AnchorRegistry", () => {
	it("persists anchors across instances", () => {
		const file = join(mkdtempSync(join(tmpdir(), "anch-")), "a.jsonl");
		new AnchorRegistry(file).put("k1", { sessionId: "s", messageId: "m", cwd: "/x", entryUuid: "u" });
		assert.deepEqual(new AnchorRegistry(file).get("k1"), {
			sessionId: "s",
			messageId: "m",
			cwd: "/x",
			entryUuid: "u",
		});
		assert.equal(new AnchorRegistry(file).get("nope"), undefined);
	});
	it("skips anchors from before 0.2.4, which have no entry uuid", () => {
		const file = join(mkdtempSync(join(tmpdir(), "anch-")), "a.jsonl");
		writeFileSync(
			file,
			`${JSON.stringify({ k: "old", s: "s", m: "m", c: "/x" })}\n${JSON.stringify({ k: "new", s: "s", m: "m", c: "/x", u: "u" })}\n`,
		);
		const r = new AnchorRegistry(file);
		assert.equal(r.get("old"), undefined);
		assert.equal(r.get("new")?.entryUuid, "u");
	});
});

describe("models", () => {
	it("builds the catalog from Pi Roam's Anthropic models, undated ids only", async () => {
		const catalog = await claudeCatalog();
		assert.ok(catalog.rows.length > 0, "some models");
		const ids = catalog.rows.map(({ model }) => model as string);
		assert.ok(ids.includes("claude-sonnet-5-5"));
		assert.ok(ids.includes("claude-opus-5-5"));
		assert.ok(!ids.some((id) => /-\d{8}$/.test(id)));
		const definition = catalog.definitions.get("claude-opus-5-5") as {
			api: string;
			provider: string;
			reasoning: boolean;
		};
		assert.equal(definition.api, "claude-agent-sdk");
		assert.equal(definition.provider, "claude-sdk");
		assert.equal(definition.reasoning, true);
	});
	it("changes only the API, provider and address of a catalog model", () => {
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
			type: "chat",
		};
		const d = claudeDefinition(source as never);
		assert.equal(d.api, "claude-agent-sdk");
		assert.equal(d.provider, "claude-sdk");
		assert.equal(d.baseUrl, "claude-agent-sdk://local");
		assert.equal(d.contextWindow, 1_000_000);
		assert.deepEqual(d.thinkingLevelMap, { low: "low", high: "high" });
		assert.equal((d as unknown as Record<string, unknown>).compat, undefined);
		assert.equal((d as unknown as Record<string, unknown>).promptCache, undefined);
	});
	it("maps thinking levels", () => {
		assert.deepEqual(thinkingOptions("high", true), {
			thinking: { type: "adaptive", display: "summarized" },
			effort: "high",
		});
		assert.deepEqual(thinkingOptions(undefined, true), { thinking: { type: "disabled" } });
		assert.deepEqual(thinkingOptions("low", false), {
			thinking: { type: "enabled", budgetTokens: 4096, display: "summarized" },
		});
	});
});

describe("packaging", () => {
	it("uses only the host packages Pi Roam gives a worker: no direct pi-ai or pi coding agent import", () => {
		const dir = join(import.meta.dirname ?? ".", "..", "src");
		for (const f of readdirSync(dir)) {
			const text = readFileSync(join(dir, f), "utf8");
			assert.doesNotMatch(text, /from "@earendil-works\/pi-ai/, f);
			assert.doesNotMatch(text, /from "@earendil-works\/pi-coding-agent/, f);
		}
	});
});

describe("plan usage", () => {
	// The headers of a real Max-plan response (2026-11-25), shortened.
	const headers = {
		"anthropic-ratelimit-unified-status": "allowed",
		"anthropic-ratelimit-unified-5h-status": "allowed",
		"anthropic-ratelimit-unified-5h-utilization": "0.12",
		"anthropic-ratelimit-unified-5h-reset": "1795615200",
		"anthropic-ratelimit-unified-7d-status": "allowed",
		"anthropic-ratelimit-unified-7d-utilization": "0.31",
		"anthropic-ratelimit-unified-7d-reset": "1796054400",
	};
	const local = (ms: number) => {
		const d = new Date(ms);
		return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	};

	it("reads the 5-hour and 7-day windows", () => {
		assert.deepEqual(parseUsageHeaders(headers), {
			fiveHour: { utilization: 0.12, resetsAt: 1795615200_000, status: "allowed" },
			sevenDay: { utilization: 0.31, resetsAt: 1796054400_000, status: "allowed" },
		});
		assert.equal(
			parseUsageHeaders({ "anthropic-ratelimit-unified-status": "allowed" }),
			undefined,
			"no window, no usage",
		);
		assert.equal(parseUsageHeaders({}), undefined);
	});

	it("formats the footer text in local time", () => {
		const now = 1795615200_000 - 2 * 3600_000;
		const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(1796054400_000).getDay()];
		assert.deepEqual(formatUsage(parseUsageHeaders(headers)!, now), {
			text: `5h 12% ↻${local(1795615200_000)} · 7d 31% ↻${day}`,
			level: "ok",
		});
	});

	it("warns at 80% and at a warning status, and shows an error at 95% or a rejection", () => {
		const at = (u: number, status = "allowed") => formatUsage({ fiveHour: { utilization: u, status } }).level;
		assert.equal(at(0.79), "ok");
		assert.equal(at(0.8), "warning");
		assert.equal(at(0.1, "allowed_warning"), "warning");
		assert.equal(at(0.95), "error");
		assert.equal(at(0.1, "rejected"), "error");
		assert.equal(
			formatUsage({ fiveHour: { utilization: 0.96 }, sevenDay: { utilization: 0.85 } }).level,
			"error",
			"the fullest window wins",
		);
	});

	it("shows a dash for a window that has reset since the response", () => {
		const u = parseUsageHeaders(headers)!;
		assert.match(formatUsage(u, 1795615200_000 + 1).text, /^5h – · 7d 31% /);
	});
});

describe("AsyncQueue", () => {
	it("delivers in order, supports abort and close", async () => {
		const q = new AsyncQueue<number>();
		q.push(1);
		const p = q.next();
		assert.equal(await p, 1);
		const ac = new AbortController();
		const waiting = q.next(ac.signal);
		ac.abort();
		await assert.rejects(waiting);
		q.push(2);
		q.close();
		assert.equal(await q.next(), 2);
		assert.equal(await q.next(), undefined);
	});
});

import { readdirSync } from "node:fs";

function readdirOne(dir: string): string {
	return join(dir, readdirSync(dir)[0]);
}
