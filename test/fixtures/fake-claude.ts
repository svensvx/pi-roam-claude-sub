// A stand-in for the Claude Code executable, as the Agent SDK starts it: stream-json on both sides, no account and no
// network. The file that FAKE_CLAUDE_STEPS names holds what it does, one word per line. Each user message, in whichever
// process, takes the next line:
// - "answer" (also with no line left): it answers "OK".
// - "hold": it starts an answer and never ends it.
// - "exit:<code>" and "signal:<name>": it starts an answer, then its process ends that way.

import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
	console.log("2.1.999 (Claude Code)");
	process.exit(0);
}

const stepsFile = process.env.FAKE_CLAUDE_STEPS;

function nextStep(): string {
	if (stepsFile === undefined) return "answer";
	const [step, ...rest] = readFileSync(stepsFile, "utf8").split("\n");
	writeFileSync(stepsFile, rest.join("\n"));
	return step || "answer";
}

const session_id = "00000000-0000-4000-8000-000000000000";

/** Writes one message. `then` runs once it is out: an exit before that would lose it. */
function send(message: object, then?: () => void): void {
	process.stdout.write(`${JSON.stringify({ ...message, session_id, uuid: crypto.randomUUID() })}\n`, then);
}

const event = (data: object, then?: () => void) =>
	send({ type: "stream_event", event: data, parent_tool_use_id: null }, then);

const usage = { input_tokens: 1, output_tokens: 1 };

function start(then?: () => void): void {
	event({ type: "message_start", message: { id: "msg_1", model: "claude-test", usage } });
	event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
	event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } }, then);
}

function answer(): void {
	start();
	event({ type: "content_block_stop", index: 0 });
	event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage });
	event({ type: "message_stop" });
	send({ type: "result", subtype: "success", is_error: false, result: "OK" });
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
	const message = JSON.parse(line) as { type: string; request_id?: string };
	if (message.type === "control_request") {
		send({
			type: "control_response",
			response: { subtype: "success", request_id: message.request_id, response: {} },
		});
		return;
	}
	if (message.type !== "user") return;
	const [step, value = ""] = nextStep().split(":");
	if (step === "exit") start(() => process.exit(Number(value)));
	else if (step === "signal") start(() => process.kill(process.pid, value));
	else if (step === "hold") start();
	else answer();
});
input.on("close", () => process.exit(0));
