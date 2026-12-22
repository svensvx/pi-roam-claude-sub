// The provider's settings, from the worker's environment (Pi Roam has no config file for this kind):
// - PI_CLAUDE_SDK_CLAUDE_PATH: the Claude Code executable (default: the Agent SDK's bundled one).
// - PI_CLAUDE_SDK_MAX_SESSIONS: live Claude Code processes kept (1-16, default 3).
// - PI_CLAUDE_SDK_IDLE_MINUTES: close a process idle this long (1-1440, default 20).
// - PI_CLAUDE_SDK_RELAY=0: no reminder relay; Claude Code talks to Anthropic directly.
// - PI_CLAUDE_SDK_ALLOW_USAGE_CREDITS=1: let turns continue that Anthropic charges to usage credits.
// - PI_CLAUDE_SDK_DEBUG=/path/log: routing, relay and rate-limit log.

export interface Config {
	pathToClaudeCodeExecutable?: string;
	maxSessions?: number;
	idleMinutes?: number;
	relay: boolean;
	allowUsageCredits: boolean;
	debug?: string;
}

const intIn =
	(lo: number, hi: number) =>
	(n: unknown): n is number =>
		Number.isInteger(n) && (n as number) >= lo && (n as number) <= hi;
const validMaxSessions = intIn(1, 16);
const validIdleMinutes = intIn(1, 24 * 60);

function intOf(value: string | undefined): number | undefined {
	if (value === undefined || value === "") return undefined;
	const n = Number(value);
	return Number.isInteger(n) ? n : undefined;
}

export function resolveConfig(env: Record<string, string | undefined> = process.env): Config {
	const maxSessions = intOf(env.PI_CLAUDE_SDK_MAX_SESSIONS);
	const idleMinutes = intOf(env.PI_CLAUDE_SDK_IDLE_MINUTES);
	return {
		...(env.PI_CLAUDE_SDK_CLAUDE_PATH ? { pathToClaudeCodeExecutable: env.PI_CLAUDE_SDK_CLAUDE_PATH } : {}),
		...(validMaxSessions(maxSessions) ? { maxSessions } : {}),
		...(validIdleMinutes(idleMinutes) ? { idleMinutes } : {}),
		relay: env.PI_CLAUDE_SDK_RELAY !== "0",
		allowUsageCredits: env.PI_CLAUDE_SDK_ALLOW_USAGE_CREDITS === "1",
		...(env.PI_CLAUDE_SDK_DEBUG ? { debug: env.PI_CLAUDE_SDK_DEBUG } : {}),
	};
}
