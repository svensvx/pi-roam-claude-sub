// The provider core: it routes each request to a Claude Code process and turns Claude Code's stream into answer events.
//
// Routes, in order of preference:
// - live: a running process that consumed a prefix of the conversation. New messages go in through streaming input;
//   tool results release the MCP calls that wait for them.
// - resume: a Claude Code transcript on disk that has the last assistant message (an anchor). Claude Code forks it
//   there and sends the same bytes again, so the prompt cache stays warm.
// - synth: history that never ran through Claude Code, or whose transcript is gone, written as a transcript file.
// - fresh: a new conversation.

import type { SDKAssistantMessageError, SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
	AssistantMessage,
	JsonObject,
	StopReason,
	ToolCall,
	ToolResultMessage,
	Usage,
} from "@earendil-works/pi-roam/v1/worker";
import type { Anchor, AnchorRegistry } from "./anchors.ts";
import { hasEntry, synthesizeSession } from "./history.ts";
import type { AnswerEvent, Block, ClaudeRequest } from "./protocol.ts";
import { type ClaudeSession, errorText, LiveSession, type SessionEvent, type SessionSpec } from "./session.ts";
import { fingerprint, piToolName, readTranscript, type Transcript, userTurnBlocks } from "./transcript.ts";
import { sha } from "./util.ts";

export interface ProviderOptions {
	readonly anchors: AnchorRegistry;
	/** The app name the Agent SDK reports (`name/version`). */
	readonly clientApp: string;
	/** Finds the Claude Code executable for a new process. It throws when there is none to use. */
	readonly executable: () => Promise<string>;
	/** The most idle Claude Code processes kept. Default 3. */
	readonly maxSessions?: number;
	/** A process with no event for this long closes. The time that the machine sleeps does not count. Default 20 minutes. */
	readonly idleMs?: number;
	/** The reminder relay's URL for new processes; none: they talk to Anthropic directly. */
	readonly relayUrl?: () => Promise<string | undefined>;
	/** Let a turn go on when Anthropic charges it to usage credits instead of the plan limits. */
	readonly allowUsageCredits?: boolean;
	readonly log?: (text: string) => void;
	/** Told what each answer showed about the login: `true` after an answer, `false` after a failed sign-in. */
	readonly onSignedIn?: (signedIn: boolean) => void;
	/** Makes a Claude Code process. The tests give a scripted one. */
	readonly createSession?: (spec: SessionSpec, chain: string, count: number) => ClaudeSession;
}

/** What a request needs of its Claude Code process, a running one or a new one. */
type Wanted = Omit<SessionSpec, "executable" | "resume">;

/** How a request found its Claude Code process (for the tests and the debug log). */
export type Route = "live" | "resume" | "synth" | "fresh";

/** The error of a turn that Anthropic charged to usage credits. "billing" stops Pi Roam's retries. */
export const USAGE_CREDITS_ERROR =
	"Claude billing: Anthropic charged this request to usage credits (extra usage) instead of your plan limits. " +
	"The turn stopped, so that no more requests are charged. Your plan does not include this model, or a limit is " +
	"reached: choose another model, or wait for the reset. To allow usage credits, set " +
	"PI_CLAUDE_SDK_ALLOW_USAGE_CREDITS=1 and restart Pi.";

/**
 * Starts the error of a request whose Claude Code process ended too soon. Pi Roam sends a request again when its error
 * tells of a lost connection (`client.ts` does the same for a lost bridge): the next process then goes on from the last
 * answer.
 */
export const LOST = "claude-sub: connection lost";

/** The failures that Claude Code names and that a new try does not change. */
const LASTING: ReadonlySet<SDKAssistantMessageError> = new Set([
	"authentication_failed",
	"oauth_org_not_allowed",
	"account_on_hold",
	"verification_required",
	"billing_error",
	"invalid_request",
	"model_not_found",
	"cloud_credential_error",
]);

/** What Claude Code writes when it has no login. */
const SIGNED_OUT = /please run \/login|not logged in/i;

/** The time between two looks for idle processes. */
const SWEEP_MS = 60_000;

