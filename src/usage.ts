import type { IncomingHttpHeaders } from "node:http";

/** One plan usage window, from Anthropic's `anthropic-ratelimit-unified-<window>-*` response headers. */
export interface UsageWindow {
	/** Share of the window used, 0 to 1. */
	utilization: number;
	/** Unix time in milliseconds when the window resets. */
	resetsAt?: number;
	status?: string;
}

/** The plan usage that Anthropic reported on the last Messages response. */
export interface PlanUsage {
	fiveHour?: UsageWindow;
	sevenDay?: UsageWindow;
}

export type UsageLevel = "ok" | "warning" | "error";

const PREFIX = "anthropic-ratelimit-unified-";

function header(h: IncomingHttpHeaders, name: string): string | undefined {
	const v = h[PREFIX + name];
	return Array.isArray(v) ? v[0] : v;
}

function parseWindow(h: IncomingHttpHeaders, key: string): UsageWindow | undefined {
	const utilization = Number.parseFloat(header(h, `${key}-utilization`) ?? "");
	if (!Number.isFinite(utilization)) return undefined;
	const reset = Number.parseInt(header(h, `${key}-reset`) ?? "", 10);
	const status = header(h, `${key}-status`);
	return { utilization, ...(Number.isFinite(reset) ? { resetsAt: reset * 1000 } : {}), ...(status ? { status } : {}) };
}

/** Read the 5-hour and 7-day windows from a response. Returns undefined when the response has neither. */
export function parseUsageHeaders(h: IncomingHttpHeaders): PlanUsage | undefined {
	const fiveHour = parseWindow(h, "5h");
	const sevenDay = parseWindow(h, "7d");
	if (!fiveHour && !sevenDay) return undefined;
	return { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) };
}

const pad = (n: number) => String(n).padStart(2, "0");
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** A reset time in local time: "16:00" within a day, else the weekday. */
function formatReset(at: number, now: number): string {
	const d = new Date(at);
	return at - now < 24 * 3600_000 ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : DAYS[d.getDay()];
}

function windowLevel(w: UsageWindow): UsageLevel {
	if (w.status === "rejected" || w.utilization >= 0.95) return "error";
	if (w.status === "allowed_warning" || w.utilization >= 0.8) return "warning";
	return "ok";
}

/**
 * The footer text, for example "5h 12% ↻16:00 · 7d 31% ↻Fri". A window whose reset time is past
 * shows "–", because its usage is no longer known. The level is that of the fullest window.
 */
export function formatUsage(u: PlanUsage, now = Date.now()): { text: string; level: UsageLevel } {
	const parts: string[] = [];
	let level: UsageLevel = "ok";
	for (const [label, w] of [
		["5h", u.fiveHour],
		["7d", u.sevenDay],
	] as const) {
		if (!w) continue;
		if (w.resetsAt !== undefined && w.resetsAt <= now) {
			parts.push(`${label} –`);
			continue;
		}
		const l = windowLevel(w);
		if (l === "error" || (l === "warning" && level === "ok")) level = l;
		parts.push(
			`${label} ${Math.round(w.utilization * 100)}%${w.resetsAt !== undefined ? ` ↻${formatReset(w.resetsAt, now)}` : ""}`,
		);
	}
	return { text: parts.join(" · "), level };
}
