// The bridge's settings, from the environment Pi Roam's server starts with (the login shell's: set them in
// `~/.zprofile` or the like, then restart Pi). All of them are optional.
// - PI_CLAUDE_SDK_CLAUDE_PATH: the Claude Code executable (default: the installed one, `claude.ts`).
// - PI_CLAUDE_SDK_MAX_SESSIONS: the most idle Claude Code processes per session (1 to 16, default 3).
// - PI_CLAUDE_SDK_IDLE_MINUTES: close a process idle for this long (1 to 1440, default 20).
// - PI_CLAUDE_SDK_RELAY=0: no reminder relay. Claude Code talks to Anthropic directly, the account email stays in the
//   model's context, and the plan usage is not known.
// - PI_CLAUDE_SDK_ALLOW_USAGE_CREDITS=1: let a turn go on when Anthropic charges it to usage credits.
// - PI_CLAUDE_SDK_DEBUG=<file>: log the routes, the relay and the rate limits to this file.

export interface Config {
	readonly executable?: string;
	readonly maxSessions?: number;
	readonly idleMinutes?: number;
	readonly relay: boolean;
	readonly allowUsageCredits: boolean;
	readonly debug?: string;
}

export function resolveConfig(env: Readonly<Record<string, string | undefined>>): Config {
	const maxSessions = integerIn(env.PI_CLAUDE_SDK_MAX_SESSIONS, 1, 16);
	const idleMinutes = integerIn(env.PI_CLAUDE_SDK_IDLE_MINUTES, 1, 24 * 60);
	return {
		...(env.PI_CLAUDE_SDK_CLAUDE_PATH ? { executable: env.PI_CLAUDE_SDK_CLAUDE_PATH } : {}),
		...(maxSessions !== undefined ? { maxSessions } : {}),
		...(idleMinutes !== undefined ? { idleMinutes } : {}),
		relay: env.PI_CLAUDE_SDK_RELAY !== "0",
		allowUsageCredits: env.PI_CLAUDE_SDK_ALLOW_USAGE_CREDITS === "1",
		...(env.PI_CLAUDE_SDK_DEBUG ? { debug: env.PI_CLAUDE_SDK_DEBUG } : {}),
	};
}

/** `text` as an integer from `min` to `max`; none for any other text. */
function integerIn(text: string | undefined, min: number, max: number): number | undefined {
	if (text === undefined || text.trim() === "") return undefined;
	const n = Number(text);
	return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
}