/** How a read of Claude Code's stream ended. */
type Outcome =
	| { readonly kind: "answered"; readonly messageId: string | undefined }
	| { readonly kind: "aborted" }
	| { readonly kind: "failed"; readonly error: string };

export class ClaudeCodeProvider {
	readonly #options: ProviderOptions;
	readonly #maxSessions: number;
	readonly #idleMs: number;
	/** The processes a later request may use. */
	#sessions: ClaudeSession[] = [];
	/** Every process that may still run, in the pool or not: the backstop closes from here. */
	readonly #all = new Set<ClaudeSession>();
	/** The processes a request reads now. */
	readonly #active = new Set<ClaudeSession>();
	/** The exits of closed processes, by Claude Code session id: a resume waits for them. */
	readonly #closing = new Map<string, Promise<void>>();
	#timer: NodeJS.Timeout | undefined;
	/** When the timer last ran. */
	#lastTick = 0;
	/** The route of the last request. */
	lastRoute: Route | undefined;

	constructor(options: ProviderOptions) {
		this.#options = options;
		this.#maxSessions = options.maxSessions ?? 3;
		this.#idleMs = options.idleMs ?? 20 * 60_000;
	}

	/** Answers `request` through `emit`: a `start`, the content, then `done` or `error`. It never throws. */
	async request(request: ClaudeRequest, emit: (event: AnswerEvent) => void, signal?: AbortSignal): Promise<void> {
		const answer = new Answer(request.model, emit);
		let session: ClaudeSession | undefined;
		try {
			const t = readTranscript(request);
			const last = t.messages.at(-1);
			if (last === undefined || last.role === "assistant") {
				answer.fail("error", "claude-sub: the conversation must end with a user message or tool results");
				return;
			}
			const baseUrl = await this.#options.relayUrl?.();
			const spec: Wanted = {
				folder: request.folder,
				model: request.model,
				systemPrompt: t.systemPrompt,
				tools: t.tools,
				toolsHash: t.toolsHash,
				thinking: request.thinking,
				settingsKey: JSON.stringify([request.thinking, request.noCache, request.maxTokens, request.contextWindow]),
				maxOutputTokens: request.maxTokens,
				contextWindow: request.contextWindow,
				noCache: request.noCache,
				clientApp: this.#options.clientApp,
				...(baseUrl ? { baseUrl } : {}),
			};
			const attached = await this.#attach(t, spec);
			session = attached.session;
			this.lastRoute = attached.route;
			this.#log(
				`route=${attached.route} session=${session.sessionId} prefix=${attached.prefix}/${t.messages.length}`,
			);

			// Give Claude Code the messages it has not seen.
			const tail = t.messages.slice(attached.prefix);
			if (attached.route === "live" && session.awaiting.size > 0) {
				// Within a turn: a message sent while the tools ran goes first, so Claude Code adds it at this tool
				// boundary. Then the tool results release the calls that wait for them.
				const extra = userTurnBlocks(tail.filter((m) => m.role !== "toolResult"));
				if (extra.length > 0) session.send(extra, "next");
				for (const m of tail) if (m.role === "toolResult") session.deliver(m as ToolResultMessage);
			} else {
				session.send(userTurnBlocks(tail));
			}
			session.chain = t.chain[t.messages.length]!;
			session.count = t.messages.length;

			const outcome = await this.#read(session, answer, signal);
			if (outcome.kind !== "answered") {
				// The process is in an unknown state now: the next request resumes from disk.
				this.#drop(session);
				// An abort can meet the end of the process, or an error that the abort itself makes.
				if (outcome.kind === "aborted" || signal?.aborted) answer.fail("aborted", "Request was aborted");
				else answer.fail("error", outcome.error);
				return;
			}
			this.#options.onSignedIn?.(true);

			// Record the new conversation state, so a later request can resume right here.
			const message = answer.message;
			session.chain = sha(`${session.chain}\0${fingerprint(message)}`);
			session.count += 1;
			if (outcome.messageId !== undefined && session.spec.tools.length > 0) {
				const entryUuid = await session.entryUuid(outcome.messageId);
				if (entryUuid === undefined) this.#log(`no transcript entry for ${outcome.messageId}: no anchor`);
				else
					this.#options.anchors.put(session.chain, {
						sessionId: session.sessionId,
						messageId: outcome.messageId,
						folder: session.spec.folder,
						entryUuid,
					});
			}
			session.awaiting =
				message.stopReason === "toolUse"
					? new Set(message.content.filter((c): c is ToolCall => c.type === "toolCall").map((c) => c.id))
					: new Set();
			answer.done();
			if (session.spec.tools.length === 0) this.#drop(session);
		} catch (error) {
			if (session !== undefined) this.#drop(session);
			answer.fail(signal?.aborted ? "aborted" : "error", errorText(error, session?.stderr));
		} finally {
			if (session !== undefined) {
				session.busy = false;
				this.#active.delete(session);
			}
			this.#scheduleSweep();
		}
	}

	/**
	 * Closes the processes that had no event for longer than the idle time. A request may still read one that hangs: its
	 * error then makes Pi Roam send it again.
	 */
	sweep(now = Date.now()): void {
		const why = `the bridge closed it after ${Math.round(this.#idleMs / 60_000)} minutes without an event`;
		for (const s of [...this.#all]) if (now - s.lastUsed > this.#idleMs) this.#drop(s, why);
	}

	/**
	 * A sleep of the machine stops the processes and this timer, but not the clock. So the time that this timer missed is
	 * no idle time: after the wake, Claude Code goes on with its request by itself.
	 */
	#tick(): void {
		const now = Date.now();
		const missed = now - this.#lastTick - SWEEP_MS;
		this.#lastTick = now;
		if (missed > SWEEP_MS) this.#log(`the machine slept for about ${Math.round(missed / 60_000)} min`);
		if (missed > 0) for (const s of this.#all) s.lastUsed = Math.min(now, s.lastUsed + missed);
		this.sweep(now);
	}

	/**
	 * Closes every process. Settles once they all exited (Claude Code writes its last transcript entries as it ends),
	 * or after `waitMs`.
	 */
	async shutdown(waitMs = 5000): Promise<void> {
		const all = new Set([...this.#sessions, ...this.#all]);
		for (const s of all) this.#drop(s, "the bridge stopped");
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.#timer = undefined;
		await within(Promise.all([...all].map((s) => s.exited)), waitMs);
	}

	#log(text: string): void {
		this.#options.log?.(text);
	}

	/** The Claude Code process for conversation `t` (see the file's head), marked busy. */
	async #attach(t: Transcript, spec: Wanted): Promise<{ session: ClaudeSession; prefix: number; route: Route }> {
		const live = this.#liveFor(t, spec);
		if (live !== undefined) {
			live.busy = true; // before any await, so that a second request cannot take it too
			this.#active.add(live);
			live.lastUsed = Date.now();
			try {
				await live.setModel(spec.model);
			} catch (error) {
				// The caller never gets this process, so nothing else would release it.
				live.busy = false;
				this.#active.delete(live);
				this.#drop(live);
				// The process ended, or it refuses the model. The next try starts a new one with the model.
				throw new Error(`${LOST}: Claude Code did not switch to ${spec.model} (${errorText(error)})`);
			}
			return { session: live, prefix: live.count, route: "live" };
		}

		const executable = await this.#options.executable();
		let resume: SessionSpec["resume"];
		let prefix = 0;
		let route: Route = "fresh";
		// Only the last assistant message can start a resume: the messages after it go in as one user turn.
		const lastAnswer = t.messages.findLastIndex((m) => m.role === "assistant");
		if (lastAnswer >= 0) {
			prefix = lastAnswer + 1;
			const anchor = spec.tools.length > 0 ? this.#options.anchors.get(t.chain[prefix]!) : undefined;
			if (anchor !== undefined && (await this.#canResume(anchor, spec.folder))) {
				resume = { sessionId: anchor.sessionId, at: anchor.entryUuid, fork: true };
				route = "resume";
			} else {
				const { sessionId, at } = synthesizeSession(spec.folder, spec.model, t.messages.slice(0, prefix));
				resume = { sessionId, at, fork: false };
				route = "synth";
			}
		}
		const create = this.#options.createSession ?? ((s, chain, count) => new LiveSession(s, chain, count));
		const session = create({ ...spec, executable, ...(resume ? { resume } : {}) }, t.chain[prefix]!, prefix);
		session.busy = true;
		this.#active.add(session);
		this.#sessions.push(session);
		this.#all.add(session);
		void session.exited.then(() => this.#all.delete(session));
		this.#evict();
		return { session, prefix, route };
	}

	/** Whether a new process in `folder` can go on from `anchor`. Ends the process that is out of date on its session. */
	async #canResume(anchor: Anchor, folder: string): Promise<boolean> {
		if (anchor.folder !== folder) return false;
		// Another request reads that process now.
		if (this.#sessions.some((s) => s.busy && s.sessionId === anchor.sessionId)) return false;
		// Claude Code may still write its last entries, so the process ends before its transcript is read.
		for (const s of this.#sessions) if (s.sessionId === anchor.sessionId) this.#drop(s);
		await this.#waitExited(anchor.sessionId);
		if (hasEntry(folder, anchor.sessionId, anchor.entryUuid)) return true;
		this.#log(`transcript ${anchor.sessionId} is gone, or it has no entry ${anchor.entryUuid}`);
		return false;
	}

	/** A running process that can continue conversation `t`: it consumed a prefix of it, with the same settings. */
	#liveFor(t: Transcript, spec: Wanted): ClaudeSession | undefined {
		const n = t.messages.length;
		for (const s of this.#sessions) {
			// The process must have consumed a strict prefix: the new messages are what it gets now.
			if (s.dead || s.busy || s.count >= n || t.chain[s.count] !== s.chain) continue;
			if (
				s.spec.systemPrompt !== spec.systemPrompt ||
				s.spec.toolsHash !== spec.toolsHash ||
				s.spec.settingsKey !== spec.settingsKey ||
				s.spec.folder !== spec.folder
			)
				continue;
			const tail = t.messages.slice(s.count);
			if (tail.some((m) => m.role === "assistant")) continue;
			const results = new Set(tail.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : [])));
			// Within a turn, the tail answers every waiting tool call. After a turn, it has no tool results: they would
			// reach Claude Code without their calls (a resume writes them in place).
			if (s.awaiting.size > 0 ? ![...s.awaiting].every((id) => results.has(id)) : results.size > 0) continue;
			return s;
		}
		return undefined;
	}

	/** Reads Claude Code's events into `answer` until the turn ends or hands over tool calls. */
	async #read(session: ClaudeSession, answer: Answer, signal: AbortSignal | undefined): Promise<Outcome> {
		const message = answer.message;
		const content = message.content;
		/** The content index of each block of the current API response, by the response's own block index. */
		const blocks = new Map<number, number>();
		/** The JSON text of each tool call's arguments so far, by content index. */
		const json = new Map<number, string>();
		// A turn can take several API responses: Claude Code goes on by itself after an output limit, an empty
		// response or a stream that broke off. They fold into one message.
		let inResponse = false;
		let responseStart = 0;
		let messageId: string | undefined;
		let stopReason: string | null | undefined;
		let turnStop: StopReason | undefined;
		let errorKind: SDKAssistantMessageError | undefined;
		let limitResetsAt: number | undefined;
		const usage = new TurnUsage(message.usage);

		const onAbort = () => void session.interrupt();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			for (;;) {
				let m: SessionEvent | undefined;
				try {
					m = await session.events.next(signal);
				} catch {
					return { kind: "aborted" };
				}
				session.lastUsed = Date.now();
				// The Agent SDK reports no error for an exit with code 0, nor for a process that the bridge closed.
				if (m === undefined) return this.#lost(session, "exit code 0", errorKind, limitResetsAt);
				switch (m.type) {
					case "bridge_error":
						if (m.exit !== undefined) return this.#lost(session, m.exit, errorKind, limitResetsAt);
						return { kind: "failed", error: m.error };
					case "stream_event": {
						if (m.parent_tool_use_id !== null) break;
						const ev = m.event;
						switch (ev.type) {
							case "message_start":
								// The response before broke off and Claude Code retried it: its blocks go.
								if (inResponse) content.length = responseStart;
								responseStart = content.length;
								inResponse = true;
								blocks.clear();
								stopReason = undefined;
								messageId = ev.message.id;
								message.responseId = ev.message.id;
								message.responseModel = ev.message.model;
								usage.startResponse(ev.message.usage);
								answer.start();
								break;
							case "content_block_start": {
								answer.start();
								const block = blockOf(ev.content_block);
								if (block === undefined) break;
								const index = content.length;
								content.push(block);
								blocks.set(ev.index, index);
								if (block.type === "toolCall") json.set(index, "");
								answer.emit({ type: "block", index, block: { ...block } });
								break;
							}
							case "content_block_delta": {
								const index = blocks.get(ev.index);
								const block = index === undefined ? undefined : content[index];
								if (index === undefined || block === undefined) break;
								const d = ev.delta;
								if (d.type === "text_delta" && block.type === "text") {
									block.text += d.text;
									answer.emit({ type: "delta", index, delta: d.text });
								} else if (d.type === "thinking_delta" && block.type === "thinking") {
									block.thinking += d.thinking;
									answer.emit({ type: "delta", index, delta: d.thinking });
								} else if (d.type === "signature_delta" && block.type === "thinking") {
									block.thinkingSignature = (block.thinkingSignature ?? "") + d.signature;
								} else if (d.type === "input_json_delta" && block.type === "toolCall") {
									json.set(index, (json.get(index) ?? "") + d.partial_json);
									answer.emit({ type: "delta", index, delta: d.partial_json });
								}
								break;
							}
							case "content_block_stop": {
								const index = blocks.get(ev.index);
								const block = index === undefined ? undefined : content[index];
								if (index === undefined || block === undefined) break;
								if (block.type === "toolCall") {
									block.arguments = parseArguments(json.get(index));
									json.delete(index);
								}
								answer.emit({ type: "end", index, block: { ...block } });
								break;
							}
							case "message_delta":
								stopReason = ev.delta.stop_reason ?? stopReason;
								usage.update(ev.usage);
								break;
							case "message_stop":
								inResponse = false;
								usage.endResponse();
								turnStop = stopOf(stopReason);
								message.stopReason = turnStop;
								// A tool call hands the turn to Pi Roam. Claude Code may go on after any other stop, so
								// the turn ends only with its result.
								if (turnStop === "toolUse") return { kind: "answered", messageId };
								break;
						}
						break;
					}
					case "rate_limit_event": {
						const info = m.rate_limit_info;
						this.#log(
							`rate_limit status=${info.status} type=${info.rateLimitType} overage=${info.overageStatus} ` +
								`using-overage=${info.isUsingOverage === true}`,
						);
						if (info.status === "rejected") limitResetsAt = info.resetsAt;
						if (info.isUsingOverage === true && this.#options.allowUsageCredits !== true) {
							void session.interrupt();
							return { kind: "failed", error: USAGE_CREDITS_ERROR };
						}
						break;
					}
					case "system":
						if (m.subtype === "api_retry") this.#log(`api_retry attempt=${m.attempt} error=${m.error}`);
						break;
					case "assistant":
						if (m.parent_tool_use_id !== null || m.error === undefined) break;
						errorKind = m.error;
						if (!answer.started) {
							const text = m.message.content.map((c) => (c.type === "text" ? c.text : "")).join("");
							return this.#failed(errorKind, text, limitResetsAt);
						}
						break;
					case "result":
						if (m.subtype !== "success")
							return this.#failed(errorKind, m.errors.join("\n") || m.subtype, limitResetsAt);
						if (m.is_error) return this.#failed(errorKind, m.result, limitResetsAt);
						message.stopReason = turnStop ?? "stop";
						answer.start();
						return { kind: "answered", messageId };
				}
			}
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	}

	/**
	 * A process that ended before its turn did: `exit` says how, unless the bridge itself closed it. Pi Roam sends the
	 * request again, except after a failure that a new try does not change.
	 */
	#lost(
		session: ClaudeSession,
		exit: string,
		kind: SDKAssistantMessageError | undefined,
		resetsAt: number | undefined,
	): Outcome {
		const why = session.closedFor ?? exit;
		this.#log(`lost session=${session.sessionId} why=${why}`);
		const error = errorText(new Error(`Claude Code stopped in the middle of an answer (${why})`), session.stderr);
		const lasting = kind !== undefined && LASTING.has(kind);
		if (lasting || resetsAt !== undefined || SIGNED_OUT.test(session.stderr))
			return this.#failed(kind, error, resetsAt);
		return { kind: "failed", error: `${LOST}: ${error}` };
	}

	/**
	 * A failed turn, with Claude Code's text and what to do for the failures a person can fix. A failed sign-in is
	 * reported to `onSignedIn`. A reached plan limit names its reset time.
	 */
	#failed(kind: SDKAssistantMessageError | undefined, text: string, resetsAt: number | undefined): Outcome {
		if (kind === "authentication_failed" || SIGNED_OUT.test(text)) {
			this.#options.onSignedIn?.(false);
			const why = text || kind;
			return {
				kind: "failed",
				error: `Claude Code is not signed in on this machine (${why}). Run \`claude\` in a terminal, then \`/login\`.`,
			};
		}
		if (kind === "billing_error") return { kind: "failed", error: `Claude billing error: ${text || kind}` };
		if (resetsAt !== undefined) {
			// "quota exceeded" stops Pi Roam's retries: they would fail until the limit resets.
			const at = new Date(resetsAt < 1e12 ? resetsAt * 1000 : resetsAt);
			const when = at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
			return {
				kind: "failed",
				error: `Claude plan usage limit reached (quota exceeded) until ${when}. ${text}`.trim(),
			};
		}
		return { kind: "failed", error: text || `Claude Code error: ${kind ?? "unknown"}` };
	}

	/** Closes process `s`. `why` is for the error of a request that still reads it. */
	#drop(s: ClaudeSession, why?: string): void {
		s.close(why);
		this.#sessions = this.#sessions.filter((x) => x !== s);
		const exited = s.exited.finally(() => {
			if (this.#closing.get(s.sessionId) === exited) this.#closing.delete(s.sessionId);
		});
		this.#closing.set(s.sessionId, exited);
	}

	async #waitExited(sessionId: string): Promise<void> {
		const exited = this.#closing.get(sessionId);
		if (exited !== undefined) await within(exited, 10_000);
	}

	/** Keeps at most `maxSessions` idle processes. A request's own process never goes, so the pool may grow for a while. */
	#evict(): void {
		this.#sessions = this.#sessions.filter((s) => !s.dead);
		const idle = this.#sessions.filter((s) => !this.#active.has(s)).sort((a, b) => a.lastUsed - b.lastUsed);
		while (this.#sessions.length > this.#maxSessions && idle.length > 0) this.#drop(idle.shift()!);
		// The backstop: a process that left the pool without a close, or one whose busy flag outlived its request.
		const inPool = (s: ClaudeSession) => (this.#sessions.includes(s) ? 1 : 0);
		const stray = [...this.#all]
			.filter((s) => !s.dead && !this.#active.has(s))
			.sort((a, b) => inPool(a) - inPool(b) || a.lastUsed - b.lastUsed);
		while (stray.length > this.#maxSessions) this.#drop(stray.shift()!);
	}

	#scheduleSweep(): void {
		if (this.#timer !== undefined) return;
		this.#lastTick = Date.now();
		this.#timer = setInterval(() => {
			this.#tick();
			if (this.#all.size === 0 && this.#timer !== undefined) {
				clearInterval(this.#timer);
				this.#timer = undefined;
			}
		}, SWEEP_MS);
		this.#timer.unref();
	}
}

/** The answer of one request, and the events that report it. */
class Answer {
	readonly message: AssistantMessage;
	readonly emit: (event: AnswerEvent) => void;
	#started = false;

	constructor(model: string, emit: (event: AnswerEvent) => void) {
		this.emit = emit;
		this.message = {
			role: "assistant",
			content: [],
			// The worker sets the API and provider of its own model.
			api: "claude-agent-sdk",
			provider: "claude-sdk",
			model,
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

	get started(): boolean {
		return this.#started;
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		this.emit({ type: "start" });
	}

	done(): void {
		this.start();
		this.emit({ type: "done", message: this.message });
	}

	fail(reason: "error" | "aborted", text: string): void {
		this.message.stopReason = reason;
		this.message.errorMessage = text;
		this.start();
		this.emit({ type: "error", message: this.message });
	}
}

/** API usage fields as the stream reports them. */
type ApiUsage = {
	readonly input_tokens?: number | null;
	readonly output_tokens?: number | null;
	readonly cache_read_input_tokens?: number | null;
	readonly cache_creation_input_tokens?: number | null;
	readonly cache_creation?: { readonly ephemeral_1h_input_tokens?: number | null } | null;
};

/**
 * The usage of a turn over all of its API responses: the token counts add up, so the cost is right. `totalTokens` is
 * the context size of the last response, which Pi Roam reads for compaction.
 */
class TurnUsage {
	readonly #usage: Usage;
	readonly #done = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
	#now = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };

	constructor(usage: Usage) {
		this.#usage = usage;
	}

	startResponse(usage: ApiUsage | undefined): void {
		this.#now = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
		this.update(usage);
	}

	update(usage: ApiUsage | null | undefined): void {
		if (!usage) return;
		const now = this.#now;
		if (usage.input_tokens != null) now.input = usage.input_tokens;
		if (usage.output_tokens != null) now.output = usage.output_tokens;
		if (usage.cache_read_input_tokens != null) now.cacheRead = usage.cache_read_input_tokens;
		if (usage.cache_creation_input_tokens != null) now.cacheWrite = usage.cache_creation_input_tokens;
		if (usage.cache_creation?.ephemeral_1h_input_tokens != null)
			now.cacheWrite1h = usage.cache_creation.ephemeral_1h_input_tokens;
		const done = this.#done;
		const u = this.#usage;
		u.input = done.input + now.input;
		u.output = done.output + now.output;
		u.cacheRead = done.cacheRead + now.cacheRead;
		u.cacheWrite = done.cacheWrite + now.cacheWrite;
		const write1h = done.cacheWrite1h + now.cacheWrite1h;
		if (write1h > 0) u.cacheWrite1h = write1h;
		u.totalTokens = now.input + now.cacheRead + now.cacheWrite + now.output;
	}

	endResponse(): void {
		const done = this.#done;
		const now = this.#now;
		done.input += now.input;
		done.output += now.output;
		done.cacheRead += now.cacheRead;
		done.cacheWrite += now.cacheWrite;
		done.cacheWrite1h += now.cacheWrite1h;
		this.#now = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
	}
}

/** A content block as the stream starts it. */
type StreamBlock = Extract<SDKPartialAssistantMessage["event"], { type: "content_block_start" }>["content_block"];

/** A content block of the stream as a block of Pi Roam's message; none for a block type Pi Roam does not show. */
function blockOf(block: StreamBlock): Block | undefined {
	switch (block.type) {
		case "text":
			return { type: "text", text: "" };
		case "thinking":
			return { type: "thinking", thinking: "", thinkingSignature: "" };
		case "redacted_thinking":
			return { type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: block.data, redacted: true };
		case "tool_use":
			return { type: "toolCall", id: block.id, name: piToolName(block.name), arguments: {} };
		default:
			return undefined;
	}
}

/** A tool call's arguments from their JSON text: an object, else none. */
function parseArguments(text: string | undefined): JsonObject {
	if (!text) return {};
	try {
		const value: unknown = JSON.parse(text);
		// JSON.parse gives JSON values only.
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
	} catch {
		return {};
	}
}

function stopOf(reason: string | null | undefined): StopReason {
	switch (reason) {
		case "tool_use":
			return "toolUse";
		case "max_tokens":
		case "model_context_window_exceeded":
			return "length";
		default:
			return "stop";
	}
}

/** Waits for `promise`, at most `ms` milliseconds. */
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ms);
	});
	await Promise.race([promise, late]);
	clearTimeout(timer);
}
