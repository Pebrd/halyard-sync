/**
 * Right-sidebar panel: a persistent, always-visible view of sync status,
 * next scheduled sync, and recent history, with a one-click resync/resolve
 * action — the standing complement to the status bar (whose detail lives in
 * a tooltip that disappears the moment you look away) and the ribbon's
 * right-click menu (one-shot actions, no live view). Scoped to what this
 * plugin actually tracks: no diff/staging UI, since conflict resolution
 * already has its own modal (`ConflictModal`) this panel just opens.
 *
 * Thin renderer only — all formatting logic lives in `sync-panel-model.ts`
 * (obsidian-import-free, unit-tested); see that file's header comment for why.
 */

import { ItemView, Notice, Platform, Setting, type WorkspaceLeaf } from "obsidian";
import { HALYARD_SYNC_ICON_ID } from "./icon";
import { SyncHistoryModal } from "./modals";
import {
	buildActiveNoteGitDetailsViewModel,
	type ActiveNoteGitDetailsPanelState,
} from "./active-note-git-details";
import {
	buildSyncPanelViewModel,
	type SyncPanelViewModel,
} from "./sync-panel-model";
import type HalyardSyncPlugin from "../main";

export const HALYARD_SYNC_VIEW_TYPE = "halyard-sync-panel";

