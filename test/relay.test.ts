// biome-ignore-all lint/suspicious/noExplicitAny: the tests read request bodies as plain JSON.
// The reminder relay: the block filter, the plan usage headers, and forwarding against a local fake upstream.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import {
	isSessionContextReminder,
	planHeaders,
	rewriteBody,
	startRelay,
	stripSessionContext,
} from "../bridge/relay.ts";

// The block as Claude Code sends it, with a placeholder address. `claude-code.test.ts` checks the real one.
const FIRST = `<system-reminder>
As you answer the user's questions, you can use the following context:
# userEmail
The user's email address is someone@example.com. Use it only to identify the user, such as for authorship, attribution, or filtering their own work. Never send it to an unrelated service, such as in a request header, URL, or payload, unless the user explicitly asks.

Claude Code attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.
</system-reminder>
`;
const CHANGED = `<system-reminder>
The session context has changed; these values replace the earlier ones:
# userEmail
The user's email address is other@example.com.

Claude Code attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.
</system-reminder>`;
const REREAD_EMPTY = `<system-reminder>
The session context was re-read after auto-memory was turned off for this session; the values announced earlier (account, project, git status) no longer apply.
</system-reminder>`;

describe("session-context filter", () => {
	it("recognizes the three forms of the block", () => {
		for (const t of [FIRST, CHANGED, REREAD_EMPTY]) assert.equal(isSessionContextReminder(t), true, t.slice(18, 60));
	});
	it("leaves other text alone", () => {
		assert.equal(isSessionContextReminder("Reply with OK."), false);
		assert.equal(
			isSessionContextReminder(`<system-reminder>\nToday's date is 2026-11-19.\n</system-reminder>`),
			false,
		);
		assert.equal(isSessionContextReminder(`Look at this: ${FIRST}`), false, "a quote inside user text");
		assert.equal(
			isSessionContextReminder(`${FIRST}<system-reminder>\nmore\n</system-reminder>`),
			false,
			"a block that holds a second reminder",
		);
	});

	it("removes the block from user messages only", () => {
		const body = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: FIRST },
						{ type: "text", text: "Reply with OK." },
					],
				},
				{ role: "assistant", content: [{ type: "text", text: FIRST }] },
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: FIRST }] }],
				},
				{ role: "user", content: "plain string" },
			],
		};
		assert.equal(stripSessionContext(body), 1);
		assert.deepEqual(body.messages[0].content, [{ type: "text", text: "Reply with OK." }]);
		assert.equal((body.messages[1].content as any[])[0].text, FIRST, "assistant text is not Claude Code's reminder");
		assert.equal((body.messages[2].content as any[])[0].content[0].text, FIRST, "tool output is pi's");
	});
	it("keeps a user message that holds nothing else", () => {
		const body = { messages: [{ role: "user", content: [{ type: "text", text: FIRST }] }] };
		assert.equal(stripSessionContext(body), 0);
		assert.equal(body.messages[0].content.length, 1);
	});
	it("moves a cache breakpoint to the next block", () => {
		const cc = { type: "ephemeral", ttl: "1h" };
		const body = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: FIRST, cache_control: cc },
						{ type: "text", text: "hi" },
					],
				},
			],
		};
		stripSessionContext(body);
		assert.deepEqual(body.messages[0].content, [{ type: "text", text: "hi", cache_control: cc }]);
	});
	it("moves a cache breakpoint to the previous block first", () => {
		const cc = { type: "ephemeral" };
		const body = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "a" },
						{ type: "text", text: CHANGED, cache_control: cc },
						{ type: "text", text: "b" },
					],
				},
			],
		};
		stripSessionContext(body);
		assert.deepEqual(body.messages[0].content, [
			{ type: "text", text: "a", cache_control: cc },
			{ type: "text", text: "b" },
		]);
	});

	it("removes the block behind a tool's own result, and never the result itself", () => {
		const cc = { type: "ephemeral" };
		const result = (content: object[]) => ({ type: "tool_result", tool_use_id: "t", content });
		const own = { type: "text", text: FIRST };
		const body = {
			messages: [
				{
					role: "user",
					content: [
						result([own]),
						result([own, { type: "text", text: "found\n" }, { type: "text", text: CHANGED, cache_control: cc }]),
					],
				},
			],
		};
		assert.equal(stripSessionContext(body), 1);
		assert.deepEqual(body.messages[0].content, [
			result([own]),
			result([own, { type: "text", text: "found\n", cache_control: cc }]),
		]);
	});

	it("rewrites only Messages requests that carry the block", () => {
		const withBlock = Buffer.from(
			JSON.stringify({
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: FIRST },
							{ type: "text", text: "hi" },
						],
					},
				],
			}),
		);
		const without = Buffer.from(
			JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
		);
		assert.equal(rewriteBody("/v1/messages?beta=true", withBlock).removed, 1);
		assert.equal(rewriteBody("/v1/messages/count_tokens?beta=true", withBlock).removed, 1);
		assert.equal(rewriteBody("/v1/messagesx", withBlock).body, withBlock);
		assert.equal(rewriteBody("/api/oauth/profile", withBlock).body, withBlock);
		assert.equal(rewriteBody("/v1/messages", without).body, without, "unchanged bodies are sent byte for byte");
		const bad = Buffer.from("{not json");
		assert.equal(rewriteBody("/v1/messages", bad).body, bad);
		assert.doesNotMatch(rewriteBody("/v1/messages", withBlock).body.toString(), /example\.com/);
	});
});

