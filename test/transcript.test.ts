// The bridge's conversation handling: the transcript and its hashes, the conversion to Anthropic blocks, history
// written as a Claude Code transcript, and the anchor file.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-roam/v1/worker";
import { AnchorRegistry } from "../bridge/anchors.ts";
import { synthesizeSession } from "../bridge/history.ts";
import type { ClaudeRequest, TurnMessage } from "../bridge/protocol.ts";
import {
	assistantBlocks,
	fingerprint,
	piToolName,
	readTranscript,
	toolUseId,
	userTurnBlocks,
} from "../bridge/transcript.ts";
import { stableStringify } from "../bridge/util.ts";

/** Every folder of the tests, removed at the end. */
const TEMP = mkdtempSync(join(tmpdir(), "claude-sub-transcript-"));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "claude-agent-sdk",
		provider: "claude-sdk",
		model: "claude-sonnet-5-5",
		usage,
		stopReason: content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
		timestamp: 1,
		...extra,
	};
}

const user = (text: string, timestamp = 1): UserMessage => ({ role: "user", content: text, timestamp });

const result = (id: string, text: string, isError = false): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "read",
	content: [{ type: "text", text }],
	isError,
	timestamp: 1,
});

function request(messages: TurnMessage[], systemPrompt = "sys"): ClaudeRequest {
	return {
		model: "claude-sonnet-5-5",
		maxTokens: 1000,
		contextWindow: 200_000,
		systemPrompt,
		tools: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }],
		messages,
		thinking: { type: "disabled" },
		noCache: false,
		folder: "/tmp",
	};
}

describe("readTranscript", () => {
	it("drops failed assistant turns and the tool results that answer them", () => {
		const t = readTranscript(
			request([
				user("a"),
				assistant([{ type: "toolCall", id: "t1", name: "read", arguments: { path: "x" } }], {
					stopReason: "aborted",
				}),
				result("t1", "aborted", true),
				user("b"),
			]),
		);
		assert.deepEqual(
			t.messages.map((m) => m.role),
			["user", "user"],
		);
		assert.equal(t.chain.length, 3);
	});

	it("hashes the content of the conversation, not its timestamps", () => {
		const chain = (prompt: string, text: string, timestamp: number) =>
			readTranscript(request([user(text, timestamp)], prompt)).chain[1];
		assert.equal(chain("s", "hi", 1), chain("s", "hi", 999));
		assert.notEqual(chain("s", "hi", 1), chain("s", "hi!", 1));
		assert.notEqual(chain("s", "hi", 1), chain("s2", "hi", 1));
	});

	it("hashes tool arguments whatever their key order", () => {
		const x = assistant([{ type: "toolCall", id: "t", name: "read", arguments: { a: 1, b: { c: 2, d: 3 } } }]);
		const y = assistant([{ type: "toolCall", id: "t", name: "read", arguments: { b: { d: 3, c: 2 }, a: 1 } }]);
		assert.equal(fingerprint(x), fingerprint(y));
		assert.equal(stableStringify({ b: 1, a: [2, { d: 1, c: 0 }] }), '{"a":[2,{"c":0,"d":1}],"b":1}');
	});

	it("hashes a prompt update by its text", () => {
		const update = (content: string): TurnMessage => ({ role: "system", content, timestamp: 1 });
		assert.equal(fingerprint(update("a")), fingerprint({ ...update("a"), timestamp: 2 } as TurnMessage));
		assert.notEqual(fingerprint(update("a")), fingerprint(update("b")));
	});
});

