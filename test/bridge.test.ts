// The real bridge process (`bridge/main.ts`), without Claude Code: it starts under plain Node, answers on the IPC channel,
// refuses a conversation it can't continue, says when Claude Code is missing, and ends when the channel closes. And its
// settings from the environment.

import assert from "node:assert/strict";
import { type ChildProcess, fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "../bridge/config.ts";
import type { AnswerEvent, ClaudeRequest, FromBridge, ToBridge } from "../bridge/protocol.ts";

const MAIN = fileURLToPath(new URL("../bridge/main.ts", import.meta.url));

function start(args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
	return fork(MAIN, args, {
		execArgv: [],
		stdio: ["ignore", "ignore", "pipe", "ipc"],
		serialization: "advanced",
		env: { ...process.env, PI_CLAUDE_SDK_RELAY: "0", ...env },
	});
}

/** Sends `messages` to `child` as one request, and answers its events up to `done` or `error`. */
async function ask(child: ChildProcess, messages: ClaudeRequest["messages"]): Promise<AnswerEvent[]> {
	const events: AnswerEvent[] = [];
	const done = new Promise<void>((resolve, reject) => {
		child.on("message", (m: FromBridge) => {
			if (m.type !== "event" || m.id !== 7) return;
			events.push(m.event);
			if (m.event.type === "done" || m.event.type === "error") resolve();
		});
		// A bridge that can't start (a syntax error, a missing package) exits at once.
		child.once("exit", (code) => reject(new Error(`the bridge exited (${code}) before it answered`)));
	});
	const request: ClaudeRequest = {
		model: "claude-haiku-4-5",
		maxTokens: 100,
		contextWindow: 200_000,
		systemPrompt: "",
		tools: [],
		messages,
		thinking: { type: "disabled" },
		noCache: false,
		folder: tmpdir(),
	};
	child.send({ type: "request", id: 7, request } satisfies ToBridge);
	await done;
	return events;
}

const exited = (child: ChildProcess) =>
	new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));

describe("bridge process", () => {
	it("refuses a conversation that ends with an answer, without Claude Code", async (t) => {
		const temp = mkdtempSync(join(tmpdir(), "claude-sub-bridge-"));
		t.after(() => rmSync(temp, { recursive: true, force: true }));
		const child = start([join(temp, "anchors.jsonl")]);
		const events = await ask(child, []);
		assert.deepEqual(
			events.map((e) => e.type),
			["start", "error"],
		);
		const end = events[1] as Extract<AnswerEvent, { type: "error" }>;
		assert.match(end.message.errorMessage ?? "", /must end with a user message/);
		child.disconnect();
		assert.equal(await exited(child), 0, "it ends when the channel closes");
	});

	it("says what to do when Claude Code is not installed", async (t) => {
		const temp = mkdtempSync(join(tmpdir(), "claude-sub-bridge-"));
		t.after(() => rmSync(temp, { recursive: true, force: true }));
		const none = { PATH: "", HOME: temp, USERPROFILE: temp, PI_CLAUDE_SDK_CLAUDE_PATH: "" };
		const child = start([join(temp, "anchors.jsonl")], none);
		const end = (await ask(child, [{ role: "user", content: "Hello", timestamp: 1 }])).at(-1);
		assert.ok(end?.type === "error");
		assert.match(end.message.errorMessage ?? "", /^Claude Code is not installed on this machine/);
		child.disconnect();
		assert.equal(await exited(child), 0);
	});

	it("refuses to start without its anchor file", async () => {
		const child = start([]);
		assert.equal(await exited(child), 2);
	});
});

describe("configuration", () => {
	it("reads the settings from the environment, in their ranges", () => {
		assert.deepEqual(resolveConfig({}), { relay: true, allowUsageCredits: false });
		assert.deepEqual(
			resolveConfig({
				PI_CLAUDE_SDK_CLAUDE_PATH: "/usr/bin/claude",
				PI_CLAUDE_SDK_MAX_SESSIONS: "5",
				PI_CLAUDE_SDK_IDLE_MINUTES: "30",
				PI_CLAUDE_SDK_RELAY: "0",
				PI_CLAUDE_SDK_ALLOW_USAGE_CREDITS: "1",
				PI_CLAUDE_SDK_DEBUG: "/tmp/claude-sub.log",
			}),
			{
				executable: "/usr/bin/claude",
				maxSessions: 5,
				idleMinutes: 30,
				relay: false,
				allowUsageCredits: true,
				debug: "/tmp/claude-sub.log",
			},
		);
		for (const bad of ["lots", "0", "17", "-1", "0.5", " "])
			assert.equal(resolveConfig({ PI_CLAUDE_SDK_MAX_SESSIONS: bad }).maxSessions, undefined, bad);
		for (const bad of ["lots", "0", "1441", "-1", "0.5"])
			assert.equal(resolveConfig({ PI_CLAUDE_SDK_IDLE_MINUTES: bad }).idleMinutes, undefined, bad);
		assert.equal(resolveConfig({ PI_CLAUDE_SDK_IDLE_MINUTES: "1440" }).idleMinutes, 1440);
	});
});
