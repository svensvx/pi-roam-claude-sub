// The Claude Code that runs the requests: the installed one, because everyone with its login has it. An update or an
// installation can change it while the bridge runs, so each new process asks for it here.

import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

/** The oldest Claude Code that works. Older ones can't go on from every transcript that the bridge writes. */
export const OLDEST_CLAUDE = "2.1.304";

const NOT_FOUND =
	"Claude Code is not installed on this machine, or Pi does not find it. Install it " +
	"(https://code.claude.com/docs/en/setup), run `claude` in a terminal, then `/login`. If it is installed, set " +
	"PI_CLAUDE_SDK_CLAUDE_PATH to its file and restart Pi.";

type Env = Readonly<Record<string, string | undefined>>;

/** The installed Claude Code: `claude` on the PATH of `env`, else where its own installer puts it. */
export function findClaude(env: Env, home = homedir()): string | undefined {
	const name = process.platform === "win32" ? "claude.exe" : "claude";
	return [...(env.PATH ?? "").split(delimiter), join(home, ".local", "bin")]
		.filter((folder) => isAbsolute(folder))
		.map((folder) => join(folder, name))
		.find(isProgram);
}

function isProgram(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

export interface ClaudeOptions {
	readonly env: Env;
	/** The file to use instead of the installed one (a setting). */
	readonly chosen?: string;
	readonly home?: string;
	readonly log?: (text: string) => void;
}

/**
 * Finds the Claude Code executable for each new process. It throws what a person can do when there is none, or when it
 * is too old.
 */
export function claudeExecutable({ env, chosen, home, log }: ClaudeOptions): () => Promise<string> {
	/** The files that are new enough, by real path: an update of Claude Code makes a new one. */
	const checked = new Set<string>();
	return async () => {
		const file = chosen ?? findClaude(env, home);
		if (file === undefined) throw new Error(NOT_FOUND);
		if (!existsSync(file)) throw new Error(`PI_CLAUDE_SDK_CLAUDE_PATH names a file that does not exist: ${file}`);
		const real = realpathSync(file);
		if (checked.has(real)) return file;
		const version = await versionOf(file, env);
		log?.(`claude-code version=${version ?? "unknown"} file=${real}`);
		// An unknown version is no reason to stop: Claude Code then says itself what is wrong.
		if (version !== undefined && version.localeCompare(OLDEST_CLAUDE, "en", { numeric: true }) < 0)
			throw new Error(
				`Claude Code ${version} is too old: this plugin needs ${OLDEST_CLAUDE} or newer. Run \`claude update\`, ` +
					"or update it with the package manager that installed it.",
			);
		checked.add(real);
		return file;
	};
}

/** What `file --version` says ("2.1.356 (Claude Code)"); none for any other answer. */
function versionOf(file: string, env: Env): Promise<string | undefined> {
	const quiet = { ...env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
	return new Promise((resolve) => {
		execFile(file, ["--version"], { env: quiet, timeout: 10_000 }, (_error, stdout) =>
			resolve(/^\d+\.\d+\.\d+/.exec(stdout.trim())?.[0]),
		);
	});
}
