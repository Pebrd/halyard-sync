/**
 * Pure view-model for the sync sidebar panel (`sync-view.ts`'s `HalyardSyncView`
 * is a thin DOM renderer over this) — deliberately zero `obsidian` imports,
 * same reasoning as `statusbar.ts`'s header comment: the `obsidian` npm
 * package ships types only (no runtime JS), so anything importing it can't
 * be loaded under vitest. Keeping this split is what makes the panel's
 * formatting logic unit-testable at all.
 */

import type {
	SyncHistoryEntry,
	SyncHistoryOutcome,
	SyncPhaseTiming,
	SyncState,
	SyncStatusEvent,
} from "../sync/orchestrator";
import { HISTORY_OUTCOME_LABELS } from "./history-format";
import { formatRelativeTime, statusBarView, type SetupState } from "./statusbar";

const MAX_PANEL_HISTORY_ENTRIES = 5;

/** What each state is called in a timing breakdown: the user-facing verb, not
 * the internal name ("integrating" means nothing outside this codebase). */
const PHASE_LABELS: Record<SyncState, string> = {
	idle: "idle",
	staging: "staging",
	fetching: "fetch",
	integrating: "merge",
	pushing: "push",
	conflict: "conflict",
	error: "error",
	blocked: "blocked",
	locked: "locked",
	"external-write": "vault write",
};

/**
 * A wall-clock span as the shortest string that still reads as a measurement:
 * `450ms`, `4.2s`, `38s`, `1m 20s`. Sub-second precision only while the
 * fraction matters — "1m 20.3s" is noise.
 */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "—";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
	const minutes = Math.floor(seconds / 60);
	const rest = Math.round(seconds - minutes * 60);
	return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

/**
 * The phase breakdown line (`fetch 2.1s · staging 8.0s · push 4.9s`). Phases
 * under 100ms are dropped: they're rounding noise, and a list of them buries
 * the one phase that actually costs something. Null when nothing survives,
 * which the renderer shows as no line at all.
 */
export function formatPhaseTimings(phases: readonly SyncPhaseTiming[] | undefined): string | null {
	if (phases === undefined || phases.length === 0) return null;
	const parts = phases
		.filter((phase) => phase.ms >= 100)
		.map((phase) => `${PHASE_LABELS[phase.state]} ${formatDuration(phase.ms)}`);
	return parts.length === 0 ? null : parts.join(" · ");
}

/** A byte count as the shortest readable form: `512 B`, `48 KB`, `1.4 MB`.
 * One decimal only while it carries information (single digits). */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "—";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	const kb = bytes / 1024;
	if (kb < 10) return `${kb.toFixed(1)} KB`;
	if (kb < 1024) return `${Math.round(kb)} KB`;
	const mb = kb / 1024;
	return mb < 10 ? `${mb.toFixed(1)} MB` : `${Math.round(mb)} MB`;
}

/** The most recent round, as the panel's header block shows it. */
export interface SyncPanelLastRound {
	label: string;
	/** "1m ago" — the header's own age, not the full stamped date. */
	relative: string;
	/** "11s", or null for entries recorded outside a sync round (a conflict
	 * resolution), which have no duration to report. */
	duration: string | null;
	phases: string | null;
	message: string | null;
	/** "940 KB" of adapter reads, when the engine reported them. */
	bytes: string | null;
	/** Files re-read, and files the scan could trust from the stat alone. */
	readFiles: number | null;
	keptFiles: number | null;
}

function formatHistoryRow(entry: SyncHistoryEntry, now: number): SyncPanelHistoryRow {
	return {
		label: HISTORY_OUTCOME_LABELS[entry.outcome],
		relative: formatRelativeTime(entry.at, now),
		exact: new Date(entry.at).toLocaleString(),
		duration: entry.durationMs === undefined ? null : formatDuration(entry.durationMs),
		message: entry.message,
		tone: OUTCOME_TONES[entry.outcome],
	};
}

/**
 * Pure "next automatic sync" line. `nextFireAt` is the scheduler's estimate
 * (see `SyncScheduler.nextFireAt`'s own doc comment on precision/scope —
 * periodic interval only, not startup/foreground/edit triggers).
 */
