// A loopback HTTP relay between Claude Code and Anthropic. It forwards every request and response unchanged,
// credentials included, with two exceptions: it removes Claude Code's session-context reminder (it holds the account
// email) from Messages requests, and it reads the plan usage from the response headers. Only callers that know its
// random path prefix are served. It logs counts and Anthropic's rate-limit headers, and only with the debug log on.

import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import type { PlanReport, PlanWindow } from "../contract.ts";

/**
 * Claude Code's session-context reminder: the account email (and, outside Pi Roam, project and git status). Every
 * request has it, as a text block of its own: in the first user message, or in the last one when a new process goes on
 * from a transcript that the bridge wrote. When that message is a tool result, it stands behind the tool's own blocks.
 * Its three headers are those of Claude Code 2.1.355: the first one, a change, and a re-read.
 */
const SESSION_CONTEXT =
	/^<system-reminder>\n(?:As you answer the user's questions, you can use the following context:|The session context (?:was re-read|has changed)[^\n]*)\n[\s\S]*<\/system-reminder>\s*$/;

export function isSessionContextReminder(text: string): boolean {
	return SESSION_CONTEXT.test(text) && text.indexOf("<system-reminder>", 1) === -1;
}

type Block = { type?: unknown; text?: unknown; content?: unknown; cache_control?: unknown };

/**
 * Removes Claude Code's session-context reminders from the user messages of a Messages request body, in place. Answers
 * the number of blocks removed.
 */
export function stripSessionContext(body: unknown): number {
	const messages = (body as { messages?: unknown } | null)?.messages;
	if (!Array.isArray(messages)) return 0;
	let removed = 0;
	for (const m of messages as { role?: unknown; content?: unknown }[]) {
		if (m?.role !== "user" || !Array.isArray(m.content)) continue;
		// A tool result's first block is the tool's own (the bridge sends no empty result): only later ones can go.
		for (const b of m.content as Block[]) if (b?.type === "tool_result") removed += dropReminders(b, 1);
		removed += dropReminders(m, 0);
	}
	return removed;
}

/**
 * Removes the reminders among the content blocks of `holder` (a message or a tool result) from index `from` on. The
 * cache breakpoint of a removed block moves to a neighbour, so the cached prefix stays where Claude Code put it.
 */
function dropReminders(holder: { content?: unknown }, from: number): number {
	if (!Array.isArray(holder.content)) return 0;
	const blocks = holder.content as Block[];
	const drop = blocks.map(
		(b, i) => i >= from && b?.type === "text" && typeof b.text === "string" && isSessionContextReminder(b.text),
	);
	// The content keeps at least one block: one that holds only the reminder stays as it is.
	if (!drop.some(Boolean) || drop.every(Boolean)) return 0;
	for (let i = 0; i < blocks.length; i++) {
		if (!drop[i] || !blocks[i]!.cache_control) continue;
		let j = i - 1;
		while (j >= 0 && drop[j]) j--;
		if (j < 0) {
			j = i + 1;
			while (j < blocks.length && drop[j]) j++;
		}
		if (j < blocks.length && !blocks[j]!.cache_control) blocks[j]!.cache_control = blocks[i]!.cache_control;
	}
	holder.content = blocks.filter((_, i) => !drop[i]);
	return drop.filter(Boolean).length;
}

/** `body` without the session-context reminder when it is a Messages request that holds one. */
export function rewriteBody(path: string, body: Buffer): { body: Buffer; removed: number } {
	if (!/^\/v1\/messages(?:\/count_tokens)?(?:\?|$)/.test(path) || body.length === 0) return { body, removed: 0 };
	let json: unknown;
	try {
		json = JSON.parse(body.toString("utf8"));
	} catch {
		return { body, removed: 0 };
	}
	const removed = stripSessionContext(json);
	return removed > 0 ? { body: Buffer.from(JSON.stringify(json), "utf8"), removed } : { body, removed: 0 };
}

/** The 5-hour and 7-day windows of Anthropic's `anthropic-ratelimit-unified-*` headers; none when it sent neither. */
export function planHeaders(headers: http.IncomingHttpHeaders): PlanReport | undefined {
	const fiveHour = planWindow(headers, "5h");
	const sevenDay = planWindow(headers, "7d");
	if (fiveHour === undefined && sevenDay === undefined) return undefined;
	return { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) };
}

const STATUSES = new Set(["allowed", "allowed_warning", "rejected"]);