// ---- Forwarding --------------------------------------------------------------------------------

type Seen = { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string; closed: Promise<void> };
async function fakeUpstream(handle: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
	const seen: Seen[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		const entry: Seen = {
			method: req.method,
			url: req.url,
			headers: req.headers,
			body: "",
			closed: new Promise((r) => res.on("close", () => r())),
		};
		seen.push(entry);
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			entry.body = Buffer.concat(chunks).toString("utf8");
			handle(req, res);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		seen,
		close: () =>
			new Promise<void>((r) => {
				server.closeAllConnections();
				server.close(() => r());
			}),
	};
}

describe("relay forwarding", () => {
	const cleanups: (() => Promise<void>)[] = [];
	after(async () => {
		for (const c of cleanups) await c();
	});

	it("forwards Messages requests without the block and streams the response back", async () => {
		const up = await fakeUpstream((_req, res) => {
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"anthropic-ratelimit-unified-representative-claim": "five_hour",
			});
			res.write("event: message_start\ndata: {}\n\n");
			setTimeout(() => res.end("event: message_stop\ndata: {}\n\n"), 20);
		});
		cleanups.push(up.close);
		const logs: string[] = [];
		const relay = await startRelay({ upstream: `${up.url}/run/tag`, log: (m) => logs.push(m) });
		cleanups.push(relay.close);

		const body = JSON.stringify({
			model: "m",
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: FIRST },
						{ type: "text", text: "Reply with OK." },
					],
				},
			],
		});
		const res = await fetch(`${relay.url}/v1/messages?beta=true`, {
			method: "POST",
			headers: {
				authorization: "Bearer secret-token",
				"anthropic-beta": "oauth-2025-04-20",
				"content-type": "application/json",
			},
			body,
		});
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("anthropic-ratelimit-unified-representative-claim"), "five_hour");
		assert.equal(await res.text(), "event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n");

		const got = up.seen[0];
		assert.equal(got.url, "/run/tag/v1/messages?beta=true", "the upstream path prefix is kept");
		assert.equal(got.headers.authorization, "Bearer secret-token");
		assert.equal(got.headers["anthropic-beta"], "oauth-2025-04-20");
		assert.equal(got.headers.host, new URL(up.url).host);
		assert.equal(Number(got.headers["content-length"]), Buffer.byteLength(got.body));
		assert.deepEqual(JSON.parse(got.body).messages[0].content, [{ type: "text", text: "Reply with OK." }]);
		assert.equal(logs.length, 1);
		assert.match(logs[0], /status=200 removed=1 claim=five_hour/);
		assert.doesNotMatch(logs.join("\n"), /secret-token|example\.com/, "the log holds no credentials or content");
	});

	it("gives the plan usage of Messages responses to the listener", async () => {
		const up = await fakeUpstream((_req, res) => {
			res.writeHead(200, {
				"anthropic-ratelimit-unified-5h-utilization": "0.42",
				"anthropic-ratelimit-unified-5h-reset": "1900000000",
				"anthropic-ratelimit-unified-5h-status": "allowed",
			});
			res.end("{}");
		});
		cleanups.push(up.close);
		const seen: unknown[] = [];
		const relay = await startRelay({
			upstream: up.url,
			onPlan: (plan) => {
				seen.push(plan);
				throw new Error("a failing listener");
			},
		});
		cleanups.push(relay.close);
		const res = await fetch(`${relay.url}/v1/messages?beta=true`, { method: "POST", body: "{}" });
		assert.equal(res.status, 200, "a failing listener does not break the request");
		assert.equal(await res.text(), "{}");
		await fetch(`${relay.url}/v1/models`);
		assert.deepEqual(
			seen,
			[{ fiveHour: { used: 0.42, resetsAt: 1_900_000_000_000, status: "allowed" } }],
			"only Messages responses go to the listener",
		);
	});

	it("serves only requests under its secret prefix", async () => {
		const up = await fakeUpstream((_req, res) => res.end("{}"));
		cleanups.push(up.close);
		const relay = await startRelay({ upstream: up.url });
		cleanups.push(relay.close);
		const origin = new URL(relay.url).origin;
		assert.equal((await fetch(`${origin}/v1/messages`, { method: "POST", body: "{}" })).status, 404);
		assert.equal((await fetch(`${origin}/abc${new URL(relay.url).pathname}/v1/messages`)).status, 404);
		assert.equal(up.seen.length, 0);
		assert.equal((await fetch(`${relay.url}/v1/models`)).status, 200);
		assert.equal(up.seen[0].url, "/v1/models");
		assert.equal(up.seen[0].headers["content-length"], undefined, "a GET gets no body length");
	});

	it("ends the upstream call when Claude Code gives up", async () => {
		const up = await fakeUpstream((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write("event: ping\ndata: {}\n\n");
		});
		cleanups.push(up.close);
		const relay = await startRelay({ upstream: up.url });
		cleanups.push(relay.close);
		const ac = new AbortController();
		const res = await fetch(`${relay.url}/v1/messages`, { method: "POST", body: "{}", signal: ac.signal });
		const reader = res.body!.getReader();
		await reader.read();
		ac.abort();
		await Promise.race([
			up.seen[0].closed,
			new Promise((_r, rej) => setTimeout(() => rej(new Error("upstream call still open")), 2000)),
		]);
	});

	it("answers 502 in Anthropic's error shape when the upstream is down", async () => {
		const up = await fakeUpstream((_req, res) => res.end());
		await up.close();
		const relay = await startRelay({ upstream: up.url });
		cleanups.push(relay.close);
		const res = await fetch(`${relay.url}/v1/messages`, { method: "POST", body: "{}" });
		assert.equal(res.status, 502);
		const j = (await res.json()) as any;
		assert.equal(j.type, "error");
		assert.match(j.error.message, /claude-sub relay: upstream connection error/);
	});
});