export function formatNextSync(nextFireAt: number | null, isPaused: boolean, now: number): string {
	if (isPaused) return "Auto-sync is paused.";
	if (nextFireAt === null) {
		return "Periodic auto-sync is off — only startup, foreground, and edit triggers apply.";
	}
	const diffMs = nextFireAt - now;
	if (diffMs <= 0) return "Next automatic sync: due now.";
	const minutes = Math.round(diffMs / 60_000);
	if (minutes < 1) return "Next automatic sync: less than a minute.";
	return `Next automatic sync: in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

export interface SyncPanelHistoryRow {
	label: string;
	/** "3m ago" — what the row shows; the full stamp is noise at that size. */
	relative: string;
	/** Full stamped date, for the row's tooltip. */
	exact: string;
	/** Round length, formatted. Null for entries with no timing. */
	duration: string | null;
	message: string | null;
	/** Drives the row's colour. A list where a failed round looks exactly like
	 * a synced one is a list you have to read word by word. */
	tone: "ok" | "warn" | "error";
}

const OUTCOME_TONES: Record<SyncHistoryOutcome, SyncPanelHistoryRow["tone"]> = {
	synced: "ok",
	"conflict-resolved": "warn",
	error: "error",
};

export interface SyncPanelViewModel {
	headline: string;
	detail: string;
	syncing: boolean;
	/** The round that just finished, or null when nothing has run yet. */
	lastRound: SyncPanelLastRound | null;
	/** Mirrors the ribbon's left-click convention: conflicted state offers
	 * ONLY conflict resolution, an incomplete setup offers ONLY the wizard —
	 * neither ever shows alongside "sync now" — see `main.ts`'s
	 * `setupRibbonIcon`. */
	primaryAction: "sync" | "resolveConflict" | "clearExternalWriteBlock" | "setup" | "enableOnDevice";
	/** Only meaningful when `primaryAction` is "setup" — distinguishes
	 * "never started" from "started but never finished" wording. */
	setupButtonText: "Run setup wizard" | "Continue setup";
	nextSyncText: string;
	recentHistory: SyncPanelHistoryRow[];
	hasMoreHistory: boolean;
}

export function buildSyncPanelViewModel(
	event: SyncStatusEvent,
	history: readonly SyncHistoryEntry[],
	now: number,
	nextFireAt: number | null,
	isPaused: boolean,
	setupState: SetupState,
	hasExternalWriteBlock = false,
	syncEnabledOnDevice = true
): SyncPanelViewModel {
	const view = statusBarView(event, now, isPaused, setupState, !syncEnabledOnDevice);
	const syncing =
		event.state === "external-write" ||
		event.state === "staging" ||
		event.state === "fetching" ||
		event.state === "integrating" ||
		event.state === "pushing";
	const ordered = [...history].reverse();
	const latest = ordered[0];
	const primaryAction =
		!syncEnabledOnDevice
			? "enableOnDevice"
			: setupState !== "ready"
				? "setup"
				: event.state === "conflict"
					? "resolveConflict"
					: hasExternalWriteBlock
						? "clearExternalWriteBlock"
						: "sync";
	return {
		headline: view.text,
		detail: view.tooltip,
		syncing,
		lastRound: latest === undefined
			? null
			: {
				label: HISTORY_OUTCOME_LABELS[latest.outcome],
				relative: formatRelativeTime(latest.at, now),
				duration: latest.durationMs === undefined ? null : formatDuration(latest.durationMs),
				phases: formatPhaseTimings(latest.phases),
				message: latest.message,
				bytes: latest.bytesRead === undefined ? null : formatBytes(latest.bytesRead),
				readFiles: latest.filesRead ?? null,
				keptFiles: latest.filesKept ?? null,
			},
		primaryAction,
		setupButtonText: setupState === "incomplete" ? "Continue setup" : "Run setup wizard",
		nextSyncText: !syncEnabledOnDevice
			? "Sync is off on this device. Nothing is pulled or pushed here."
			: formatNextSync(nextFireAt, isPaused, now),
		// The header above already IS the latest round; repeating it as the
		// first row of "recent activity" wasted a fifth of the list on the
		// same event twice.
		recentHistory: ordered
			.slice(1, MAX_PANEL_HISTORY_ENTRIES + 1)
			.map((entry) => formatHistoryRow(entry, now)),
		hasMoreHistory: ordered.length - 1 > MAX_PANEL_HISTORY_ENTRIES,
	};
}
