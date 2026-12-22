// biome-ignore-all lint/suspicious/noExplicitAny: ported from pi-claude-sub (SDK frames and Anthropic request blocks are untyped JSON).
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";

/**
 * Claude Code's session-context reminder: the account email (and, outside pi, project and git
 * status). Claude Code adds it to the first user message of every request as its own text block.
 * Its three headers are those of Claude Code 2.1.304: first announcement, change and re-read.
 */
const SESSION_CONTEXT =
	/^<system-reminder>\n(?:As you answer the user's questions, you can use the following context:|The session context (?:was re-read|has changed)[^\n]*)\n[\s\S]*<\/system-reminder>\s*$/;

export function isSessionContextReminder(text: string): boolean {
	return SESSION_CONTEXT.test(text) && text.indexOf("<system-reminder>", 1) === -1;
}

/**
 * Remove Claude Code's session-context reminders from the user messages of an Anthropic Messages
 * request body, in place. A removed block's cache breakpoint moves to its neighbour, so the cache
 * prefix stays where Claude Code put it. Returns the number of removed blocks.
 */
export function stripSessionContext(body: any): number {
	let removed = 0;
	for (const m of Array.isArray(body?.messages) ? body.messages : []) {
		if (m?.role !== "user" || !Array.isArray(m.content)) continue;
		const blocks: any[] = m.content;
		const drop = blocks.map(
			(b) => b?.type === "text" && typeof b.text === "string" && isSessionContextReminder(b.text),
		);
		// A user message must keep at least one block; one that held only the reminder is left alone.
		if (!drop.some(Boolean) || drop.every(Boolean)) continue;
		for (let i = 0; i < blocks.length; i++) {
			if (!drop[i] || !blocks[i].cache_control) continue;
			let j = i - 1;
			while (j >= 0 && drop[j]) j--;
			if (j < 0) {
				j = i + 1;
				while (j < blocks.length && drop[j]) j++;
			}
			if (j < blocks.length && !blocks[j].cache_control) blocks[j].cache_control = blocks[i].cache_control;
		}
		m.content = blocks.filter((_, i) => !drop[i]);
		removed += blocks.length - m.content.length;
	}
	return removed;
}

/** Rewrite a request body if it is a Messages request that carries a session-context reminder. */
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
	/** Base URL for Claude Code's ANTHROPIC_BASE_URL. */
	readonly url: string;
	close(): Promise<void>;
}

export interface RelayOptions {
	/** Where requests go: the inherited ANTHROPIC_BASE_URL, else api.anthropic.com. */
	upstream?: string;
	debug?: (msg: string) => void;
	/** Receives the response headers of every Messages request, for the plan usage in the footer. */
	onMessagesResponse?: (headers: http.IncomingHttpHeaders) => void;
}

/**
 * A loopback HTTP relay between Claude Code and Anthropic. It forwards every request unchanged,
 * credentials included, except that it removes Claude Code's session-context reminder from
 * Messages requests. Only callers that know the random path prefix are served. Nothing is logged
 * except counts and Anthropic's rate-limit headers, and only with debug on.
 */
export async function startRelay(opts: RelayOptions = {}): Promise<Relay> {
	const upstream = new URL(opts.upstream || "https://api.anthropic.com");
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
					if (path.startsWith("/v1/messages") && opts.onMessagesResponse) {
						try {
							opts.onMessagesResponse(upRes.headers);
						} catch {
							// A failing listener must not break the request.
						}
					}
					if (path.startsWith("/v1/messages") && opts.debug) {
						const h = upRes.headers;
						opts.debug(
							`relay ${req.method} ${path.split("?")[0]} status=${upRes.statusCode} removed=${removed} claim=${h["anthropic-ratelimit-unified-representative-claim"] ?? "-"} overage=${h["anthropic-ratelimit-unified-overage-status"] ?? "-"} overage-in-use=${h["anthropic-ratelimit-unified-overage-in-use"] ?? "-"}`,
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
				if (res.headersSent) return void res.destroy(e);
				res.writeHead(502, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						type: "error",
						error: { type: "api_error", message: `pi-claude-sub relay: upstream connection error: ${e.message}` },
					}),
				);
			});
			// Claude Code gave up on the request (abort, retry): stop the upstream call too.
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
