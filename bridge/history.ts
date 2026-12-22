// History that never ran through Claude Code (another provider's turns, a compacted conversation, a conversation from
// before this plugin), written as a Claude Code transcript file, so a new Claude Code process can resume it.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TurnMessage } from "./protocol.ts";
import { assistantBlocks, userTurnBlocks } from "./transcript.ts";

/** The longest folder name Claude Code makes from a path. It cuts a longer one there and adds a hash of the path. */
const MAX_NAME = 200;

/** The folder of Claude Code's transcripts for working folder `folder`: its real path with every other character `-`. */
export function projectDir(folder: string): string {
	let real = folder;
	try {
		real = realpathSync(folder);
	} catch {
		// A folder that does not exist keeps its name.
	}
	// macOS can give letters with accents in two parts. Claude Code joins them.
	if (process.platform === "darwin") real = real.normalize("NFC");
	const root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
	const name = real.replace(/[^a-zA-Z0-9]/g, "-");
	if (name.length <= MAX_NAME) return join(root, name);
	let hash = 0;
	for (let i = 0; i < real.length; i++) hash = (Math.imul(hash, 31) + real.charCodeAt(i)) | 0;
	return join(root, `${name.slice(0, MAX_NAME)}-${Math.abs(hash).toString(36)}`);
}

/**
 * Whether transcript `sessionId` of folder `folder` is there and has entry `uuid`. Claude Code deletes old transcripts:
 * after 30 days, when its settings say nothing else.
 */
export function hasEntry(folder: string, sessionId: string, uuid: string): boolean {
	try {
		return readFileSync(join(projectDir(folder), `${sessionId}.jsonl`)).includes(`"uuid":"${uuid}"`);
	} catch {
		return false;
	}
}

/**
 * Writes `messages` as a new Claude Code transcript for working folder `folder` and model `model`, and answers its
 * session id and the uuid of its last entry, where a resume continues. `messages` ends with an assistant message.
 */
export function synthesizeSession(
	folder: string,
	model: string,
	messages: readonly TurnMessage[],
): { sessionId: string; at: string } {
	const sessionId = randomUUID();
	const common = { isSidechain: false, userType: "external", entrypoint: "sdk-cli", cwd: folder, sessionId };
	// Thinking is kept only after the last user message: the API checks its signatures only in the current tool loop.
	let lastUser = -1;
	messages.forEach((m, i) => {
		if (m.role === "user") lastUser = i;
	});
	const lines: string[] = [];
	const now = Date.now();
	let parent: string | null = null;
	let replies = 0;
	let i = 0;
	while (i < messages.length) {
		const uuid = randomUUID();
		const timestamp = new Date(now - (messages.length - i) * 1000).toISOString();
		const m = messages[i]!;
		if (m.role === "assistant") {
			const keepThinking =
				i > lastUser && m.model === model && (m.api === "claude-agent-sdk" || m.api === "anthropic-messages");
			const content = assistantBlocks(m, keepThinking);
			lines.push(
				JSON.stringify({
					parentUuid: parent,
					...common,
					type: "assistant",
					message: {
						id: `msg_pi_${(replies++).toString(36)}_${sessionId.slice(0, 8)}`,
						type: "message",
						role: "assistant",
						model,
						content: content.length > 0 ? content : [{ type: "text", text: "(empty)" }],
						stop_reason: content.some((c) => c.type === "tool_use") ? "tool_use" : "end_turn",
						stop_sequence: null,
						usage: { input_tokens: 0, output_tokens: 0 },
					},
					uuid,
					timestamp,
				}),
			);
			i++;
		} else {
			let j = i;
			while (j < messages.length && messages[j]!.role !== "assistant") j++;
			const content = userTurnBlocks(messages.slice(i, j));
			lines.push(
				JSON.stringify({
					parentUuid: parent,
					...common,
					type: "user",
					message: { role: "user", content: content.length > 0 ? content : [{ type: "text", text: "(empty)" }] },
					uuid,
					timestamp,
				}),
			);
			i = j;
		}
		parent = uuid;
	}
	if (parent === null) throw new Error("claude-sub: no history to write");
	const dir = projectDir(folder);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${sessionId}.jsonl`), `${lines.join("\n")}\n`);
	return { sessionId, at: parent };
}
