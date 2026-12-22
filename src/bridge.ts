// The worker facet's side of the bridge: one helper child process (`bridge/main.ts`) and the pi-ai
// Provider Pi Roam calls. Requests cross Node's IPC channel as plain data; the helper's events go
// into a host AssistantMessageEventStream.

import { type ChildProcess, fork } from "node:child_process";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	createProvider,
	type Model,
	type Provider,
	type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import type { BridgeRequestOptions, BridgeToHelper, HelperToBridge } from "../bridge/protocol.ts";
import { LOGIN_KEY, MODEL_BASE_URL, PROVIDER_TYPE } from "../contract.ts";
import type { ClaudeStreamOptions } from "./provider.ts";

/** The worker's Claude bridge: Pi Roam's provider and how it ends. */
export interface Bridge {
	readonly provider: Provider;
	close(): void;
}

/** Where the worker's requests find the session's working folder. */
export interface BridgeOptions {
	cwd(): string | undefined;
}

/** A request on its way to the helper, and the host stream it feeds. */
interface Pending {
	readonly stream: AssistantMessageEventStream;
	readonly model: Model<Api>;
	readonly detach: () => void;
}

/** The bridge to the helper process `scriptPath` (an ordinary Node script in the plugin folder). */
export function createBridge(scriptPath: string, options: BridgeOptions): Bridge {
	const sessionFolder = options.cwd;
	let child: ChildProcess | undefined;
	let nextId = 1;
	const pending = new Map<number, Pending>();
	let closed = false;

	const fail = (id: number, reason: "error" | "aborted", message: string) => {
		const entry = pending.get(id);
		if (entry === undefined) return;
		pending.delete(id);
		entry.detach();
		const output = assistantMessage(entry.model, reason, message);
		entry.stream.push({ type: "error", reason, error: output });
		entry.stream.end();
	};

	const onMessage = (message: HelperToBridge) => {
		if (message.type === "ready") return;
		const entry = pending.get(message.id);
		if (entry === undefined) return;
		if (message.type === "event") {
			entry.stream.push(message.event as AssistantMessageEvent);
		} else if (message.type === "end") {
			pending.delete(message.id);
			entry.detach();
			entry.stream.end();
		} else {
			fail(message.id, "error", message.message);
		}
	};

	const spawn = (): ChildProcess => {
		const started = fork(scriptPath, [], {
			execPath: process.execPath,
			execArgv: [],
			env: { ...process.env },
			stdio: ["ignore", "ignore", "inherit", "ipc"],
			serialization: "advanced",
		});
		started.on("message", onMessage);
		started.on("error", (error) => {
			if (child === started) child = undefined;
			for (const id of [...pending.keys()]) fail(id, "error", `Claude bridge failed: ${error.message}`);
		});
		started.on("exit", (code, signal) => {
			if (child === started) child = undefined;
			for (const id of [...pending.keys()])
				fail(id, "error", `Claude bridge exited (${code ?? signal ?? "unknown"})`);
		});
		return started;
	};

	const ensureChild = (): ChildProcess => {
		if (child === undefined || child.exitCode !== null || child.signalCode !== null) child = spawn();
		return child;
	};

	const sendToHelper = (message: BridgeToHelper): void => {
		const target = ensureChild();
		if (!target.connected) {
			if (message.type === "stream") fail(message.id, "error", "Claude bridge is not connected");
			return;
		}
		try {
			target.send(message);
		} catch (error) {
			if (message.type === "stream") {
				fail(message.id, "error", error instanceof Error ? error.message : String(error));
			}
		}
	};

	const streamSimple = (
		model: Model<Api>,
		context: TranscriptContext,
		options?: ClaudeStreamOptions,
	): AssistantMessageEventStream => {
		// A cache-warming replay: answer without a helper request (Claude Code keeps its own cache).
		if (options?.maxTokens === 1) return quietStream(model, "length");
		const signal = options?.signal;
		if (closed || signal?.aborted) {
			return errorStream(
				model,
				signal?.aborted ? "aborted" : "error",
				closed ? "Claude bridge is closed" : "Request was aborted",
			);
		}
		const stream = createAssistantMessageEventStream();
		const id = nextId++;
		const onAbort = () => sendToHelper({ type: "abort", id });
		signal?.addEventListener("abort", onAbort, { once: true });
		pending.set(id, { stream, model, detach: () => signal?.removeEventListener("abort", onAbort) });
		const request: BridgeToHelper = {
			type: "stream",
			id,
			model,
			context,
			options: requestOptions(options, options?.cwd ?? sessionFolder()),
		};
		sendToHelper(request);
		return stream;
	};

	const provider = createProvider({
		id: PROVIDER_TYPE,
		name: "Claude Code",
		baseUrl: MODEL_BASE_URL,
		auth: {
			apiKey: {
				name: "Claude Code login",
				resolve: async () => ({ auth: { apiKey: LOGIN_KEY } }),
			},
		},
		models: [],
		api: {
			stream: (model, context, options) => streamSimple(model, context, options as ClaudeStreamOptions),
			streamSimple: (model, context, options) => streamSimple(model, context, options as ClaudeStreamOptions),
		},
	});

	return {
		provider,
		close: () => {
			closed = true;
			for (const id of [...pending.keys()]) fail(id, "error", "Claude bridge is closed");
			const stopping = child;
			child = undefined;
			if (stopping !== undefined && stopping.exitCode === null && stopping.signalCode === null) {
				stopping.kill("SIGTERM");
			}
		},
	};

	function requestOptions(options: ClaudeStreamOptions | undefined, cwd: string | undefined): BridgeRequestOptions {
		const out: BridgeRequestOptions = {};
		if (options?.reasoning) out.reasoning = options.reasoning;
		if (options?.maxTokens !== undefined) out.maxTokens = options.maxTokens;
		if (options?.temperature !== undefined) out.temperature = options.temperature;
		if (options?.cacheRetention) out.cacheRetention = options.cacheRetention;
		if (options?.sessionId) out.sessionId = options.sessionId;
		if (options?.toolChoice) out.toolChoice = options.toolChoice;
		if (options?.env) out.env = { ...options.env };
		if (options?.metadata) out.metadata = options.metadata as Record<string, unknown>;
		if (cwd !== undefined) out.cwd = cwd;
		return out;
	}
}

/** The assistant message skeleton a stream starts from. */
function assistantMessage(
	model: Pick<Model<Api>, "api" | "provider" | "id">,
	stopReason: AssistantMessage["stopReason"],
	errorMessage?: string,
): AssistantMessage {
	return {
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
		stopReason,
		...(errorMessage === undefined ? {} : { errorMessage }),
		timestamp: Date.now(),
	};
}

/** An empty reply (a cache-warming replay, or a stop with no content). */
function quietStream(model: Model<Api>, reason: "length"): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const output = assistantMessage(model, reason);
	stream.push({ type: "start", partial: output });
	stream.push({ type: "done", reason, message: output });
	stream.end();
	return stream;
}

/** A stream that starts and fails with `message`. */
function errorStream(model: Model<Api>, reason: "error" | "aborted", message: string): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const output = assistantMessage(model, reason, message);
	stream.push({ type: "start", partial: output });
	stream.push({ type: "error", reason, error: output });
	stream.end();
	return stream;
}
