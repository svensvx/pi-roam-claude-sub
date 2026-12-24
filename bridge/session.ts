// One Claude Code process in streaming-input mode, with one conversation. Pi Roam owns the agent loop: the model's tool
// calls reach Pi Roam's tools through an in-process MCP server, whose handlers wait until Pi Roam sends the tool results
// with its next request.

import { randomUUID } from "node:crypto";
import {
	type Options,
	type Query,
	query,
	type SDKMessage,
	type SDKUserMessage,
	type ThinkingConfig,
} from "@anthropic-ai/claude-agent-sdk";
import type { Tool, ToolResultMessage } from "@earendil-works/pi-roam/v1/worker";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Effort, Thinking } from "./protocol.ts";
import { MCP_PREFIX, MCP_SERVER, toolUseId, type UserBlock } from "./transcript.ts";
import { AsyncQueue } from "./util.ts";

/** What a Claude Code process starts with. */
export interface SessionSpec {
	/** The working folder: it must exist. Claude Code keeps its transcripts per folder. */
	readonly folder: string;
	readonly model: string;
	readonly systemPrompt: string;
	readonly tools: readonly Tool[];
	readonly toolsHash: string;
	readonly thinking: Thinking;
	/** Names the thinking, cache and token settings: a process keeps those it started with. */
	readonly settingsKey: string;
	readonly maxOutputTokens: number;
	/** The model's context window in tokens. */
	readonly contextWindow: number;
	/** No prompt cache (Pi Roam asked for none). */
	readonly noCache: boolean;
	/**
	 * The Claude Code session to go on from, after its transcript entry `at`; none: a new session. `fork` makes a new
	 * session of it and leaves the old transcript as it is.
	 */
	readonly resume?: { readonly sessionId: string; readonly at: string; readonly fork: boolean };
	/** The Claude Code executable. */
	readonly executable: string;
	/** The reminder relay's URL for `ANTHROPIC_BASE_URL`; none: Claude Code talks to Anthropic directly. */
	readonly baseUrl?: string;
	/** The app name the Agent SDK reports (`name/version`). */
	readonly clientApp: string;
}

/** What a session's reader gets: Claude Code's messages, or the error that ended the process. */
export type SessionEvent =
	| SDKMessage
	| {
			readonly type: "bridge_error";
			readonly error: string;
			/** How the process ended, when that is the error ("exit code 1", "signal SIGKILL"). */
			readonly exit?: string;
	  };

/** What the provider needs of a Claude Code process. `LiveSession` is the real one; the tests use a scripted one. */
export interface ClaudeSession {
	readonly spec: SessionSpec;
	readonly sessionId: string;
	/** The model of the process now (a request may switch it). */
	model: string;
	/** The chain hash and length of the transcript the process consumed. */
	chain: string;
	count: number;
	/** The tool calls of the last answer that Pi Roam did not answer yet. */
	awaiting: Set<string>;
	/** Tool calls that Claude Code answered itself (an unknown tool name): Pi Roam's results for them are dropped. */
	readonly servedByClaude: Set<string>;
	dead: boolean;
	/** A request reads the events of this process now: no other request may use it. */
	busy: boolean;
	/** When the process last sent an event or got a message. */
	lastUsed: number;
	readonly events: AsyncQueue<SessionEvent>;
	/** Settles once the process ended. */
	readonly exited: Promise<void>;
	/** The end of Claude Code's error output, for error messages. */
	readonly stderr: string;
	/** Why the bridge closed the process, when a request may still read it; none when it ended by itself. */
	readonly closedFor: string | undefined;
	send(content: UserBlock[], priority?: "next"): void;
	deliver(result: ToolResultMessage): void;
	/** The transcript entry streamed with API message `messageId`. Waits a moment for its last frame. */
	entryUuid(messageId: string): Promise<string | undefined>;
	setModel(model: string): Promise<void>;
	interrupt(): Promise<void>;
	/** Ends the process. `why` is for the error of a request that still reads it. */
	close(why?: string): void;
}

