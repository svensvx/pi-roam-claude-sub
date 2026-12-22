// The Claude models of the provider, as Pi Roam's own Anthropic sign-in gets them: the Anthropic catalog that ships with
// Pi Roam (pi-ai's built-in `anthropic` provider), with pi.dev's newer catalog of Anthropic over it. pi.dev is checked
// when no saved catalog is younger than 4 hours, then every 4 hours, and at once when a person presses Refresh models;
// its answer is saved in the server's cache folder. A pi.dev catalog older than the shipped one is not used. Each model
// gets this plugin's API, provider id and address; its limits, prices, thinking levels and image limits stay Anthropic's.
// Server code.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Api, Context, JsonValue, Model } from "@earendil-works/pi-roam/v1";
import type { ModelInfo, ModelsRefreshedAt } from "@earendil-works/pi-roam/v1/providers";
import {
	type AnyModel,
	formatUserAgent,
	getBuiltinModelDataGeneratedAt,
	isModelType,
	loadProvider,
	PI_AI_VERSION,
} from "@earendil-works/pi-roam/v1/server";
import { CheckSchedule, modelDefinition, modelInfo, usableModels } from "@earendil-works/pi-roam/v1/server/providers";
import { API, MODEL_BASE_URL, PROVIDER_TYPE } from "./contract.ts";
import { PLUGIN_VERSION } from "./plugin.ts";

/** The models as the provider offers them: each definition by model id (plain JSON), and the rows of its list. */
export interface ClaudeCatalog {
	readonly definitions: ReadonlyMap<string, JsonValue>;
	readonly rows: ModelInfo[];
}

/** pi.dev's catalog of Anthropic as checked last: its chat models, its `Last-Modified`, its ETag, the check's time. */
export interface SavedCatalog {
	readonly models: readonly Model<Api>[];
	readonly lastModified: number;
	readonly etag?: string;
	readonly checkedAt: number;
}

/** What a check of pi.dev came to. */
export type CheckOutcome = { readonly kind: "done" } | { readonly kind: "failed"; readonly reason: string };

/** How often pi.dev is checked, as Pi Roam checks its catalogs. */
export const REFRESH_MS = 4 * 60 * 60 * 1000;

/** How soon a failed check is tried again while there is no saved catalog at all. */
export const RETRY_MS = 15 * 60 * 1000;

/** How long a request to pi.dev may take. */
const FETCH_MS = 15_000;

/** When the shipped catalog was made (0 when pi-ai doesn't say: every catalog pi.dev published is newer). */
const SHIPPED_AT = getBuiltinModelDataGeneratedAt() ?? 0;

/** What a live catalog needs. */
export interface LiveCatalogOptions {
	/** pi.dev's origin (`ServerRuntime.modelCatalogOrigin`); `null`: no checks, the shipped and saved models only. */
	readonly origin: string | null;
	/** The saved catalog's file; none: nothing saved. */
	readonly file: string | undefined;
	/** Pi Roam's own Anthropic models. */
	readonly shipped: () => Promise<readonly Model<Api>[]>;
	/** When the shipped models were made: a saved or fetched catalog not newer is not used. */
	readonly shippedAt?: number;
	/** Gets the models and the refresh time at each change. */
	readonly onChange: (catalog: ClaudeCatalog, refreshedAt: ModelsRefreshedAt) => void;
	/** Gets why a scheduled check failed. */
	readonly report: (reason: string) => void;
}

/** The provider's models now, and their checks of pi.dev (see the file's head). */
export class LiveCatalog {
	readonly #options: LiveCatalogOptions;
	readonly #schedule = new CheckSchedule();
	#shipped: readonly Model<Api>[] = [];
	#saved: SavedCatalog | undefined;
	#running: Promise<CheckOutcome> | undefined;

	constructor(options: LiveCatalogOptions) {
		this.#options = options;
	}

	/** Reads the shipped models and the saved catalog, and tells the models; the first check is due after. */
	async load(): Promise<void> {
		this.#shipped = await this.#options.shipped();
		this.#saved = this.#options.file === undefined ? undefined : await readSaved(this.#options.file);
		this.#publish();
		this.#schedule.dueAt(this.#saved === undefined ? 0 : this.#saved.checkedAt + REFRESH_MS);
	}

