// The worker's side of the bridge (`bridge/main.ts`): it turns Pi Roam's requests into plain requests, forks the bridge
// process on the first one, sends them over Node's IPC channel, and turns the answer events back into pi-ai's event
// stream. The worker keeps pi-ai's partial message, so each piece of text crosses the channel once.

import { type ChildProcess, fork } from "node:child_process";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	calculateCost,
	createAssistantMessageEventStream,
	getCurrentTools,
	getInitialSystemMessage,
	getSystemMessageText,
	type Model,
	renderSystemMessageUpdate,
	type SimpleStreamOptions,
	type ThinkingLevel,
	type TranscriptContext,
	toToolDeclaration,
} from "@earendil-works/pi-roam/v1/worker";
import type {
	AnswerEvent,
	ClaudeRequest,
	Effort,
	FromBridge,
	Thinking,
	ToBridge,
	TurnMessage,
} from "./bridge/protocol.ts";
import type { PlanReport } from "./contract.ts";

/** The plain request for Pi Roam's request: the conversation, its tools, and how the model thinks. */
export function claudeRequest(
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	folder: string,
): ClaudeRequest {
	// Claude Code keeps the system prompt it started with. Pi Roam adds later prompt changes as system messages in
	// their place; they go to Claude Code as reminders, so the cached prefix stays.
	const head = getInitialSystemMessage(context.messages);
	const messages: TurnMessage[] = [];
	for (const m of context.messages) {
		if (m === head) continue;
		if (m.role !== "system") {
			messages.push(m);
			continue;
		}
		// A change of the tools alone has no text: the tools go to Claude Code apart.
		const text = renderSystemMessageUpdate(m).trim();
		if (text.length > 0) messages.push({ role: "system", content: text, timestamp: m.timestamp });
	}
	return {
		model: model.id,
		maxTokens: options?.maxTokens ?? model.maxTokens,
		contextWindow: model.contextWindow,
		systemPrompt: head === undefined ? "" : getSystemMessageText(head),
		tools: getCurrentTools(context.messages).map(toToolDeclaration),
		messages,
		thinking: thinkingOf(model, options?.reasoning),
		noCache: options?.cacheRetention === "none",
		folder,
	};
}

/** Thinking budgets of models without adaptive thinking, as pi-ai's Anthropic provider gives them. */
const BUDGETS: Readonly<Record<ThinkingLevel, number>> = {
	minimal: 1024,
	low: 2048,
	medium: 8192,
	high: 16_384,
	xhigh: 16_384,
	max: 16_384,
};

const EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

/**
 * How `model` thinks at level `level`, as pi-ai's Anthropic provider decides it: no level, no thinking; adaptive
 * thinking with the model's own effort for the level; else a token budget.
 */
export function thinkingOf(model: Model<Api>, level: ThinkingLevel | undefined): Thinking {
	if (level === undefined) return { type: "disabled" };
	const compat = model.compat as { readonly forceAdaptiveThinking?: boolean } | undefined;
	if (compat?.forceAdaptiveThinking !== true) return { type: "enabled", budgetTokens: BUDGETS[level] };
	const mapped = model.thinkingLevelMap?.[level];
	const effort: Effort =
		typeof mapped === "string" && EFFORTS.has(mapped)
			? (mapped as Effort)
			: level === "minimal" || level === "low"
				? "low"
				: level === "medium"
					? "medium"
					: "high";
	return { type: "adaptive", effort };
}

/** What the bridge needs from the worker. */
export interface BridgeOptions {
	/** The bridge's script (`bridge/main.ts` in the plugin's folder). */
	readonly script: string;
	/** The bridge's arguments: the anchor file. */
	readonly args: readonly string[];
	/** Claude Code's working folder for a request now. It must exist. */
	readonly folder: () => string;
	/** Gets each change of the plan that the bridge reports. */
	readonly onPlan: (plan: PlanReport) => void;
}

/** A request under way: its answer, and how to stop following its abort. */
interface Pending {
	readonly answer: Answer;
	readonly detach: () => void;
}