/**
 * Claude Code refuses a request this many tokens before the window it assumes, and sends nothing ("Prompt is too long").
 * Pi Roam compacts later than that (16,384 tokens before the window), so Claude Code gets a window this much larger.
 */
export const REFUSAL_MARGIN = 23_000;

/**
 * The longest tool result, in characters, that Claude gets in full. A tool that declares no limit gets 50,000: Claude
 * Code moves a longer result to a file and shows Claude only its start. Pi Roam cuts the results itself, so each tool
 * declares the highest limit that Claude Code takes.
 */
const MAX_RESULT_CHARS = 500_000;

/** The environment of a Claude Code process. */
export function childEnv(
	base: Readonly<Record<string, string | undefined>>,
	spec: Pick<SessionSpec, "baseUrl" | "noCache" | "maxOutputTokens" | "contextWindow" | "clientApp">,
): Record<string, string | undefined> {
	return {
		...base,
		// The subscription login only: no inherited key or cloud switch may move Claude Code to API billing.
		ANTHROPIC_API_KEY: undefined,
		ANTHROPIC_AUTH_TOKEN: undefined,
		CLAUDE_CODE_USE_BEDROCK: undefined,
		CLAUDE_CODE_USE_VERTEX: undefined,
		CLAUDE_CODE_USE_FOUNDRY: undefined,
		...(spec.baseUrl ? { ANTHROPIC_BASE_URL: spec.baseUrl } : {}),
		// The process declares itself as an Agent SDK app, also when Pi Roam itself runs inside Claude Code.
		CLAUDECODE: undefined,
		CLAUDE_CODE_ENTRYPOINT: undefined,
		CLAUDE_AGENT_SDK_CLIENT_APP: spec.clientApp,
		// Pi Roam owns the context: no compaction, no cap on tool output, no tool timeout.
		DISABLE_AUTO_COMPACT: "1",
		DISABLE_COMPACT: "1",
		MAX_MCP_OUTPUT_TOKENS: "10000000",
		MCP_TOOL_TIMEOUT: String(7 * 24 * 3600 * 1000),
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
		CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
		// No "<total_tokens>" reminder after tool results: its count is wrong for Pi Roam's context.
		CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off",
		...(spec.noCache ? { DISABLE_PROMPT_CACHING: "1" } : {}),
		CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(spec.maxOutputTokens),
		// Without this, Claude Code uses its own table: a model that it does not know yet got 200,000 tokens there.
		CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(spec.contextWindow + REFUSAL_MARGIN),
	};
}

/** The Agent SDK's thinking options for `thinking`. Thinking text comes as summaries, so it shows while Claude thinks. */
export function sdkThinking(thinking: Thinking): { thinking: ThinkingConfig; effort?: Effort } {
	switch (thinking.type) {
		case "disabled":
			return { thinking: { type: "disabled" } };
		case "adaptive":
			return { thinking: { type: "adaptive", display: "summarized" }, effort: thinking.effort };
		case "enabled":
			return { thinking: { type: "enabled", budgetTokens: thinking.budgetTokens, display: "summarized" } };
	}
}

type Parked = { readonly resolve: (result: CallToolResult) => void; readonly reject: (error: Error) => void };

/** One Claude Code process (see the file's head). */
export class LiveSession implements ClaudeSession {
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

	readonly #query: Query;
	readonly #input = new AsyncQueue<SDKUserMessage>();
	/** Tool calls that wait for Pi Roam's result, by tool_use id. */
	readonly #parked = new Map<string, Parked>();
	/** Pi Roam's results that came before Claude Code asked for them. */
	readonly #ready = new Map<string, CallToolResult>();
	readonly #delivered = new Set<string>();
	/** The last transcript entry streamed for each top-level API message. */
	readonly #entries = new Map<string, string>();
	readonly #entryWaiters = new Map<string, Set<(uuid: string | undefined) => void>>();
	/** Claude Code works on a turn, or waits within one for tool results. */
	#inTurn = false;
	#stderr = "";
	#closedFor: string | undefined;
	#markExited!: () => void;