describe("conversion", () => {
	it("puts the tool results first, then the user content and the prompt updates in order", () => {
		const blocks = userTurnBlocks([
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
				],
				timestamp: 1,
			},
			{ role: "system", content: 'Updated system prompt section "where":\n\nhere', timestamp: 1 },
			{ ...result("call|1", ""), content: [], isError: true },
		]);
		assert.deepEqual(
			blocks.map((b) => b.type),
			["tool_result", "text", "image", "text"],
		);
		const toolResult = blocks[0] as { tool_use_id: string; is_error: boolean; content: unknown };
		assert.equal(toolResult.is_error, true);
		assert.match(toolResult.tool_use_id, /^[a-zA-Z0-9_-]+$/);
		assert.deepEqual(toolResult.content, [{ type: "text", text: "(no output)" }]);
		assert.deepEqual(blocks[3], {
			type: "text",
			text: '<system-reminder>\nUpdated system prompt section "where":\n\nhere\n</system-reminder>',
		});
	});

	it("gives another provider's tool ids a stable Anthropic id, and keeps Anthropic's ids", () => {
		assert.equal(toolUseId("toolu_01AbC"), "toolu_01AbC");
		assert.equal(toolUseId("call_1|fc_2"), toolUseId("call_1|fc_2"));
		assert.match(toolUseId("call_1|fc_2"), /^toolu_x[0-9a-f]{24}$/);
		assert.equal(piToolName("mcp__pi__bash"), "bash");
		assert.equal(piToolName("Bash"), "Bash");
	});

	it("keeps thinking in a transcript only when asked, and names the tools as the MCP server does", () => {
		const m = assistant([
			{ type: "thinking", thinking: "hmm", thinkingSignature: "sig" },
			{ type: "text", text: "" },
			{ type: "toolCall", id: "call|x", name: "read", arguments: { path: "a" } },
		]);
		assert.deepEqual(
			assistantBlocks(m, false).map((b) => b.type),
			["tool_use"],
		);
		const kept = assistantBlocks(m, true);
		assert.deepEqual(kept[0], { type: "thinking", thinking: "hmm", signature: "sig" });
		assert.equal((kept[1] as { name: string }).name, "mcp__pi__read");
	});
});

describe("synthesizeSession", () => {
	it("writes a linked Claude Code transcript that ends at the last assistant message", () => {
		const config = mkdtempSync(join(TEMP, "claude-config-"));
		const before = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = config;
		try {
			const folder = mkdtempSync(join(TEMP, "folder-"));
			const { sessionId, at } = synthesizeSession(folder, "claude-sonnet-5-5", [
				user("q"),
				assistant([
					{ type: "thinking", thinking: "hmm", thinkingSignature: "sig" },
					{ type: "toolCall", id: "call|x", name: "read", arguments: { path: "a" } },
				]),
				result("call|x", "data"),
				{ role: "system", content: 'Updated system prompt section "where":\n\nthere', timestamp: 1 },
				assistant([{ type: "text", text: "done" }], { api: "openai-responses", provider: "openai", model: "gpt" }),
			]);
			const projects = join(config, "projects");
			const dir = join(projects, readdirSync(projects)[0]!);
			const lines = readFileSync(join(dir, `${sessionId}.jsonl`), "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			assert.deepEqual(
				lines.map((l) => l.type),
				["user", "assistant", "user", "assistant"],
			);
			assert.equal(lines[0].parentUuid, null);
			for (let i = 1; i < lines.length; i++) assert.equal(lines[i].parentUuid, lines[i - 1].uuid);
			assert.equal(at, lines[3].uuid);
			const toolUse = lines[1].message.content.find((c: { type: string }) => c.type === "tool_use");
			assert.equal(toolUse.name, "mcp__pi__read");
			assert.equal(lines[2].message.content[0].tool_use_id, toolUse.id);
			assert.match(lines[2].message.content[1].text, /^<system-reminder>\nUpdated system prompt section/);
			assert.ok(
				lines[1].message.content.some((c: { type: string }) => c.type === "thinking"),
				"thinking in the current tool loop stays",
			);
		} finally {
			if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = before;
		}
	});
});

describe("AnchorRegistry", () => {
	it("keeps anchors across instances, and skips lines it can't read", () => {
		const file = join(mkdtempSync(join(TEMP, "anchors-")), "deep", "a.jsonl");
		const anchor = { sessionId: "s", messageId: "m", folder: "/x", entryUuid: "u" };
		new AnchorRegistry(file).put("k1", anchor);
		assert.deepEqual(new AnchorRegistry(file).get("k1"), anchor);
		assert.equal(new AnchorRegistry(file).get("nope"), undefined);
		writeFileSync(file, `${readFileSync(file, "utf8")}{"k":"cut`, { flag: "w" });
		assert.deepEqual(new AnchorRegistry(file).get("k1"), anchor, "a cut line does not hide the others");
	});
});