/**
 * Starts the error of a request whose bridge went away. Pi sends a request again when its error tells of a lost
 * connection, so the run goes on after an apply or a crash.
 */
const LOST = "claude-sub: connection lost";

/** Why a closed bridge answers nothing. */
const CLOSED = `${LOST}: the plugin was reloaded or turned off`;

/** The most bytes kept of the bridge's error output, for an error message. */
const STDERR_TAIL = 4000;

/** The bridge process of one worker (see the file's head). */
export class Bridge {
	readonly #options: BridgeOptions;
	readonly #pending = new Map<number, Pending>();
	#child: ChildProcess | undefined;
	#stderr = "";
	#nextId = 1;
	#closed = false;

	constructor(options: BridgeOptions) {
		this.#options = options;
	}

	/** Answers Pi Roam's request through the bridge. */
	stream(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
		const answer = new Answer(model);
		const signal = options?.signal;
		if (this.#closed) {
			answer.fail("error", CLOSED);
			return answer.stream;
		}
		if (signal?.aborted) {
			answer.fail("aborted", "Request was aborted");
			return answer.stream;
		}
		const id = this.#nextId++;
		const onAbort = () => this.#abort(id);
		signal?.addEventListener("abort", onAbort, { once: true });
		this.#pending.set(id, { answer, detach: () => signal?.removeEventListener("abort", onAbort) });
		try {
			const request = claudeRequest(model, context, options, this.#options.folder());
			this.#send({ type: "request", id, request });
		} catch (error) {
			this.#fail(id, error instanceof Error ? error.message : String(error));
		}
		return answer.stream;
	}

	/** Ends the bridge: its requests fail, its process stops. */
	close(): void {
		this.#closed = true;
		for (const id of [...this.#pending.keys()]) this.#fail(id, CLOSED);
		const child = this.#child;
		this.#child = undefined;
		if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
	}

	/** Sends `message` to the bridge process, started first when it does not run. */
	#send(message: Extract<ToBridge, { type: "request" }>): void {
		const child = this.#ensureChild();
		try {
			if (!child.connected) throw new Error("its channel is closed");
			child.send(message);
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			this.#fail(message.id, `${LOST}: the Claude Code bridge took no request (${why})`);
		}
	}

	/** Aborts request `id` in the bridge process that runs it. A bridge that stopped failed its requests already. */
	#abort(id: number): void {
		const child = this.#child;
		if (child === undefined || !child.connected) return;
		try {
			child.send({ type: "abort", id } satisfies ToBridge);
		} catch {
			// The channel closed meanwhile: the bridge's exit fails the request.
		}
	}

	#ensureChild(): ChildProcess {
		const running = this.#child;
		if (running !== undefined && running.exitCode === null && running.signalCode === null) return running;
		this.#stderr = "";
		const child = fork(this.#options.script, [...this.#options.args], {
			// The worker's Node, without the worker's own flags.
			execPath: process.execPath,
			execArgv: [],
			stdio: ["ignore", "ignore", "pipe", "ipc"],
			serialization: "advanced",
		});
		this.#child = child;
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (text: string) => {
			this.#stderr = (this.#stderr + text).slice(-STDERR_TAIL);
			process.stderr.write(text);
		});
		child.on("message", (message: FromBridge) => this.#receive(message));
		child.on("error", (error) => this.#lost(child, error.message));
		child.on("exit", (code, signal) => this.#lost(child, `exit ${code ?? signal ?? "unknown"}`));
		return child;
	}

	#receive(message: FromBridge): void {
		if (message.type === "plan") {
			this.#options.onPlan(message.plan);
			return;
		}
		const pending = this.#pending.get(message.id);
		if (pending === undefined) return;
		pending.answer.apply(message.event);
		if (message.event.type === "done" || message.event.type === "error") {
			this.#pending.delete(message.id);
			pending.detach();
		}
	}

	/** The bridge process `child` stopped: its requests fail. The next request starts a new one. */
	#lost(child: ChildProcess, why: string): void {
		if (this.#child === child) this.#child = undefined;
		if (this.#pending.size === 0) return;
		const output = this.#stderr.trim().split("\n").slice(-8).join("\n");
		const text = `${LOST}: the Claude Code bridge stopped (${why})${output ? `:\n${output}` : ""}`;
		for (const id of [...this.#pending.keys()]) this.#fail(id, text);
	}

	#fail(id: number, text: string): void {
		const pending = this.#pending.get(id);
		if (pending === undefined) return;
		this.#pending.delete(id);
		pending.detach();
		pending.answer.fail("error", text);
	}
}

/** One answer: pi-ai's event stream and its partial message, built from the bridge's events. */
export class Answer {
	readonly stream: AssistantMessageEventStream = createAssistantMessageEventStream();
	readonly #model: Model<Api>;
	readonly #partial: AssistantMessage;
	#started = false;
	#ended = false;

	constructor(model: Model<Api>) {
		this.#model = model;
		this.#partial = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
	}

	apply(event: AnswerEvent): void {
		if (this.#ended) return;
		const partial = this.#partial;
		const content = partial.content;
		switch (event.type) {
			case "start":
				this.#start();
				return;
			case "block": {
				this.#start();
				// A block at an index that is there already: Claude Code retried the response, so the later blocks go.
				content.length = event.index;
				content.push(event.block);
				const type =
					event.block.type === "text"
						? "text_start"
						: event.block.type === "thinking"
							? "thinking_start"
							: "toolcall_start";
				this.stream.push({ type, contentIndex: event.index, partial });
				return;
			}
			case "delta": {
				const block = content[event.index];
				if (block === undefined) return;
				if (block.type === "text") {
					block.text += event.delta;
					this.stream.push({ type: "text_delta", contentIndex: event.index, delta: event.delta, partial });
				} else if (block.type === "thinking") {
					block.thinking += event.delta;
					this.stream.push({ type: "thinking_delta", contentIndex: event.index, delta: event.delta, partial });
				} else {
					// Pi Roam parses a tool call's arguments from these pieces itself.
					this.stream.push({ type: "toolcall_delta", contentIndex: event.index, delta: event.delta, partial });
				}
				return;
			}
			case "end": {
				if (content[event.index] === undefined) return;
				const block = event.block;
				content[event.index] = block;
				if (block.type === "text")
					this.stream.push({ type: "text_end", contentIndex: event.index, content: block.text, partial });
				else if (block.type === "thinking")
					this.stream.push({ type: "thinking_end", contentIndex: event.index, content: block.thinking, partial });
				else this.stream.push({ type: "toolcall_end", contentIndex: event.index, toolCall: block, partial });
				return;
			}
			case "done": {
				const message = this.#final(event.message);
				const reason =
					message.stopReason === "length" || message.stopReason === "toolUse" ? message.stopReason : "stop";
				this.#start();
				this.#ended = true;
				this.stream.push({ type: "done", reason, message });
				this.stream.end();
				return;
			}
			case "error": {
				const message = this.#final(event.message);
				const reason = message.stopReason === "aborted" ? "aborted" : "error";
				message.stopReason = reason;
				this.#start();
				this.#ended = true;
				this.stream.push({ type: "error", reason, error: message });
				this.stream.end();
				return;
			}
		}
	}

	/** Ends the answer with an error the bridge did not report (no bridge, a lost bridge). */
	fail(reason: "error" | "aborted", text: string): void {
		this.apply({ type: "error", message: { ...this.#partial, stopReason: reason, errorMessage: text } });
	}

	#start(): void {
		if (this.#started) return;
		this.#started = true;
		this.stream.push({ type: "start", partial: this.#partial });
	}

	/** The bridge's final message, with this model's API, provider and costs. */
	#final(message: AssistantMessage): AssistantMessage {
		const model = this.#model;
		const final: AssistantMessage = { ...message, api: model.api, provider: model.provider, model: model.id };
		final.usage.cost = calculateCost(model, final.usage);
		return final;
	}
}
