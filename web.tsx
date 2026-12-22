// The provider kind on the page: its title and icon, the status line under its name and its Settings part (its models,
// the plan's usage windows, how to sign in), and the plan usage in a session composer's footer row, beside the built-in
// figures, while the conversation's model is one of this provider's.

import { Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, type IdOf, type SessionId, Translations, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ConversationChoice } from "@earendil-works/pi-roam/v1/sessions";
import {
	ErrorLine,
	NeurologyIcon,
	Popover,
	RowList,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useHeld,
	useMessages,
	usePopup,
	useThing,
	useThings,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { ClaudeSubKind, type PlanState, type PlanWindow } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./web.module.css";

/** What the status line and the footer read. */
const PLAN_READ = ["plan"] as const;

/** What the Settings part reads. */
const SETTINGS_READ = ["plan", "models", "info", "modelsRefreshedAt"] as const;

/** What the footer reads of the conversation: its model choice. */
const CHOICE_READ = ["model"] as const;

export default defineFacet((_host, self) => {
	thingPage(self, ClaudeSubKind, {
		title: messages.message("kindTitle"),
		icon: NeurologyIcon,
		views: [],
		configuration: true,
		status: { component: PlanStatus, read: PLAN_READ },
		settings: { component: ClaudeSettings, read: SETTINGS_READ },
	});
	composerPart(self, { slot: "footer", part: "svx.claude-sub.plan", component: PlanFooter });
	self.contribute(Translations, messages.translations);
});

/** How full the plan is: ok, from 80% of a limit a warning, from 95% (or when Anthropic refuses) at the limit. */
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

/** The plugin's translator, as `useMessages(messages)` gives it. */
function useTranslate() {
	return useMessages(messages).t;
}

type Translate = ReturnType<typeof useTranslate>;

/**
 * The plan in one short line ("5h 29% · 7d 2%") and how full it is; signed out, a line that says so; `undefined` while
 * nothing is known.
 */
function summary(
	plan: PlanState,
	now: number,
	t: Translate,
): { readonly text: string; readonly level: Level } | undefined {
	if (plan.signedIn === false) return { text: t("signedOutShort"), level: "limit" };
	const shown = [
		[t("fiveHourShort"), current(plan.fiveHour, now)],
		[t("sevenDayShort"), current(plan.sevenDay, now)],
	].flatMap(([label, window]) =>
		window === undefined ? [] : [{ label: label as string, window: window as PlanWindow }],
	);
	if (shown.length === 0) return undefined;
	const levels = shown.map(({ window }) => levelOf(window));
	const level: Level = levels.includes("limit") ? "limit" : levels.includes("warning") ? "warning" : "ok";
	const text = shown
		.map(({ label, window }) => t("statusWindow", label, window.used))
		.reduce((first, second) => t("joined", first, second));
	return { text, level };
}

function Dot({ level }: { readonly level: Level }) {
	return <span className={styles.dot} data-level={level} />;
}

/** The status line under the provider's name in its Settings. */
function PlanStatus({ held }: ThingSettingsProps<typeof ClaudeSubKind, typeof PLAN_READ>) {
	const t = useTranslate();
	const line = summary(held.data.plan, Date.now(), t) ?? { text: t("statusReady"), level: "ok" as const };
	return (
		<Text data-claude-sub-status={line.level}>
			<Dot level={line.level} />
			{held.data.plan.signedIn === false ? t("statusSignedOut") : line.text}
		</Text>
	);
}

/**
 * The Settings part: the models, when pi.dev's catalog was checked last with Refresh models for Manage, the two usage
 * windows, and notes on the usage and the sign-in.
 */
function ClaudeSettings({ held, readOnly }: ThingSettingsProps<typeof ClaudeSubKind, typeof SETTINGS_READ>) {
	const t = useTranslate();
	const { plan, models, info, modelsRefreshedAt } = held.data;
	const refresh = readOnly ? undefined : held.can.manage?.refreshModels;
	const refreshing = useAction(held.can.manage);
	const now = Date.now();
	return (
		<Stack align="stretch" gap="small">
			<RowList data={{ "data-claude-sub-settings": "" }}>
				<ModelsRow models={models.rows} providerName={info.providerName} />
				<ModelsRefreshedRow
					refresh={
						refresh === undefined
							? undefined
							: { run: () => void refreshing.run((ctx) => refresh({}, ctx)), pending: refreshing.pending }
					}
					refreshedAt={modelsRefreshedAt}
				/>
				<ValueRow label={t("fiveHour")} value={<WindowText now={now} window={plan.fiveHour} />} />
				<ValueRow label={t("sevenDay")} value={<WindowText now={now} window={plan.sevenDay} />} />
			</RowList>
			<ErrorLine text={refreshing.error} />
			{plan.at > 0 ? <Text>{t("usageNote", plan.at)}</Text> : null}
			<Text>{t("signInNote")}</Text>
		</Stack>
	);
}

/** A window's usage and reset time. */
function WindowText({ window, now }: { readonly window: PlanState["fiveHour"]; readonly now: number }) {
	const t = useTranslate();
	const shown = current(window, now);
	if (shown === undefined) return <>{t("notKnown")}</>;
	if (shown.status === "rejected") return <>{t("limitReached")}</>;
	if (shown.resetsAt === undefined) return <>{t("used", shown.used)}</>;
	const soon = shown.resetsAt - now < 24 * 3600 * 1000;
	return (
		<>{soon ? t("usedResetsSoon", shown.used, shown.resetsAt) : t("usedResetsLater", shown.used, shown.resetsAt)}</>
	);
}

/**
 * The composer footer's part: the plan usage of the conversation's provider, at the row's end (web.module.css). The mark
 * takes no room: it only names this part's place in the row, also while it shows nothing.
 */
function PlanFooter({ where }: ComposerButtonProps) {
	const { workspace, session, conversation } = where;
	return (
		<>
			<span className={styles.mark} />
			{session === undefined || conversation === undefined ? null : (
				<ConversationPlan conversation={conversation} session={session} workspace={workspace} />
			)}
		</>
	);
}

/**
 * The usage while conversation `conversation` of session `session` runs on a model of a Claude Code provider that
 * reaches `workspace` (the session's place).
 */
function ConversationPlan({
	workspace,
	session,
	conversation,
}: {
	readonly workspace: WorkspaceId;
	readonly session: SessionId;
	readonly conversation: ConversationKey;
}) {
	// The composer holds the same choice: one reference serves both.
	const choice = useHeld(ConversationChoice, { session, conversation }, CHOICE_READ);
	const providers = useThings(workspace, { kind: ClaudeSubKind });
	const chosen = choice.kind === "ready" ? choice.held.data.model?.provider : undefined;
	const row =
		chosen === undefined || providers.kind !== "ready"
			? undefined
			: providers.rows.find(({ thing }) => (thing as string) === chosen);
	// The list's filter names the kind: its rows are things of it.
	return row === undefined ? null : (
		<PlanFigure thing={row.thing as IdOf<typeof ClaudeSubKind>} workspace={workspace} />
	);
}

/** The usage as a figure of the footer, with the windows' detail in a popover above it. */
function PlanFigure({
	workspace,
	thing,
}: {
	readonly workspace: WorkspaceId;
	readonly thing: IdOf<typeof ClaudeSubKind>;
}) {
	const t = useTranslate();
	const popup = usePopup();
	const hold = useThing(ClaudeSubKind, workspace, thing, PLAN_READ);
	if (hold.kind !== "ready") return null;
	const { plan } = hold.held.data;
	const now = Date.now();
	const line = summary(plan, now, t);
	if (line === undefined) return null;
	return (
		<Popover.Root popup={popup}>
			<Popover.Trigger
				aria-label={t("footerName", line.text)}
				className={styles.usage}
				data-claude-sub-usage={line.level}
			>
				{line.text}
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner align="end" side="top" sideOffset={4}>
					<Popover.Popup data-claude-sub-usage-detail="">
						<div className={styles.detail}>
							<Popover.Title>{t("planTitle")}</Popover.Title>
							<dl className={styles.rows}>
								<div>
									<dt>{t("fiveHour")}</dt>
									<dd>
										<WindowText now={now} window={plan.fiveHour} />
									</dd>
								</div>
								<div>
									<dt>{t("sevenDay")}</dt>
									<dd>
										<WindowText now={now} window={plan.sevenDay} />
									</dd>
								</div>
							</dl>
							<p className={styles.note}>
								{plan.signedIn === false ? t("signInNote") : plan.at > 0 ? t("usageNote", plan.at) : null}
							</p>
						</div>
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}
