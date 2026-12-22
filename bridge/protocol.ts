// Messages between the worker facet and the bridge process (`bridge/main.ts`), over Node's IPC
// channel. Plain data only: the helper is an ordinary Node process with the Claude Agent SDK; the
// facet bundles neither the SDK nor pi-ai's runtime.

/** The request options the worker forwards; the rest (signal, callbacks) stay in the worker. */
export interface BridgeRequestOptions {
	reasoning?: string;
	maxTokens?: number;
	temperature?: number;
	cacheRetention?: string;
	sessionId?: string;
	toolChoice?: string;
	env?: Record<string, string>;
	metadata?: Record<string, unknown>;
	/** The session's working folder for Claude Code. */
	cwd?: string;
}

/** One model request: `model` and `context` are pi-ai's JSON values (transcript context). */
export interface BridgeStreamRequest {
	readonly type: "stream";
	readonly id: number;
	readonly model: unknown;
	readonly context: unknown;
	readonly options: BridgeRequestOptions;
}

/** Aborts request `id` (its AbortSignal in the worker fired). */
export interface BridgeAbortRequest {
	readonly type: "abort";
	readonly id: number;
}

export type BridgeToHelper = BridgeStreamRequest | BridgeAbortRequest;

/** One assistant event of request `id`. */
export interface BridgeEventMessage {
	readonly type: "event";
	readonly id: number;
	readonly event: unknown;
}

/** The request's stream ended. */
export interface BridgeEndMessage {
	readonly type: "end";
	readonly id: number;
}

/** The helper could not run the request (a thrown error, not a provider error event). */
export interface BridgeFailureMessage {
	readonly type: "failure";
	readonly id: number;
	readonly message: string;
}

/** The helper process started and holds its provider. */
export interface BridgeReadyMessage {
	readonly type: "ready";
}

export type HelperToBridge = BridgeEventMessage | BridgeEndMessage | BridgeFailureMessage | BridgeReadyMessage;