	constructor(spec: SessionSpec, chain: string, count: number) {
		this.spec = spec;
		this.model = spec.model;
		this.chain = chain;
		this.count = count;
		this.sessionId = spec.resume !== undefined && !spec.resume.fork ? spec.resume.sessionId : randomUUID();
		this.exited = new Promise((resolve) => {
			this.#markExited = resolve;
		});
		const withTools = spec.tools.length > 0;
		this.#query = query({
			prompt: this.#input,
			options: {
				cwd: spec.folder,
				model: spec.model,
				systemPrompt: spec.systemPrompt,
				// Claude Code's own tools are off: Pi Roam's tools come through the MCP server.
				tools: [],
				mcpServers: withTools
					? { [MCP_SERVER]: { type: "sdk", name: MCP_SERVER, instance: this.#mcpServer(spec.tools) } }
					: {},
				allowedTools: spec.tools.map((t) => MCP_PREFIX + t.name),
				permissionMode: "bypassPermissions",
				allowDangerouslySkipPermissions: true,
				settingSources: [],
				strictMcpConfig: true,
				includePartialMessages: true,
				verbatimPrompts: true,
				// A one-shot request (no tools: a compaction summary) leaves no transcript.
				persistSession: withTools,
				title: "Pi Roam",
				...sdkThinking(spec.thinking),
				...this.#start(spec.resume),
				pathToClaudeCodeExecutable: spec.executable,
				env: childEnv(process.env, spec),
				stderr: (data) => {
					this.#stderr = (this.#stderr + data).slice(-2000);
				},
			},
		});
		void this.#pump();
	}

	get stderr(): string {
		return this.#stderr;
	}

	get closedFor(): string | undefined {
		return this.#closedFor;
	}

