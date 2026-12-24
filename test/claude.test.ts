// Which Claude Code runs the requests: the installed one is found, checked for its age, and looked up again for each new
// process. Small scripts stand in for Claude Code.

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import type { AssistantMessage } from "@earendil-works/pi-roam/v1/worker";
import { claudeExecutable, findClaude, OLDEST_CLAUDE } from "../bridge/claude.ts";

const TEMP = mkdtempSync(join(tmpdir(), "claude-sub-claude-"));
after(() => rmSync(TEMP, { recursive: true, force: true }));

let folders = 0;

function newFolder(): string {
	const folder = join(TEMP, String(folders++));
	mkdirSync(folder);
	return folder;
}

/** Writes a `claude` into `folder` that answers `answer` to every call, and counts the calls in the file it answers. */
function install(folder: string, answer: string): { file: string; calls: () => number } {
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "claude");
	const calls = `${file}.calls`;
	writeFileSync(calls, "");
	writeFileSync(file, `#!/bin/sh\necho "$1" >> "${calls}"\necho "${answer}"\n`);
	chmodSync(file, 0o755);
	return { file, calls: () => readFileSync(calls, "utf8").split("\n").filter(Boolean).length };
}

describe(
	"the installed Claude Code",
	{ skip: process.platform === "win32" && "the stand-ins are shell scripts" },
	() => {
		it("is the first program named claude on the PATH, then the one of its installer", () => {
			const [empty, folder, plain, first, second, home] = [1, 2, 3, 4, 5, 6].map(newFolder) as [
				string,
				string,
				string,
				string,
				string,
				string,
			];
			mkdirSync(join(folder, "claude"));
			writeFileSync(join(plain, "claude"), "not a program");
			const paths = [empty, folder, plain];
			assert.equal(findClaude({ PATH: paths.join(delimiter) }, home), undefined);
			assert.equal(findClaude({}, home), undefined);
			const own = install(join(home, ".local", "bin"), "").file;
			assert.equal(findClaude({ PATH: paths.join(delimiter) }, home), own);
			install(first, "");
			install(second, "");
			assert.equal(findClaude({ PATH: [...paths, first, second].join(delimiter) }, home), join(first, "claude"));
			assert.equal(
				findClaude({ PATH: ["", ".", "bin"].join(delimiter) }, home),
				own,
				"no folder relative to Pi's own",
			);
		});

		it("says what to do when there is none, and is found once it is installed", async () => {
			const home = newFolder();
			const find = claudeExecutable({ env: {}, home });
			await assert.rejects(find(), /not installed on this machine.*Install it.*PI_CLAUDE_SDK_CLAUDE_PATH/);
			const { file } = install(join(home, ".local", "bin"), "2.1.356 (Claude Code)");
			assert.equal(await find(), file);
		});

		it("is refused when it is too old, and works after an update", async () => {
			const folder = newFolder();
			const find = claudeExecutable({ env: { PATH: folder }, home: newFolder() });
			install(folder, "2.1.99 (Claude Code)");
			await assert.rejects(find(), /Claude Code 2\.1\.99 is too old.*`claude update`/);
			const { file } = install(folder, `${OLDEST_CLAUDE} (Claude Code)`);
			assert.equal(await find(), file);
		});

		it("is not looked for again and again by Pi Roam when it is missing or too old", async () => {
			const [none, old] = [newFolder(), newFolder()];
			install(old, "2.1.99 (Claude Code)");
			for (const folder of [none, old]) {
				const error: unknown = await claudeExecutable({ env: { PATH: folder }, home: none })().catch((e) => e);
				assert.ok(error instanceof Error);
				const failed = { stopReason: "error", errorMessage: error.message } as AssistantMessage;
				assert.equal(isRetryableAssistantError(failed), false, error.message);
			}
		});

		it("is asked for its version once, and again when an update puts another file there", async () => {
			const [versions, bin] = [newFolder(), newFolder()];
			const old = install(join(versions, "a"), "2.1.356 (Claude Code)");
			const log: string[] = [];
			const find = claudeExecutable({ env: { PATH: bin }, home: newFolder(), log: (text) => log.push(text) });
			const link = join(bin, "claude");
			symlinkSync(old.file, link);
			for (let i = 0; i < 3; i++) assert.equal(await find(), link);
			assert.equal(old.calls(), 1);
			const next = install(join(versions, "b"), "2.1.1000 (Claude Code)");
			rmSync(link);
			symlinkSync(next.file, link);
			assert.equal(await find(), link);
			assert.equal(next.calls(), 1);
			assert.match(log.join("\n"), /version=2\.1\.356 .*\n.*version=2\.1\.1000 /);
		});

		it("runs when it tells no version: it says itself what is wrong", async () => {
			const folder = newFolder();
			const { file } = install(folder, "hello");
			assert.equal(await claudeExecutable({ env: { PATH: folder }, home: newFolder() })(), file);
		});

		it("gives way to the file of the setting", async () => {
			const [folder, other] = [newFolder(), newFolder()];
			install(folder, "2.1.356 (Claude Code)");
			const { file } = install(other, "2.1.355 (Claude Code)");
			const env = { PATH: folder };
			assert.equal(await claudeExecutable({ env, chosen: file })(), file);
			const gone = join(other, "gone");
			await assert.rejects(claudeExecutable({ env, chosen: gone })(), new RegExp(`does not exist: ${gone}`));
		});
	},
);
