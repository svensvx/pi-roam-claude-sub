// The bridge against real Claude Code on this machine's login. It runs only with CLAUDE_SUB_LIVE=1 (`bun run
// test:live`): about 4 small requests of Claude Haiku on the plan. It checks one answer, a tool round on the live
// process, a resume after the process closed, the plan report from the relay, and the absence of the account email.
// It removes the Claude Code transcripts it made.

import assert from "node:assert/strict";
import { type ChildProcess, fork } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-roam/v1/worker";
import { projectDir } from "../bridge/history.ts";
import type { ClaudeRequest, FromBridge, ToBridge, TurnMessage } from "../bridge/protocol.ts";
import type { PlanReport } from "../contract.ts";

const LIVE = process.env.CLAUDE_SUB_LIVE === "1";
const MAIN = fileURLToPath(new URL("../bridge/main.ts", import.meta.url));
const MODEL = process.env.CLAUDE_SUB_LIVE_MODEL ?? "claude-haiku-4-5";
const ECHO = {
	name: "echo",
	description: "Returns its text.",
	parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
};

describe("live: the bridge with Claude Code", { skip: !LIVE && "set CLAUDE_SUB_LIVE=1 to run it" }, () => {
	const folder = mkdtempSync(join(tmpdir(), "claude-sub-live-"));
	const log = join(folder, "debug.log");
	let child: ChildProcess;
	let nextId = 1;
	const plans: PlanReport[] = [];
	const waiting = new Map<number, (message: AssistantMessage) => void>();

	before(() => {
		child = fork(MAIN, [join(folder, "anchors.jsonl")], {
			execArgv: [],
			stdio: ["ignore", "ignore", "inherit", "ipc"],
			serialization: "advanced",
			env: { ...process.env, PI_CLAUDE_SDK_DEBUG: log, PI_CLAUDE_SDK_IDLE_MINUTES: "1" },
		});
		child.on("message", (m: FromBridge) => {
			if (m.type === "plan") plans.push(m.plan);
			else if (m.event.type === "done" || m.event.type === "error") waiting.get(m.id)?.(m.event.message);
		});
	});

	after(async () => {
		// The bridge ends its Claude Code processes before it exits: their transcripts are complete then.
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.disconnect();
		await exited;
		rmSync(projectDir(folder), { recursive: true, force: true });
		rmSync(folder, { recursive: true, force: true });
	});

	function ask(messages: TurnMessage[], tools = [ECHO]): Promise<AssistantMessage> {
		const id = nextId++;
		const request: ClaudeRequest = {
			model: MODEL,
			maxTokens: 2000,
			contextWindow: 200_000,
			systemPrompt: "You are a test assistant. Follow the instructions exactly.",
			tools,
			messages,
			thinking: { type: "disabled" },
			noCache: false,
			folder,
		};
		return new Promise((resolve) => {
			waiting.set(id, resolve);
			child.send({ type: "request", id, request } satisfies ToBridge);
		});
	}

	const user = (content: string): TurnMessage => ({ role: "user", content, timestamp: Date.now() });
	const text = (m: AssistantMessage) => m.content.map((c) => (c.type === "text" ? c.text : "")).join("");

	it("answers, runs a tool round on the live process, and resumes after the process closed", async () => {
		const history: TurnMessage[] = [
			user("Call the echo tool with the text 'pi roam'. Then reply with the tool's result only."),
		];
		const first = await ask(history);
		assert.equal(first.stopReason, "toolUse", first.errorMessage);
		const call = first.content.find((c): c is ToolCall => c.type === "toolCall");
		assert.equal(call?.name, "echo");
		history.push(first, {
			role: "toolResult",
			toolCallId: call!.id,
			toolName: "echo",
			content: [{ type: "text", text: String(call!.arguments.text) }],
			isError: false,
			timestamp: Date.now(),
		});
		const second = await ask(history);
		assert.equal(second.stopReason, "stop", second.errorMessage);
		assert.match(text(second), /pi roam/i);

		// A new process (other tools) continues the same conversation from Claude Code's transcript.
		history.push(second, user("Reply with exactly: OK"));
		const third = await ask(history, [{ ...ECHO, description: "Returns its text again." }]);
		assert.equal(third.stopReason, "stop", third.errorMessage);
		assert.match(text(third), /OK/);

		const lines = readFileSync(log, "utf8").split("\n");
		if (process.env.CLAUDE_SUB_LIVE_LOG === "1") console.log(lines.join("\n"));
		const routes = lines.flatMap((l) => /route=(\w+)/.exec(l)?.[1] ?? []);
		assert.deepEqual(routes, ["fresh", "live", "resume"]);
		const relayed = lines.filter((l) => / relay POST \/v1\/messages /.test(l));
		assert.ok(relayed.length >= 3, "the requests went through the relay");
		assert.ok(
			relayed.every((l) => / removed=1 /.test(l)),
			"the relay removed the account email from every request",
		);
		assert.ok(
			relayed.every((l) => !/ overage-in-use=true/.test(l)),
			"no request went to usage credits",
		);
	});

	it("reports the login and the plan windows from the relay", () => {
		assert.ok(plans.length > 0, "a plan report came");
		const last = plans.at(-1)!;
		assert.equal(last.signedIn, true);
		assert.ok(last.fiveHour !== undefined || last.sevenDay !== undefined, JSON.stringify(last));
	});
});
