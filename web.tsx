// The provider kind on the page: its title and icon, the status line under its name (the login, or the plan usage),
// and its Settings part (its models, the plan's usage windows, how to sign in).

import { Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	NeurologyIcon,
	RowList,
	type ThingSettingsProps,
	thingPage,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
import { ClaudeSubKind, type PlanState, type PlanWindow } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./web.module.css";

/** What the status line reads. */
const STATUS_READ = ["plan"] as const;

/** What the Settings part reads. */
const SETTINGS_READ = ["plan", "models", "info"] as const;

export default defineFacet((_host, self) => {
	thingPage(self, ClaudeSubKind, {
		title: messages.message("kindTitle"),
		icon: NeurologyIcon,
		views: [],
		configuration: true,
		status: { component: PlanStatus, read: STATUS_READ },
		settings: { component: ClaudeSettings, read: SETTINGS_READ },
	});
	self.contribute(Translations, messages.translations);
});

/** How full a window is: ok, from 80% a warning, from 95% (or when Anthropic refuses) at the limit. */
type Level = "ok" | "warning" | "limit";

function levelOf(window: PlanWindow): Level {
	if (window.status === "rejected" || window.used >= 0.95) return "limit";
	if (window.status === "allowed_warning" || window.used >= 0.8) return "warning";
	return "ok";
}

/** A window as it applies at `now`: none once it reset, since its usage is not known then. */
function current(window: PlanWindow | undefined, now: number): PlanWindow | undefined {
	return window !== undefined && (window.resetsAt === undefined || window.resetsAt > now) ? window : undefined;
}

function Dot({ level }: { readonly level: Level }) {
	return <span className={styles.dot} data-level={level} />;
}

/** The status line: see the file's head. */
function PlanStatus({ held }: ThingSettingsProps<typeof ClaudeSubKind, typeof STATUS_READ>) {
	const { t } = useMessages(messages);
	const { plan } = held.data;
	if (plan.signedIn === false)
		return (
			<Text data-claude-sub-status="signed-out">
				<Dot level="limit" />
				{t("statusSignedOut")}
			</Text>
		);
	const now = Date.now();
	const windows = [
		[t("fiveHourShort"), current(plan.fiveHour, now)],
		[t("sevenDayShort"), current(plan.sevenDay, now)],
	] as const;
	const shown = windows.flatMap(([label, window]) => (window === undefined ? [] : [{ label, window }]));
	if (shown.length === 0)
		return (
			<Text data-claude-sub-status="ready">
				<Dot level="ok" />
				{t("statusReady")}
			</Text>
		);
	const levels = shown.map(({ window }) => levelOf(window));
	const level: Level = levels.includes("limit") ? "limit" : levels.includes("warning") ? "warning" : "ok";
	const text = shown
		.map(({ label, window }) => t("statusWindow", label, window.used))
		.reduce((first, second) => t("joined", first, second));
	return (
		<Text data-claude-sub-status={level}>
			<Dot level={level} />
			{text}
		</Text>
	);
}

/** The Settings part: see the file's head. */
function ClaudeSettings({ held }: ThingSettingsProps<typeof ClaudeSubKind, typeof SETTINGS_READ>) {
	const { t } = useMessages(messages);
	const { plan, models, info } = held.data;
	const now = Date.now();
	return (
		<Stack align="stretch" gap="small">
			<RowList data={{ "data-claude-sub-settings": "" }}>
				<ModelsRow models={models.rows} providerName={info.providerName} />
				<ValueRow label={t("fiveHour")} value={<WindowText now={now} window={plan.fiveHour} />} />
				<ValueRow label={t("sevenDay")} value={<WindowText now={now} window={plan.sevenDay} />} />
			</RowList>
			<Text>{plan.at > 0 ? t("joined", t("usageNote", plan.at), t("signInNote")) : t("signInNote")}</Text>
		</Stack>
	);
}

/** A window's usage and reset time, as a Settings row shows it. */
function WindowText({ window, now }: { readonly window: PlanState["fiveHour"]; readonly now: number }) {
	const { t } = useMessages(messages);
	const shown = current(window, now);
	if (shown === undefined) return <>{t("notKnown")}</>;
	if (shown.status === "rejected") return <>{t("limitReached")}</>;
	if (shown.resetsAt === undefined) return <>{t("used", shown.used)}</>;
	const soon = shown.resetsAt - now < 24 * 3600 * 1000;
	return (
		<>{soon ? t("usedResetsSoon", shown.used, shown.resetsAt) : t("usedResetsLater", shown.used, shown.resetsAt)}</>
	);
}