function planWindow(headers: http.IncomingHttpHeaders, window: string): PlanWindow | undefined {
	const header = (name: string) => {
		const value = headers[`anthropic-ratelimit-unified-${window}-${name}`];
		return Array.isArray(value) ? value[0] : value;
	};
	const used = Number.parseFloat(header("utilization") ?? "");
	if (!Number.isFinite(used)) return undefined;
	const reset = Number.parseInt(header("reset") ?? "", 10);
	const status = header("status");
	return {
		used,
		...(Number.isFinite(reset) ? { resetsAt: reset * 1000 } : {}),
		...(status !== undefined && STATUSES.has(status) ? { status: status as PlanWindow["status"] } : {}),
	};
}

const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-connection",
	"transfer-encoding",
	"upgrade",
	"te",
	"trailer",
	"host",
	"content-length",
]);

export interface Relay {
	/** The base URL for Claude Code's `ANTHROPIC_BASE_URL`. */
	readonly url: string;
	close(): Promise<void>;
}

export interface RelayOptions {
	/** Where requests go: an inherited `ANTHROPIC_BASE_URL`, else api.anthropic.com. */
	readonly upstream?: string;
	readonly log?: (text: string) => void;
	/** Gets the plan usage of every Messages response that has it. */
	readonly onPlan?: (plan: PlanReport) => void;
}

export async function startRelay(options: RelayOptions = {}): Promise<Relay> {
	const upstream = new URL(options.upstream || "https://api.anthropic.com");
	const client = upstream.protocol === "http:" ? http : https;
	const agent = new client.Agent({ keepAlive: true });
	const base = upstream.pathname.replace(/\/+$/, "");
	const prefix = `/${randomBytes(16).toString("hex")}`;

	const server = http.createServer((req, res) => {
		const url = req.url ?? "";
		if (url !== prefix && !url.startsWith(`${prefix}/`)) {
			res.writeHead(404).end();
			return;
		}
		const path = url.slice(prefix.length) || "/";
		const messages = path.startsWith("/v1/messages");
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("error", () => res.destroy());
		req.on("end", () => {
			const { body, removed } = rewriteBody(path, Buffer.concat(chunks));
			const headers: http.OutgoingHttpHeaders = {};
			for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP_BY_HOP.has(k)) headers[k] = v;
			headers.host = upstream.host;
			if (body.length > 0 || (req.method !== "GET" && req.method !== "HEAD"))
				headers["content-length"] = String(body.length);
			const up = client.request(
				{
					protocol: upstream.protocol,
					hostname: upstream.hostname,
					port: upstream.port || undefined,
					path: base + path,
					method: req.method,
					headers,
					agent,
				},
				(upRes) => {
					if (messages) {
						const plan = planHeaders(upRes.headers);
						if (plan !== undefined) {
							try {
								options.onPlan?.(plan);
							} catch {
								// A listener's failure must not break the request.
							}
						}
						const h = upRes.headers;
						options.log?.(
							`relay ${req.method} ${path.split("?")[0]} status=${upRes.statusCode} removed=${removed} ` +
								`claim=${h["anthropic-ratelimit-unified-representative-claim"] ?? "-"} ` +
								`overage=${h["anthropic-ratelimit-unified-overage-status"] ?? "-"} ` +
								`overage-in-use=${h["anthropic-ratelimit-unified-overage-in-use"] ?? "-"}`,
						);
					}
					const out: http.OutgoingHttpHeaders = {};
					for (const [k, v] of Object.entries(upRes.headers))
						if (v !== undefined && k !== "connection" && k !== "keep-alive") out[k] = v;
					res.writeHead(upRes.statusCode ?? 502, out);
					upRes.pipe(res);
					upRes.on("error", () => res.destroy());
				},
			);
			up.on("error", (e) => {
				if (res.destroyed) return;
				if (res.headersSent) {
					res.destroy(e);
					return;
				}
				res.writeHead(502, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						type: "error",
						error: { type: "api_error", message: `claude-sub relay: upstream connection error: ${e.message}` },
					}),
				);
			});
			// Claude Code gave up on the request (an abort, a retry): stop the upstream call too.
			res.on("close", () => {
				if (!res.writableFinished) up.destroy();
			});
			up.end(body);
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	server.unref();
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}${prefix}`,
		close: () =>
			new Promise<void>((resolve) => {
				agent.destroy();
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}
