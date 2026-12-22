// A stand-in for `bridge/main.ts`: it answers each request from the request itself, without Claude Code.
// - A request whose last message is "hold" waits for its abort, then reports the abort.
// - A request whose last message is "crash" makes the process exit with an error line.
// - Every other request answers with the request's folder, model and thinking as JSON text, in two pieces.

import type { AnswerEvent, FromBridge, ToBridge } from "../../bridge/protocol.ts";

function send(message: FromBridge): void {
	if (process.connected) process.send?.(message);
}

function event(id: number, e: AnswerEvent): void {
	send({ type: "event", id, event: e });
}

const usage = {
	input: 10,
	output: 20,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 30,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function message(text: string, stopReason: "stop" | "aborted", errorMessage?: string) {
	return {
		role: "assistant" as const,
		content: text ? [{ type: "text" as const, text }] : [],
		api: "claude-agent-sdk",
		provider: "claude-sdk",
		model: "claude-test",
		usage,
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		timestamp: Date.now(),
	};
}

const held = new Set<number>();

process.on("message", (m: ToBridge) => {
	if (m.type === "abort") {
		if (!held.delete(m.id)) return;
		event(m.id, { type: "error", message: message("", "aborted", "Request was aborted") });
		return;
	}
	const last = m.request.messages.at(-1);
	const said = last?.role === "user" && typeof last.content === "string" ? last.content : "";
	if (said === "hold") {
		held.add(m.id);
		event(m.id, { type: "start" });
		return;
	}
	if (said === "crash") {
		process.stderr.write("fake bridge: a crash for the test\n");
		process.exit(3);
	}
	if (said === "plan") send({ type: "plan", plan: { signedIn: true, fiveHour: { used: 0.25 } } });
	const text = JSON.stringify({
		folder: m.request.folder,
		model: m.request.model,
		thinking: m.request.thinking,
		systemPrompt: m.request.systemPrompt,
		roles: m.request.messages.map((x) => x.role),
	});
	const half = Math.floor(text.length / 2);
	event(m.id, { type: "start" });
	event(m.id, { type: "block", index: 0, block: { type: "text", text: "" } });
	event(m.id, { type: "delta", index: 0, delta: text.slice(0, half) });
	event(m.id, { type: "delta", index: 0, delta: text.slice(half) });
	event(m.id, { type: "end", index: 0, block: { type: "text", text } });
	event(m.id, { type: "done", message: message(text, "stop") });
});