	/**
	 * The options that start or resume the session. A resume always names its last entry, also when that entry ends the
	 * transcript: without it, Claude Code takes open tool calls for interrupted ones, answers them itself and drops the
	 * results that come with the next message.
	 */
	#start(resume: SessionSpec["resume"]): Options {
		if (resume === undefined) return { sessionId: this.sessionId };
		const { sessionId, at, fork } = resume;
		return {
			resume: sessionId,
			resumeSessionAt: at,
			...(fork ? { forkSession: true, sessionId: this.sessionId } : {}),
		};
	}

	#mcpServer(tools: readonly Tool[]): McpServer {
		const server = new McpServer({ name: MCP_SERVER, version: "1.0.0" }, { capabilities: { tools: {} } });
		const list = tools.map((t) => ({
			name: t.name,
			description: t.description,
			inputSchema: { type: "object" as const, ...(JSON.parse(JSON.stringify(t.parameters ?? {})) as object) },
			_meta: { "anthropic/maxResultSizeChars": MAX_RESULT_CHARS },
		}));
		server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: list }));
		server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
			const id = request.params._meta?.["claudecode/toolUseId"];
			if (typeof id !== "string")
				return {
					content: [{ type: "text", text: "claude-sub: a tool call without a tool_use id" }],
					isError: true,
				};
			const ready = this.#ready.get(id);
			if (ready !== undefined) {
				this.#ready.delete(id);
				return ready;
			}
			return new Promise<CallToolResult>((resolve, reject) => this.#parked.set(id, { resolve, reject }));
		});
		return server;
	}

	async #pump(): Promise<void> {
		try {
			for await (const m of this.#query) {
				if (m.type === "result") this.#inTurn = false;
				if (m.type === "assistant" && m.parent_tool_use_id === null && m.message.id) {
					this.#entries.set(m.message.id, m.uuid);
					this.#settleEntry(m.message.id, m.uuid);
				}
				if (m.type === "user" && m.parent_tool_use_id === null && Array.isArray(m.message.content)) {
					// A tool result that Claude Code made without Pi Roam (an unknown tool name).
					for (const b of m.message.content) {
						if (b.type === "tool_result" && !this.#knows(b.tool_use_id)) this.servedByClaude.add(b.tool_use_id);
					}
				}
				this.events.push(m);
			}
		} catch (error) {
			const exit = exitOf(errorText(error));
			this.events.push({
				type: "bridge_error",
				error: errorText(error, this.#stderr),
				...(exit === undefined ? {} : { exit }),
			});
		} finally {
			this.dead = true;
			for (const messageId of [...this.#entryWaiters.keys()]) this.#settleEntry(messageId, undefined);
			this.events.close();
			for (const parked of this.#parked.values()) parked.reject(new Error("Claude Code session ended"));
			this.#parked.clear();
			this.#markExited();
		}
	}

	#knows(id: string): boolean {
		return this.#parked.has(id) || this.#delivered.has(id) || this.#ready.has(id);
	}

	#settleEntry(messageId: string, uuid: string | undefined): void {
		const waiters = this.#entryWaiters.get(messageId);
		if (waiters === undefined) return;
		this.#entryWaiters.delete(messageId);
		for (const resolve of waiters) resolve(uuid);
	}

	async entryUuid(messageId: string): Promise<string | undefined> {
		const known = this.#entries.get(messageId);
		if (known !== undefined || this.dead) return known;
		return new Promise((resolve) => {
			const timer = setTimeout(() => this.#settleEntry(messageId, undefined), 500);
			timer.unref();
			const waiters = this.#entryWaiters.get(messageId) ?? new Set();
			waiters.add((uuid) => {
				clearTimeout(timer);
				resolve(uuid ?? this.#entries.get(messageId));
			});
			this.#entryWaiters.set(messageId, waiters);
		});
	}

	send(content: UserBlock[], priority?: "next"): void {
		this.lastUsed = Date.now();
		this.#inTurn = true;
		this.#input.push({
			type: "user",
			message: { role: "user", content },
			parent_tool_use_id: null,
			...(priority ? { priority } : {}),
		});
	}

	deliver(result: ToolResultMessage): void {
		const id = toolUseId(result.toolCallId);
		this.awaiting.delete(id);
		if (this.servedByClaude.has(id)) return;
		this.#delivered.add(id);
		const content: CallToolResult["content"] = result.content.map((c) =>
			c.type === "text" ? { type: "text", text: c.text } : { type: "image", data: c.data, mimeType: c.mimeType },
		);
		const answer: CallToolResult = {
			content: content.length > 0 ? content : [{ type: "text", text: "(no output)" }],
			...(result.isError ? { isError: true } : {}),
		};
		const parked = this.#parked.get(id);
		if (parked === undefined) {
			this.#ready.set(id, answer);
			return;
		}
		this.#parked.delete(id);
		parked.resolve(answer);
	}

	async setModel(model: string): Promise<void> {
		if (model === this.model) return;
		await this.#query.setModel(model);
		this.model = model;
	}

	async interrupt(): Promise<void> {
		try {
			await this.#query.interrupt();
		} catch {
			// The process ended already.
		}
	}

	close(why?: string): void {
		if (this.dead) return;
		this.dead = true;
		this.#closedFor = why;
		// The end of the input alone does not end a turn: Claude Code would report the open tool calls as failed to
		// Claude, in one more request on the plan.
		if (this.#inTurn) void this.interrupt();
		this.#input.close();
		try {
			this.#query.close();
		} catch {
			// The process ended already.
		}
	}
}

/**
 * How the process ended, from the Agent SDK's error for it; none for an error that is no end of a running process (a
 * file that does not start). An exit with code 0 is no error for the SDK: its messages just end.
 */
export function exitOf(error: string): string | undefined {
	// A Claude Code that is too old for the SDK's options ends the same way each time.
	if (error.includes("unknown option")) return undefined;
	const end = /Claude Code process (?:exited with code (\d+)|terminated by signal (\w+))/.exec(error);
	if (end === null) return undefined;
	return end[1] !== undefined ? `exit code ${end[1]}` : `signal ${end[2]}`;
}

/** The text of `error`, with the last lines of Claude Code's error output. */
export function errorText(error: unknown, stderr = ""): string {
	const text = error instanceof Error ? error.message : String(error);
	const tail = stderr.trim();
	return tail ? `${text}\n${tail.split("\n").slice(-5).join("\n")}` : text;
}