	/** Checks pi.dev whenever a check is due, until `ctx` ends. A failed check is reported. */
	async run(ctx: Context): Promise<void> {
		if (this.#options.origin === null) return;
		await this.#schedule.run(async (context) => {
			const outcome = await this.check(context.abortSignal ?? NEVER);
			if (outcome.kind === "failed") this.#options.report(outcome.reason);
		}, ctx);
	}

	/** Checks pi.dev now, after a check under way (one at a time). Only an abort throws. */
	async check(signal: AbortSignal): Promise<CheckOutcome> {
		const { origin } = this.#options;
		if (origin === null) return { kind: "failed", reason: "this Pi fetches no model catalogs" };
		while (this.#running !== undefined) await this.#running.catch(() => {});
		const run = this.#check(origin, signal);
		this.#running = run;
		try {
			return await run;
		} finally {
			if (this.#running === run) this.#running = undefined;
		}
	}

	async #check(origin: string, signal: AbortSignal): Promise<CheckOutcome> {
		const fetched = await fetchCatalog(origin, this.#saved, signal);
		if (fetched.kind === "failed") {
			this.#schedule.dueIn(this.#saved === undefined ? RETRY_MS : REFRESH_MS);
			return fetched;
		}
		this.#saved = fetched.saved;
		this.#publish();
		this.#schedule.dueIn(REFRESH_MS);
		if (this.#options.file !== undefined) {
			try {
				await writeSaved(this.#options.file, fetched.saved);
			} catch {
				// The file only spares the next start a check: the models in memory are current.
			}
		}
		return { kind: "done" };
	}

	#publish(): void {
		const shippedAt = this.#options.shippedAt ?? SHIPPED_AT;
		const saved = this.#saved;
		const remote = saved !== undefined && saved.lastModified > shippedAt ? saved.models : [];
		const refreshedAt: ModelsRefreshedAt =
			this.#options.origin === null
				? { kind: "none" }
				: saved === undefined
					? { kind: "never" }
					: { kind: "refreshed", at: saved.checkedAt as ModelsRefreshedAtTime };
		this.#options.onChange(catalogOf(mergeModels(this.#shipped, remote)), refreshedAt);
	}
}

/** The epoch time of a refresh, as `ModelsRefreshedAt` types it. */
type ModelsRefreshedAtTime = Extract<ModelsRefreshedAt, { kind: "refreshed" }>["at"];

/** An abort signal that never fires. */
const NEVER = new AbortController().signal;

/** Pi Roam's own Anthropic chat models. */
export async function shippedModels(): Promise<readonly Model<Api>[]> {
	const anthropic = await loadProvider("anthropic");
	if (anthropic === undefined) throw new Error("claude-sub: Pi Roam has no Anthropic catalog");
	return anthropic.getModels();
}

/** `shipped` with `remote` over it: one model per id, a remote one in the place of a shipped one, new ones after. */
export function mergeModels(shipped: readonly Model<Api>[], remote: readonly Model<Api>[]): Model<Api>[] {
	const byId = new Map<string, Model<Api>>();
	for (const model of [...shipped, ...remote]) byId.set(model.id, model);
	return [...byId.values()];
}

/** The provider's catalog of `models`: chat models only, no dated ids (Claude Code resolves the undated ones itself). */
export function catalogOf(models: readonly Model<Api>[]): ClaudeCatalog {
	const definitions = new Map<string, JsonValue>();
	const rows: ModelInfo[] = [];
	for (const model of models) {
		if (!isModelType(model, "chat") || /-\d{8}$/.test(model.id)) continue;
		const definition = claudeDefinition(model);
		definitions.set(definition.id, modelDefinition(definition));
		rows.push(modelInfo(definition));
	}
	return { definitions, rows };
}

/**
 * A model of the Anthropic catalog as a model of this provider. Only the API, provider id and address change. The
 * prompt cache tiers go: Claude Code writes its own one-hour cache entries, and Pi Roam's cache warmer does not apply.
 */
export function claudeDefinition(model: Model<Api>): Model<Api> {
	const { promptCache: _promptCache, headers: _headers, ...rest } = model;
	return { ...rest, api: API, provider: PROVIDER_TYPE, baseUrl: MODEL_BASE_URL };
}

/** What a request to pi.dev came to: a catalog (new or unchanged), or why there is none. */
type Fetched = { readonly kind: "catalog"; readonly saved: SavedCatalog } | Extract<CheckOutcome, { kind: "failed" }>;

/** Requests pi.dev's catalog of Anthropic, as Pi Roam asks for it, with `saved`'s ETag. */
export async function fetchCatalog(
	origin: string,
	saved: SavedCatalog | undefined,
	signal: AbortSignal,
): Promise<Fetched> {
	const url = new URL("/api/models/providers/anthropic", origin);
	url.searchParams.set("types", "chat,image,classifier");
	url.searchParams.set("pi-version", PI_AI_VERSION);
	const headers: Record<string, string> = {
		accept: "application/json",
		// As Pi Roam names itself to pi.dev ("pi/<pi-ai version> (…) pi-roam"), with this plugin's name and version.
		"user-agent": formatUserAgent({ client: `pi-roam-claude-sub/${PLUGIN_VERSION}`, version: PI_AI_VERSION }),
	};
	// Only a saved list backs the validator, so a 304 never leaves the models without a catalog.
	if (saved?.etag !== undefined && saved.models.length > 0) headers["if-none-match"] = saved.etag;
	let response: Response;
	try {
		response = await fetch(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_MS)]) });
	} catch (error) {
		if (signal.aborted) throw error;
		// Its name only: a fetch's message may hold the address.
		return { kind: "failed", reason: `pi.dev not reached (${error instanceof Error ? error.name : "an error"})` };
	}
	const checkedAt = Date.now();
	if (response.status === 304 && saved !== undefined) return { kind: "catalog", saved: { ...saved, checkedAt } };
	if (!response.ok) {
		await response.body?.cancel();
		return { kind: "failed", reason: `pi.dev answered ${response.status}` };
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch (error) {
		if (signal.aborted) throw error;
		return { kind: "failed", reason: "pi.dev's answer is no JSON" };
	}
	const models = anthropicModels(body);
	if (models === undefined) return { kind: "failed", reason: "pi.dev's answer holds no usable model" };
	const lastModified = Date.parse(response.headers.get("last-modified") ?? "");
	const etag = response.headers.get("etag");
	return {
		kind: "catalog",
		saved: {
			models,
			lastModified: Number.isNaN(lastModified) ? 0 : lastModified,
			...(etag === null ? {} : { etag }),
			checkedAt,
		},
	};
}

