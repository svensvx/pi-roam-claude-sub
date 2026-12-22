// The Claude Agent SDK host process. A Pi Roam plugin facet is bundled: it cannot contain the SDK,
// which reads files through import.meta.url, and it has no pi-ai runtime. So the worker facet runs
// this ordinary Node process from the plugin folder (with the plugin's installed dependencies) and
// talks to it over Node's IPC channel. One helper per worker holds the Claude Code process pool,
// the reminder relay and the debug log; it exits when its IPC channel closes.

import { appendFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { resolveConfig } from "../src/config.ts";
import { ClaudeSdkProvider, type ClaudeStreamOptions } from "../src/provider.ts";
import { type Relay, startRelay } from "../src/relay.ts";
import { formatUsage, type PlanUsage, parseUsageHeaders } from "../src/usage.ts";
import type { BridgeToHelper, HelperToBridge } from "./protocol.ts";

const config = resolveConfig(process.env);
const debug = config.debug
	? (msg: string) => appendFileSync(config.debug as string, `${new Date().toISOString()} ${msg}\n`)
	: undefined;

// Plan usage from the last Messages response, logged when the debug log is on.
let usage: PlanUsage | undefined;
const onMessagesResponse = (headers: IncomingHttpHeaders) => {
	const now = parseUsageHeaders(headers);
	if (now === undefined) return;
	usage = now;
	debug?.(`usage ${formatUsage(now).text}`);
};

// One relay for all Claude Code processes, started on first use.
let relay: Promise<Relay> | undefined;
const relayUrl = !config.relay
	? undefined
	: async () => {
			relay ??= startRelay({
				upstream: process.env.ANTHROPIC_BASE_URL,
				debug,
				onMessagesResponse,
			}).catch((error) => {
				relay = undefined;
				throw error;
			});
			return (await relay).url;
		};

const impl = new ClaudeSdkProvider({
	...(config.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: config.pathToClaudeCodeExecutable } : {}),
	...(config.maxSessions !== undefined ? { maxSessions: config.maxSessions } : {}),
	...(config.idleMinutes !== undefined ? { idleMs: config.idleMinutes * 60_000 } : {}),
	...(relayUrl !== undefined ? { relayUrl } : {}),
	allowUsageCredits: config.allowUsageCredits,
	debug,
});

const controllers = new Map<number, AbortController>();

function send(message: HelperToBridge): void {
	if (process.connected) process.send?.(message as never);
}

function shutdown(): void {
	impl.shutdown();
	const closing = relay;
	relay = undefined;
	void closing?.then((started) => started.close()).catch(() => {});
}

process.on("message", (message: BridgeToHelper) => {
	if (message.type === "abort") {
		controllers.get(message.id)?.abort();
		return;
	}
	if (message.type !== "stream") return;
	const controller = new AbortController();
	controllers.set(message.id, controller);
	const options: ClaudeStreamOptions = {
		...(message.options as ClaudeStreamOptions),
		signal: controller.signal,
	};
	void (async () => {
		try {
			// The model and transcript context are pi-ai's JSON values, as the worker sent them.
			const stream = impl.streamSimple(message.model as never, message.context as never, options);
			for await (const event of stream) send({ type: "event", id: message.id, event });
			send({ type: "end", id: message.id });
		} catch (error) {
			send({
				type: "failure",
				id: message.id,
				message: error instanceof Error ? error.message : String(error),
			});
		} finally {
			controllers.delete(message.id);
		}
	})();
});

process.on("disconnect", () => {
	shutdown();
	process.exit(0);
});
process.on("SIGTERM", () => {
	shutdown();
	process.exit(0);
});
process.on("uncaughtException", (error) => {
	process.stderr.write(`svx.claude-sub bridge: ${error.stack ?? error}\n`);
	shutdown();
	process.exit(1);
});
process.on("unhandledRejection", (error) => {
	process.stderr.write(`svx.claude-sub bridge: unhandled rejection: ${String(error)}\n`);
});

send({ type: "ready" });

void usage;