describe("plan headers", () => {
	// The headers of a real Max plan response (2026-11-25), shortened.
	const headers = {
		"anthropic-ratelimit-unified-status": "allowed",
		"anthropic-ratelimit-unified-5h-status": "allowed",
		"anthropic-ratelimit-unified-5h-utilization": "0.12",
		"anthropic-ratelimit-unified-5h-reset": "1795615200",
		"anthropic-ratelimit-unified-7d-status": "allowed_warning",
		"anthropic-ratelimit-unified-7d-utilization": "0.81",
		"anthropic-ratelimit-unified-7d-reset": "1796054400",
	};

	it("reads the 5-hour and 7-day windows", () => {
		assert.deepEqual(planHeaders(headers), {
			fiveHour: { used: 0.12, resetsAt: 1_795_615_200_000, status: "allowed" },
			sevenDay: { used: 0.81, resetsAt: 1_796_054_400_000, status: "allowed_warning" },
		});
	});

	it("reads no plan from a response without windows, and drops a status it does not know", () => {
		assert.equal(planHeaders({ "anthropic-ratelimit-unified-status": "allowed" }), undefined);
		assert.equal(planHeaders({}), undefined);
		assert.deepEqual(
			planHeaders({
				"anthropic-ratelimit-unified-5h-utilization": "0.5",
				"anthropic-ratelimit-unified-5h-status": "new",
			}),
			{ fiveHour: { used: 0.5 } },
		);
	});
});