/**
 * The usable chat models of a catalog's body (pi.dev's answer, or the saved file: a trust boundary): an array,
 * `{ models }` or an object by id. `undefined` when the body is no list, or none of its models is usable.
 */
export function anthropicModels(body: unknown): Model<Api>[] | undefined {
	const entries = Array.isArray(body)
		? body
		: typeof body === "object" && body !== null && "models" in body && Array.isArray(body.models)
			? body.models
			: typeof body === "object" && body !== null
				? Object.values(body)
				: undefined;
	if (entries === undefined) return undefined;
	const usable = usableModels(entries, "pi.dev's catalog of anthropic");
	if (entries.length > 0 && usable.length === 0) return undefined;
	return usable.filter((model: AnyModel): model is Model<Api> => isModelType(model, "chat"));
}

/** The saved catalog of `file`; none when there is no file or it can't be read. */
export async function readSaved(file: string): Promise<SavedCatalog | undefined> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch {
		return undefined;
	}
	try {
		const saved = JSON.parse(text) as Partial<Record<keyof SavedCatalog, unknown>>;
		const models = anthropicModels(saved.models);
		if (models === undefined || typeof saved.lastModified !== "number" || typeof saved.checkedAt !== "number")
			return undefined;
		return {
			models,
			lastModified: saved.lastModified,
			...(typeof saved.etag === "string" ? { etag: saved.etag } : {}),
			checkedAt: saved.checkedAt,
		};
	} catch {
		return undefined;
	}
}

/** Writes `saved` to `file` whole: a crash leaves the old file or the new one. */
export async function writeSaved(file: string, saved: SavedCatalog): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.tmp`;
	await writeFile(temporary, JSON.stringify(saved));
	await rename(temporary, file);
}
