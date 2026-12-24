// The provider's Claude models: the shipped catalog with pi.dev's newer one over it, the saved file, the ETag check, a
// failed check, and the schedule. A local HTTP server stands in for pi.dev.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { ModelsRefreshedAt } from "@earendil-works/pi-roam/v1/providers";
import type { Api, Model } from "@earendil-works/pi-roam/v1/server";
import { anthropicModels, type ClaudeCatalog, catalogOf, LiveCatalog, mergeModels, readSaved } from "../catalog.ts";

/** Every folder of the tests, removed at the end. */
const TEMP = mkdtempSync(join(tmpdir(), "claude-sub-catalog-"));
after(() => rmSync(TEMP, { recursive: true, force: true }));

/** An Anthropic chat model as pi-ai defines it. */
function model(id: string, extra: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id,
		name: id,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		...extra,
	};
}

const SHIPPED = [model("claude-opus-5-5"), model("claude-haiku-4-5"), model("claude-haiku-4-5-20251001")];

/** A stand-in for pi.dev: answers with `handle`, and keeps the requests it got. */
async function piDev(handle: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
	const requests: http.IncomingMessage[] = [];
	const server = http.createServer((req, res) => {
		requests.push(req);
		handle(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${port}`,
		requests,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

/** pi.dev's answer: `models`, with an ETag and a Last-Modified time. */
function answer(res: http.ServerResponse, models: readonly Model<Api>[], etag = '"v1"') {
	res.writeHead(200, {
		"content-type": "application/json",
		etag,
		"last-modified": new Date(Date.UTC(2026, 11, 22, 13, 48)).toUTCString(),
	});
	res.end(JSON.stringify(models));
}

/** A live catalog and what it told last. */
function live(origin: string | null, file: string | undefined, shippedAt = 0) {
	const told: { catalog: ClaudeCatalog; refreshedAt: ModelsRefreshedAt }[] = [];
	const reports: string[] = [];
	const catalog = new LiveCatalog({
		origin,
		file,
		shipped: async () => SHIPPED,
		shippedAt,
		onChange: (now, refreshedAt) => told.push({ catalog: now, refreshedAt }),
		report: (reason) => reports.push(reason),
	});
	const last = () => {
		const now = told.at(-1);
		assert.ok(now !== undefined, "the catalog told its models");
		return { ids: now.catalog.rows.map(({ model }) => model as string), refreshedAt: now.refreshedAt };
	};
	return { catalog, told, reports, last };
}

const NEVER = new AbortController().signal;

describe("merge", () => {
	it("puts pi.dev's models over the shipped ones, in their place, and adds new ones after", () => {
		const merged = mergeModels(SHIPPED, [model("claude-opus-5-5", { name: "Opus new" }), model("claude-opus-5-6")]);
		assert.deepEqual(
			merged.map((m) => [m.id, m.name]),
			[
				["claude-opus-5-5", "Opus new"],
				["claude-haiku-4-5", "claude-haiku-4-5"],
				["claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001"],
				["claude-opus-5-6", "claude-opus-5-6"],
			],
		);
	});

	it("offers chat models without dated ids, as this provider's", () => {
		const catalog = catalogOf([...SHIPPED, { ...model("claude-image"), type: "image" } as unknown as Model<Api>]);
		assert.deepEqual(
			catalog.rows.map(({ model }) => model),
			["claude-opus-5-5", "claude-haiku-4-5"],
		);
		const opus = catalog.definitions.get("claude-opus-5-5") as { api: string; provider: string; baseUrl: string };
		assert.deepEqual(
			[opus.api, opus.provider, opus.baseUrl],
			["claude-agent-sdk", "claude-sdk", "claude-agent-sdk://local"],
		);
	});

	it("reads pi.dev's body as an array, as { models } or by id, and refuses one with no usable model", () => {
		const list = [model("claude-opus-5-6")];
		for (const body of [list, { models: list }, { "claude-opus-5-6": list[0] }])
			assert.deepEqual(
				anthropicModels(body)?.map((m) => m.id),
				["claude-opus-5-6"],
			);
		assert.deepEqual(anthropicModels([]), []);
		assert.equal(anthropicModels("nothing"), undefined);
		assert.equal(anthropicModels([{ id: 7 }]), undefined);
	});
});

describe("LiveCatalog", () => {
	it("checks pi.dev, saves its catalog, and revalidates it with the ETag on the next check", async (t) => {
		const server = await piDev((req, res) => {
			if (req.headers["if-none-match"] === '"v1"') {
				res.writeHead(304).end();
				return;
			}
			answer(res, [model("claude-opus-5-5"), model("claude-opus-5-6")]);
		});
		t.after(server.close);
		const file = join(TEMP, "check", "anthropic.json");
		const first = live(server.origin, file);
		await first.catalog.load();
		assert.deepEqual(first.last(), { ids: ["claude-opus-5-5", "claude-haiku-4-5"], refreshedAt: { kind: "never" } });

		assert.deepEqual(await first.catalog.check(NEVER), { kind: "done" });
		assert.deepEqual(first.last().ids, ["claude-opus-5-5", "claude-haiku-4-5", "claude-opus-5-6"]);
		assert.equal(first.last().refreshedAt.kind, "refreshed");
		const request = server.requests[0]!;
		assert.match(
			request.url ?? "",
			/^\/api\/models\/providers\/anthropic\?types=chat%2Cimage%2Cclassifier&pi-version=/,
		);
		assert.match(request.headers["user-agent"] ?? "", /^pi\/\d+\.\d+\.\d+ \(.*\) pi-roam-claude-sub\/\d+\.\d+\.\d+$/);

		// A new start reads the saved catalog: the new model is there before any check.
		const second = live(server.origin, file);
		await second.catalog.load();
		assert.deepEqual(second.last().ids, ["claude-opus-5-5", "claude-haiku-4-5", "claude-opus-5-6"]);
		assert.deepEqual(await second.catalog.check(NEVER), { kind: "done" });
		assert.equal(server.requests[1]!.headers["if-none-match"], '"v1"');
		assert.deepEqual(
			second.last().ids,
			["claude-opus-5-5", "claude-haiku-4-5", "claude-opus-5-6"],
			"a 304 keeps them",
		);
	});

	it("keeps its models when a check fails", async (t) => {
		const server = await piDev((_req, res) => res.writeHead(500).end());
		t.after(server.close);
		const catalog = live(server.origin, join(TEMP, "failed", "anthropic.json"));
		await catalog.catalog.load();
		assert.deepEqual(await catalog.catalog.check(NEVER), { kind: "failed", reason: "pi.dev answered 500" });
		assert.deepEqual(catalog.last(), {
			ids: ["claude-opus-5-5", "claude-haiku-4-5"],
			refreshedAt: { kind: "never" },
		});
	});

	it("uses no pi.dev catalog that is older than the shipped one", async (t) => {
		const server = await piDev((_req, res) => answer(res, [model("claude-opus-5-6")]));
		t.after(server.close);
		const catalog = live(server.origin, undefined, Date.UTC(2027, 0, 1));
		await catalog.catalog.load();
		await catalog.catalog.check(NEVER);
		assert.deepEqual(catalog.last().ids, ["claude-opus-5-5", "claude-haiku-4-5"]);
	});

	it("checks at once on its schedule when nothing is saved, and reports a failed check", async (t) => {
		const server = await piDev((_req, res) => res.writeHead(503).end());
		t.after(server.close);
		const catalog = live(server.origin, undefined);
		await catalog.catalog.load();
		const stop = new AbortController();
		const running = catalog.catalog.run(withAbortSignal(stop.signal, BACKGROUND_CONTEXT));
		for (let i = 0; i < 100 && catalog.reports.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
		stop.abort();
		await running.catch(() => {});
		assert.deepEqual(
			catalog.reports,
			["pi.dev answered 503"],
			"one check, then the next only after a quarter of an hour",
		);
	});

	it("without a catalog origin: the shipped and saved models, nothing to refresh", async () => {
		const file = join(TEMP, "offline.json");
		writeFileSync(file, JSON.stringify({ models: [model("claude-opus-5-6")], lastModified: 1, checkedAt: 1 }));
		const catalog = live(null, file);
		await catalog.catalog.load();
		assert.deepEqual(catalog.last(), {
			ids: ["claude-opus-5-5", "claude-haiku-4-5", "claude-opus-5-6"],
			refreshedAt: { kind: "none" },
		});
		assert.equal((await catalog.catalog.check(NEVER)).kind, "failed");
		await catalog.catalog.run(BACKGROUND_CONTEXT);
	});

	it("ignores a saved file it can't read", async () => {
		const file = join(TEMP, "corrupt.json");
		writeFileSync(file, '{"models": [');
		assert.equal(await readSaved(file), undefined);
		writeFileSync(file, JSON.stringify({ models: [model("claude-opus-5-6")], lastModified: "soon", checkedAt: 1 }));
		assert.equal(await readSaved(file), undefined);
		assert.equal(await readSaved(join(TEMP, "missing.json")), undefined);
	});
});
