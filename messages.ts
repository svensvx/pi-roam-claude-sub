// The texts people read: the kind's title and tick, its status line, Settings rows and composer figure, and the refusals
// of its methods.

import { formatNumber, formatTime } from "@earendil-works/pi-roam/v1";
import { claudeSubPlugin } from "./plugin.ts";

/** A part of a limit as a percent ("12%"). One options object, so one formatter per reader's language. */
const PERCENT: Intl.NumberFormatOptions = { style: "percent", maximumFractionDigits: 0 };

/** A reset time within the next day ("16:00"). */
const TIME: Intl.DateTimeFormatOptions = { timeStyle: "short" };

/** A later reset time ("Fri 16:00"). */
const DAY_TIME: Intl.DateTimeFormatOptions = { weekday: "short", hour: "numeric", minute: "2-digit" };

/** When the usage was reported ("22 Dec 2026, 10:41"). */
const AS_OF: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };

const percent = (used: number) => formatNumber(used, PERCENT);

export const messages = claudeSubPlugin.messages({
	en: {
		kindTitle: "Claude Subscription",
		tickReport: "Report plan usage",
		statusReady: "Uses the Claude Code login on this machine",
		statusSignedOut: "Claude Code is not signed in on this machine",
		signedOutShort: "Claude Code signed out",
		planTitle: "Claude plan",
		footerName: (text: string) => `Claude plan usage: ${text}`,
		statusWindow: (label: string, used: number) => `${label} ${percent(used)}`,
		joined: (first: string, second: string) => `${first} · ${second}`,
		fiveHourShort: "5h",
		sevenDayShort: "7d",
		fiveHour: "5-hour limit",
		sevenDay: "7-day limit",
		used: (used: number) => `${percent(used)} used`,
		usedResetsSoon: (used: number, at: number) => `${percent(used)} used · resets ${formatTime(at, TIME)}`,
		usedResetsLater: (used: number, at: number) => `${percent(used)} used · resets ${formatTime(at, DAY_TIME)}`,
		limitReached: "Limit reached",
		notKnown: "Not known yet",
		usageNote: (at: number) => `Usage as of ${formatTime(at, AS_OF)}, from the last answer.`,
		signInNote: "To sign in, run claude in a terminal on this machine, then /login.",
		signInRefused: "Claude Code signs in on this machine: run claude in a terminal, then /login.",
		refreshRefused: "This Pi fetches no model catalogs: the models are those that come with Pi.",
	},
	de: {
		kindTitle: "Claude Subscription",
		tickReport: "Plan-Nutzung melden",
		statusReady: "Nutzt die Claude-Code-Anmeldung auf diesem Gerät",
		statusSignedOut: "Claude Code ist auf diesem Gerät nicht angemeldet",
		signedOutShort: "Claude Code abgemeldet",
		planTitle: "Claude-Plan",
		footerName: (text: string) => `Claude-Plan-Nutzung: ${text}`,
		statusWindow: (label: string, used: number) => `${label} ${percent(used)}`,
		joined: (first: string, second: string) => `${first} · ${second}`,
		fiveHourShort: "5 Std.",
		sevenDayShort: "7 T.",
		fiveHour: "5-Stunden-Limit",
		sevenDay: "7-Tage-Limit",
		used: (used: number) => `${percent(used)} genutzt`,
		usedResetsSoon: (used: number, at: number) => `${percent(used)} genutzt · neu ab ${formatTime(at, TIME)}`,
		usedResetsLater: (used: number, at: number) => `${percent(used)} genutzt · neu ab ${formatTime(at, DAY_TIME)}`,
		limitReached: "Limit erreicht",
		notKnown: "Noch nicht bekannt",
		usageNote: (at: number) => `Stand ${formatTime(at, AS_OF)}, aus der letzten Antwort.`,
		signInNote: "Zum Anmelden im Terminal auf diesem Gerät claude ausführen, dann /login.",
		signInRefused: "Claude Code meldet sich auf diesem Gerät an: im Terminal claude ausführen, dann /login.",
		refreshRefused: "Dieses Pi lädt keine Modellkataloge: Die Modelle sind die, die mit Pi kommen.",
	},
});
