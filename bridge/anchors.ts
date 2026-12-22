// Where a conversation state lives in Claude Code's own transcripts, so a conversation that left its live Claude Code
// process (an abort, a branch, a restart, an idle close) resumes the bytes Claude Code sent before, with a warm prompt
// cache. Kept in a file of the session's worker folder: one bridge writes it, and a lost file only costs a cache miss.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * After the assistant message `messageId` of Claude Code session `sessionId`, run in folder `folder`: `entryUuid` is the
 * transcript entry streamed with that message, where a fork of the session is cut.
 */
export interface Anchor {
	readonly sessionId: string;
	readonly messageId: string;
	readonly folder: string;
	readonly entryUuid: string;
}

/** The most anchors kept. The file is rewritten when it holds twice as many lines. */
const MAX_ANCHORS = 20_000;

/** Anchors by conversation state (a transcript chain hash), in the file `file`. */
export class AnchorRegistry {
	readonly #file: string;
	#anchors = new Map<string, Anchor>();
	#loaded = false;

	constructor(file: string) {
		this.#file = file;
	}

	get(key: string): Anchor | undefined {
		this.#load();
		return this.#anchors.get(key);
	}

	put(key: string, anchor: Anchor): void {
		this.#load();
		this.#anchors.delete(key);
		this.#anchors.set(key, anchor);
		try {
			mkdirSync(dirname(this.#file), { recursive: true });
			appendFileSync(this.#file, line(key, anchor));
		} catch {
			// The file is an optimization: the map still serves this process.
		}
	}

	#load(): void {
		if (this.#loaded) return;
		this.#loaded = true;
		if (!existsSync(this.#file)) return;
		let lines: string[];
		try {
			lines = readFileSync(this.#file, "utf8").split("\n");
		} catch {
			return;
		}
		for (const text of lines) {
			const anchor = parse(text);
			if (anchor !== undefined) this.#anchors.set(anchor.key, anchor.anchor);
		}
		if (lines.length > MAX_ANCHORS * 2) this.#compact();
	}

	#compact(): void {
		const kept = [...this.#anchors].slice(-MAX_ANCHORS);
		this.#anchors = new Map(kept);
		try {
			writeFileSync(this.#file, kept.map(([key, anchor]) => line(key, anchor)).join(""));
		} catch {
			// The next load compacts again.
		}
	}
}

function line(key: string, a: Anchor): string {
	return `${JSON.stringify({ k: key, s: a.sessionId, m: a.messageId, f: a.folder, u: a.entryUuid })}\n`;
}

function parse(text: string): { key: string; anchor: Anchor } | undefined {
	if (text.length === 0) return undefined;
	try {
		const { k, s, m, f, u } = JSON.parse(text) as Record<string, unknown>;
		if ([k, s, m, f, u].every((v) => typeof v === "string")) {
			return {
				key: k as string,
				anchor: { sessionId: s as string, messageId: m as string, folder: f as string, entryUuid: u as string },
			};
		}
	} catch {
		// A line that a crash cut off.
	}
	return undefined;
}
