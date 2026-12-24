// The bridge process: it runs the Claude Agent SDK for one session's worker. Pi Roam bundles each facet of a plugin,
// and the Agent SDK can't be bundled: it reads its own files on disk.
// So the worker forks this ordinary Node process from the plugin's folder (`client.ts`), with the plugin's installed
// packages, and talks to it on Node's IPC channel (`protocol.ts`). The process ends when the channel closes.
//
// Arguments: the anchor file (in the worker's private folder).

import { appendFileSync, readFileSync } from "node:fs";
import type { PlanReport, PlanWindow } from "../contract.ts";
import { AnchorRegistry } from "./anchors.ts";
import { claudeExecutable } from "./claude.ts";
import { resolveConfig } from "./config.ts";
import type { AnswerEvent, FromBridge, ToBridge } from "./protocol.ts";
import { ClaudeCodeProvider, LOST } from "./provider.ts";
import { type Relay, startRelay } from "./relay.ts";

const anchorFile = process.argv[2];
if (anchorFile === undefined || process.send === undefined) {
	process.stderr.write("claude-sub bridge: start it from the plugin's worker, with the anchor file\n");
	process.exit(2);
}

const config = resolveConfig(process.env);
const debugFile = config.debug;
const log =
	debugFile === undefined
		? undefined
		: (text: string) => {
				try {
					appendFileSync(debugFile, `${new Date().toISOString()} ${text}\n`);
				} catch {
					// A debug log that can't be written must not stop a request.
				}
			};

/** The app name the Agent SDK reports: the package's name and version. */
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
	name: string;
	version: string;
};

function send(message: FromBridge): void {
	if (process.connected) process.send?.(message);
}

/** What the bridge knows about the plan now. The worker gets each change. */
let plan: PlanReport = {};

function updatePlan(change: PlanReport): void {
	const next = { ...plan, ...change };
	if (planKey(next) === planKey(plan)) return;
	plan = next;
	send({ type: "plan", plan });
}

/** What the plan shows: the login, and each window's whole percent, reset time and status. */
function planKey(report: PlanReport): string {
	const window = (w: PlanWindow | undefined) => w && [Math.round(w.used * 100), w.resetsAt, w.status];
	return JSON.stringify([report.signedIn, window(report.fiveHour), window(report.sevenDay)]);
}

// One relay for all Claude Code processes, started at the first request.
let relay: Promise<Relay> | undefined;
const relayUrl = !config.relay
	? undefined
	: async () => {
			relay ??= startRelay({
				upstream: process.env.ANTHROPIC_BASE_URL,
				...(log ? { log } : {}),
				// Usage headers come only with an answer, so Claude Code is signed in.
				onPlan: (usage) => updatePlan({ ...usage, signedIn: true }),
			}).catch((error: unknown) => {
				relay = undefined;
				throw error;
			});
			return (await relay).url;
		};

const provider = new ClaudeCodeProvider({
	anchors: new AnchorRegistry(anchorFile),
	clientApp: `${pkg.name}/${pkg.version}`,
	executable: claudeExecutable({
		env: process.env,
		...(config.executable ? { chosen: config.executable } : {}),
		...(log ? { log } : {}),
	}),
	...(config.maxSessions ? { maxSessions: config.maxSessions } : {}),
	...(config.idleMinutes ? { idleMs: config.idleMinutes * 60_000 } : {}),
	...(relayUrl ? { relayUrl } : {}),
	allowUsageCredits: config.allowUsageCredits,
	...(log ? { log } : {}),
	onSignedIn: (signedIn) => updatePlan({ signedIn }),
});

/** The requests under way, by id. */
const requests = new Map<number, AbortController>();

/** The bridge ends its Claude Code processes and then itself. */
let ending = false;

/**
 * Sends an event of request `id` to the worker. A bridge that ends keeps the losses of its own processes back: the
 * worker fails the requests under way once this process is gone. Pi Roam sends them again then, and they get a new
 * bridge. Any earlier, they would come back to this one.
 */
function report(id: number, event: AnswerEvent): void {
	const lost =
		event.type === "error" && event.message.stopReason === "error" && event.message.errorMessage?.startsWith(LOST);
	if (ending && lost) return;
	send({ type: "event", id, event });
}

process.on("message", (message: ToBridge) => {
	if (message.type === "abort") {
		requests.get(message.id)?.abort();
		return;
	}
	// A request that comes while the bridge ends fails in the worker too (see `report`).
	if (message.type !== "request" || ending) return;
	const { id, request } = message;
	const controller = new AbortController();
	requests.set(id, controller);
	void provider.request(request, (event) => report(id, event), controller.signal).finally(() => requests.delete(id));
});

/** Ends the bridge: its Claude Code processes first, so they finish their transcripts, then the relay. */
function end(code: number, why: string): void {
	if (ending) return;
	ending = true;
	log?.(`the bridge ends: ${why}, requests=${requests.size}`);
	process.exitCode = code;
	const closing = relay;
	relay = undefined;
	void provider
		.shutdown()
		.then(() => closing?.then((r) => r.close()))
		.catch(() => {})
		.finally(() => process.exit(code));
	// A last bound, whatever hangs.
	setTimeout(() => process.exit(code), 10_000).unref();
}

process.on("disconnect", () => end(0, "the worker is gone"));
process.on("SIGTERM", () => end(0, "SIGTERM"));
process.on("SIGINT", () => end(0, "SIGINT"));
process.on("uncaughtException", (error) => {
	process.stderr.write(`claude-sub bridge: ${error.stack ?? String(error)}\n`);
	end(1, "an uncaught exception");
});
process.on("unhandledRejection", (error) => {
	process.stderr.write(`claude-sub bridge: unhandled rejection: ${String(error)}\n`);
});