export class HalyardSyncView extends ItemView {
	private unsubscribe: (() => void) | null = null;
	private refreshTimer: number | null = null;
	private activeNoteRefreshTimer: number | null = null;
	private activeNoteRequest = 0;
	private activeNoteDetails: ActiveNoteGitDetailsPanelState = { kind: "not-applicable" };
	private lastSyncAt: number | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly plugin: HalyardSyncPlugin
	) {
		super(leaf);
	}

	getViewType(): string {
		return HALYARD_SYNC_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Halyard Sync";
	}

	getIcon(): string {
		return HALYARD_SYNC_ICON_ID;
	}

	async onOpen(): Promise<void> {
		this.lastSyncAt = this.plugin.orchestrator.status.lastSyncAt;
		this.unsubscribe = this.plugin.orchestrator.on((event) => {
			this.render();
			if (event.lastSyncAt !== this.lastSyncAt) {
				this.lastSyncAt = event.lastSyncAt;
				this.scheduleActiveNoteRefresh();
			}
		});
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.scheduleActiveNoteRefresh()));
		this.registerEvent(this.app.workspace.on("file-open", () => this.scheduleActiveNoteRefresh()));
		// Keeps relative times and the next-sync countdown fresh even when no
		// status event fires for a while — same interval statusbar.ts's
		// controller already uses for the same reason.
		this.refreshTimer = window.setInterval(() => this.render(), 30_000);
		this.render();
		this.scheduleActiveNoteRefresh();
	}

	async onClose(): Promise<void> {
		this.activeNoteRequest += 1;
		this.unsubscribe?.();
		this.unsubscribe = null;
		if (this.refreshTimer !== null) {
			window.clearInterval(this.refreshTimer);
			this.refreshTimer = null;
		}
		if (this.activeNoteRefreshTimer !== null) {
			window.clearTimeout(this.activeNoteRefreshTimer);
			this.activeNoteRefreshTimer = null;
		}
	}

	private scheduleActiveNoteRefresh(): void {
		if (this.activeNoteRefreshTimer !== null) return;
		this.activeNoteRefreshTimer = window.setTimeout(() => {
			this.activeNoteRefreshTimer = null;
			void this.refreshActiveNoteDetails();
		}, 0);
	}

	private async refreshActiveNoteDetails(): Promise<void> {
		const file = this.app.workspace.getActiveFile();
		const path = file !== null && file.extension.toLowerCase() === "md" ? file.path : null;
		const request = ++this.activeNoteRequest;
		if (path === null) {
			this.activeNoteDetails = { kind: "not-applicable" };
			this.render();
			return;
		}
		this.activeNoteDetails = { kind: "loading", path };
		this.render();
		try {
			const result = await this.plugin.getActiveNoteGitDetails(path);
			if (request !== this.activeNoteRequest) return;
			this.activeNoteDetails = result;
		} catch (err) {
			if (request !== this.activeNoteRequest) return;
			this.activeNoteDetails = { kind: "error", path, message: String(err) };
		}
		this.render();
	}

	private renderActiveNoteGitDetails(container: HTMLElement): void {
		const model = buildActiveNoteGitDetailsViewModel(this.activeNoteDetails);
		const section = container.createDiv({ cls: "halyard-active-note-git-details" });
		section.createEl("h4", { text: "Active note Git details" });
		if (model.path !== null) section.createEl("p", { text: model.path, cls: "halyard-active-note-git-path" });
		section.createEl("p", { text: model.message, cls: "halyard-active-note-git-message" });
		if (model.commitMessage !== null) {
			section.createEl("p", { text: model.commitMessage, cls: "halyard-active-note-git-commit-message" });
		}
		for (const row of model.rows) {
			const setting = new Setting(section).setName(row.label).setDesc(row.value);
			if (row.copyValue !== undefined) {
				setting.addButton((button) => {
					button
						.setButtonText("Copy")
						.setTooltip(`${row.copyLabel ?? "Copy value"}: ${row.copyValue}`)
						.onClick(() => void this.copyValue(row.copyValue as string));
					button.buttonEl.setAttribute("aria-label", `${row.copyLabel ?? "Copy value"}: ${row.copyValue}`);
				});
			}
		}
	}

	private async copyValue(value: string): Promise<void> {
		try {
			if (navigator.clipboard === undefined) throw new Error("Clipboard access is unavailable");
			await navigator.clipboard.writeText(value);
			new Notice("Halyard Sync: commit hash copied");
		} catch {
			new Notice("Halyard Sync: could not copy the commit hash");
		}
	}

	/** Header block: the state is the headline, the numbers support it. On
	 * mobile this is the only progress signal the plugin has — there is no
	 * status bar, and a spinner that lasts a minute says nothing. */
	private renderHeader(container: HTMLElement, model: SyncPanelViewModel): void {
		const header = container.createDiv({ cls: "halyard-sync-header" });
		const titleRow = header.createDiv({ cls: "halyard-sync-title-row" });
		titleRow.createEl("h3", { text: model.headline });
		if (model.lastRound !== null) {
			titleRow.createSpan({ text: model.lastRound.relative, cls: "halyard-sync-age" });
		}

		// Two lines, not one: duration + bytes answer "how much did this cost",
		// the phase breakdown answers "where did it go". Five metrics on one
		// line is a wall of small grey text on a phone.
		const summary: string[] = [];
		if (model.lastRound?.duration != null) summary.push(model.lastRound.duration);
		if (model.lastRound?.bytes != null) summary.push(`${model.lastRound.bytes} read`);
		if (summary.length > 0) {
			const line = header.createDiv({ text: summary.join(" · "), cls: "halyard-sync-meta" });
			if (model.lastRound?.readFiles != null) {
				const files = `${model.lastRound.readFiles} file${
					model.lastRound.readFiles === 1 ? "" : "s"
				} re-read`;
				const kept =
					model.lastRound.keptFiles === null
						? ""
						: `, ${model.lastRound.keptFiles} trusted from their stat`;
				line.setAttribute("title", files + kept);
			}
		}
		if (model.lastRound?.phases != null) {
			header.createDiv({ text: model.lastRound.phases, cls: "halyard-sync-meta" });
		}

		// The detail line is the status bar's tooltip: useful when it says what
		// went wrong, noise when it repeats the headline. Keep it to errors and
		// hand it a tooltip for the full text.
		if (model.detail.length > 0 && model.detail !== model.headline) {
			const detail = header.createDiv({ text: model.detail, cls: "halyard-sync-detail" });
			detail.setAttribute("title", model.detail);
		}
		header.createDiv({ text: model.nextSyncText, cls: "halyard-sync-next-sync" });
	}

	private render(): void {
		const container = this.contentEl;
		container.empty();
		container.addClass("halyard-sync-view");
		// Mobile drops this panel into the drawer that also holds Files,
		// Search and Tags: same view, thumb-sized targets and no dense
		// sections. See styles.css's `.is-mobile` block.
		const compact = Platform.isMobile;
		if (compact) container.addClass("is-mobile");

		const model = buildSyncPanelViewModel(
			this.plugin.orchestrator.status,
			this.plugin.orchestrator.history,
			Date.now(),
			this.plugin.scheduler.nextFireAt,
			this.plugin.settings.autoSyncPaused,
			this.plugin.setupState(),
			this.plugin.orchestrator.hasExternalWriteBlock,
			this.plugin.settings.syncEnabledOnDevice
		);

		this.renderHeader(container, model);
		if (!compact) this.renderActiveNoteGitDetails(container);

		if (model.primaryAction === "setup") {
			// Nothing to sync/resolve/schedule yet — a "Sync now" button here
			// would just bounce back to this same wizard via syncNow()'s own
			// guard, so skip straight to it instead of the normal sync UI below.
			new Setting(container).addButton((btn) =>
				btn
					.setButtonText(model.setupButtonText)
					.setCta()
					.onClick(() => this.plugin.openSetupWizard())
			);
			return;
		}

		const actions = container.createDiv({ cls: "halyard-sync-actions" });
		if (model.primaryAction === "resolveConflict") {
			actions.createEl("button", { text: "Resolve conflict", cls: "mod-cta" }).onclick = () =>
				void this.plugin.openConflictModal();
		} else if (model.primaryAction === "clearExternalWriteBlock") {
			actions.createEl("button", { text: "Clear generated-write block", cls: "mod-warning" })
				.onclick = () => void this.plugin.clearExternalWriteBlock();
		} else if (model.primaryAction === "enableOnDevice") {
			// Sync is off for this client. One button, and the explanation sits
			// above it: turning it on here starts a sync immediately.
			actions.createEl("button", { text: "Turn on for this device", cls: "mod-cta" })
				.onclick = () => void this.plugin.setSyncEnabledOnDevice(true);
		} else {
			const button = actions.createEl("button", {
				text: model.syncing ? "Syncing…" : "Sync now",
				cls: "mod-cta",
			});
			button.disabled = model.syncing;
			button.onclick = () => this.plugin.syncNow();
		}

		const sectionHead = container.createDiv({ cls: "halyard-sync-section-head" });
		sectionHead.createSpan({ text: "Recent activity", cls: "halyard-sync-section-title" });
		const viewAll = sectionHead.createEl("button", {
			text: model.hasMoreHistory ? "View all" : "History",
			cls: "halyard-sync-link-button",
		});
		viewAll.onclick = () =>
			new SyncHistoryModal(this.app, this.plugin.orchestrator.history).open();

		if (model.recentHistory.length === 0) {
			container.createDiv({
				text: "No earlier rounds yet.",
				cls: "halyard-sync-empty",
			});
			return;
		}
		const list = container.createEl("ul", { cls: "halyard-sync-history-list" });
		for (const row of model.recentHistory) {
			const item = list.createEl("li", { cls: `is-${row.tone}` });
			item.setAttribute("title", row.exact);
			const line = item.createDiv({ cls: "halyard-sync-history-line" });
			line.createSpan({ text: row.label, cls: "halyard-sync-history-label" });
			if (row.duration !== null) {
				line.createSpan({ text: row.duration, cls: "halyard-sync-history-duration" });
			}
			line.createSpan({ text: row.relative, cls: "halyard-sync-history-when" });
			if (row.message !== null) {
				item.createDiv({ text: row.message, cls: "halyard-sync-history-message" });
			}
		}
	}
}
