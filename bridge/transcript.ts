// The conversation of a request as Claude Code takes it: the messages it consumes, their content hashes, and their
// conversion to Anthropic content blocks. Pi Roam's tools reach Claude Code as the tools of an in-process MCP server
// named `pi`, so the model calls them `mcp__pi__<name>`.

import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
	AssistantMessage,
	ImageContent,
	TextContent,
	Tool,
	ToolResultMessage,
} from "@earendil-works/pi-roam/v1/worker";
import type { ClaudeRequest, PromptUpdate, TurnMessage } from "./protocol.ts";
import { sha, stableStringify } from "./util.ts";

/** An Anthropic content block of a user message. */
export type UserBlock = Exclude<SDKUserMessage["message"]["content"], string>[number];

/** The name of the MCP server that holds Pi Roam's tools. */
export const MCP_SERVER = "pi";

/** What the model's tool names start with. */
export const MCP_PREFIX = `mcp__${MCP_SERVER}__`;

/** A request's conversation, ready for Claude Code. */
export interface Transcript {
	readonly systemPrompt: string;
	readonly tools: readonly Tool[];
	/** A hash of the tool declarations: a Claude Code process keeps the tools it started with. */
	readonly toolsHash: string;
	readonly messages: readonly TurnMessage[];
	/** `chain[i]` names the conversation state after `messages[0..i)`. `chain[0]` names the system prompt alone. */
	readonly chain: readonly string[];
}

/**
 * The conversation of `request`. An assistant turn that failed or was aborted goes, with the tool results that answer
 * its calls, as pi-ai's Anthropic provider does it.
 */
export function readTranscript(request: ClaudeRequest): Transcript {
	const messages: TurnMessage[] = [];
	const dropped = new Set<string>();
	for (const m of request.messages) {
		if (m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted")) {
			for (const c of m.content) if (c.type === "toolCall") dropped.add(c.id);
			continue;
		}
		if (m.role === "toolResult" && dropped.has(m.toolCallId)) continue;
		messages.push(m);
	}
	const chain = [sha(`prompt\0${request.systemPrompt}`)];
	for (const m of messages) chain.push(sha(`${chain[chain.length - 1]}\0${fingerprint(m)}`));
	return {
		systemPrompt: request.systemPrompt,
		tools: request.tools,
		toolsHash: sha(stableStringify(request.tools)),
		messages,
		chain,
	};
}

/** The content identity of a message: what the model sees, without timestamps, usage and other fields Pi Roam adds. */
export function fingerprint(m: TurnMessage): string {
	switch (m.role) {
		case "user":
			return stableStringify(["u", contentIdentity(m.content)]);
		case "toolResult":
			return stableStringify(["r", m.toolCallId, contentIdentity(m.content), m.isError === true]);
		case "system":
			return stableStringify(["s", m.content]);
		case "assistant":
			return stableStringify([
				"a",
				m.content
					.filter((c) => !(c.type === "text" && c.text.length === 0))
					.map((c) =>
						c.type === "text"
							? ["t", c.text]
							: c.type === "thinking"
								? ["k", c.thinking, c.thinkingSignature ?? "", c.redacted === true]
								: ["c", c.id, c.name, c.arguments],
					),
			]);
	}
}

function contentIdentity(content: string | readonly (TextContent | ImageContent)[]): unknown {
	if (typeof content === "string") return [["t", content]];
	return content.map((c) => (c.type === "text" ? ["t", c.text] : ["i", c.mimeType, sha(c.data)]));
}

const ANTHROPIC_ID = /^[a-zA-Z0-9_-]{1,64}$/;

/** A tool call id as Anthropic takes it (`^[a-zA-Z0-9_-]+$`). Another provider's id gets a stable replacement. */
export function toolUseId(id: string): string {
	return ANTHROPIC_ID.test(id) ? id : `toolu_x${sha(id).slice(0, 24)}`;
}

/** Pi Roam's name of a tool the model called. */
export function piToolName(name: string): string {
	return name.startsWith(MCP_PREFIX) ? name.slice(MCP_PREFIX.length) : name;
}

function imageBlock(c: ImageContent): UserBlock {
	return {
		type: "image",
		// Pi Roam passes the image types Anthropic takes.
		source: { type: "base64", media_type: c.mimeType as "image/png", data: c.data },
	};
}

function userBlocks(content: string | readonly (TextContent | ImageContent)[]): UserBlock[] {
	if (typeof content === "string") return content.length > 0 ? [{ type: "text", text: content }] : [];
	return content
		.filter((c) => c.type !== "text" || c.text.length > 0)
		.map((c) => (c.type === "text" ? { type: "text", text: c.text } : imageBlock(c)));
}

/** A tool result as an Anthropic `tool_result` block. */
export function toolResultBlock(m: ToolResultMessage): UserBlock {
	const content = m.content.map((c) => (c.type === "text" ? { type: "text" as const, text: c.text } : imageBlock(c)));
	return {
		type: "tool_result",
		tool_use_id: toolUseId(m.toolCallId),
		content: content.length > 0 ? content : [{ type: "text", text: "(no output)" }],
		...(m.isError ? { is_error: true } : {}),
	} as UserBlock;
}

/** A change of the system prompt, as a reminder in the user turn. */
export function promptUpdateText(m: PromptUpdate): string {
	return `<system-reminder>\n${m.content}\n</system-reminder>`;
}

/**
 * Consecutive messages that are not the model's, as one Anthropic user message: the tool results first, as the API
 * requires, then the user content and the prompt updates in their order.
 */
export function userTurnBlocks(tail: readonly TurnMessage[]): UserBlock[] {
	const results: UserBlock[] = [];
	const rest: UserBlock[] = [];
	for (const m of tail) {
		if (m.role === "toolResult") results.push(toolResultBlock(m));
		else if (m.role === "user") rest.push(...userBlocks(m.content));
		else if (m.role === "system") rest.push({ type: "text", text: promptUpdateText(m) });
	}
	return [...results, ...rest];
}

/** An assistant block of a Claude Code transcript file. */
export type AssistantBlock =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "thinking"; readonly thinking: string; readonly signature: string }
	| { readonly type: "redacted_thinking"; readonly data: string }
	| { readonly type: "tool_use"; readonly id: string; readonly name: string; readonly input: unknown };

/**
 * The content of an assistant message for a transcript file of Claude Code. Thinking goes unless `keepThinking`: its
 * signature is checked only in the current tool loop, and only for the model that made it.
 */
export function assistantBlocks(m: AssistantMessage, keepThinking: boolean): AssistantBlock[] {
	const blocks: AssistantBlock[] = [];
	for (const c of m.content) {
		if (c.type === "text") {
			if (c.text.length > 0) blocks.push({ type: "text", text: c.text });
		} else if (c.type === "thinking") {
			if (!keepThinking || !c.thinkingSignature) continue;
			if (c.redacted) blocks.push({ type: "redacted_thinking", data: c.thinkingSignature });
			else blocks.push({ type: "thinking", thinking: c.thinking, signature: c.thinkingSignature });
		} else {
			blocks.push({ type: "tool_use", id: toolUseId(c.id), name: MCP_PREFIX + c.name, input: c.arguments ?? {} });
		}
	}
	return blocks;
}
