// A stand-in for `bridge/main.ts` in tests: answers each stream from the request itself.

type Msg = {
	readonly type: string;
	readonly id?: number;
	readonly options?: { reasoning?: string; cwd?: string };
	readonly context?: { messages?: { role?: string; sections?: Record<string, string> }[] };
};

function send(message: unknown): void {
	if (process.connected) process.send?.(message as never);
}

function output(stopReason: string, message?: { text?: string; errorMessage?: string }): Record<string, unknown> {
	return {
		role: "assistant",
		content: message?.text ? [{ type: "text", text: message.text }] : [],
		api: "claude-agent-sdk",
		provider: "claude-sdk",
		model: "claude-test",
		usage: {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		...(message?.errorMessage ? { errorMessage: message.errorMessage } : {}),
		timestamp: Date.now(),
	};
}

const held = new Set<number>();

process.on("message", (msg: Msg) => {
	if (msg.type === "abort" && msg.id !== undefined) {
		if (!held.delete(msg.id)) return;
		const error = output("aborted", { errorMessage: "Request was aborted" });
		send({ type: "event", id: msg.id, event: { type: "start", partial: error } });
		send({ type: "event", id: msg.id, event: { type: "error", reason: "aborted", error } });
		send({ type: "end", id: msg.id });
		return;
	}
	if (msg.type !== "stream" || msg.id === undefined) return;
	const id = msg.id;
	if (msg.options?.reasoning === "hold") {
		held.add(id);
		return;
	}
	const text = JSON.stringify({
		cwd: msg.options?.cwd,
		reasoning: msg.options?.reasoning,
		firstRole: msg.context?.messages?.[0]?.role,
	});
	const message = output("stop", { text });
	send({ type: "event", id, event: { type: "start", partial: message } });
	send({ type: "event", id, event: { type: "done", reason: "stop", message } });
	send({ type: "end", id });
});

send({ type: "ready" });
