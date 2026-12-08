import { describe, expect, it } from "vitest";
import {
	buildSyncPanelViewModel,
	formatBytes,
	formatDuration,
	formatNextSync,
	formatPhaseTimings,
} from "../src/ui/sync-panel-model";
import type { SyncHistoryEntry, SyncStatusEvent } from "../src/sync/orchestrator";

function event(partial: Partial<SyncStatusEvent>): SyncStatusEvent {
	return {
		state: "idle",
		reason: null,
		message: null,
		lastSyncAt: null,
		conflictFiles: null,
		prUrl: null,
		...partial,
	};
}

describe("formatNextSync", () => {
	it("reports paused regardless of nextFireAt", () => {
		expect(formatNextSync(1_000, true, 0)).toBe("Auto-sync is paused.");
		expect(formatNextSync(null, true, 0)).toBe("Auto-sync is paused.");
	});

	it("reports the interval as off when nextFireAt is null and not paused", () => {
		expect(formatNextSync(null, false, 0)).toBe(
			"Periodic auto-sync is off — only startup, foreground, and edit triggers apply."
		);
	});

	it("reports 'due now' once the estimate has passed", () => {
		expect(formatNextSync(1_000, false, 5_000)).toBe("Next automatic sync: due now.");
		expect(formatNextSync(5_000, false, 5_000)).toBe("Next automatic sync: due now.");
	});

	it("rounds to whole minutes, singular vs plural", () => {
		expect(formatNextSync(60_000, false, 0)).toBe("Next automatic sync: in 1 minute.");
		expect(formatNextSync(5 * 60_000, false, 0)).toBe("Next automatic sync: in 5 minutes.");
	});

	it("reports 'less than a minute' below the rounding threshold", () => {
		expect(formatNextSync(20_000, false, 0)).toBe("Next automatic sync: less than a minute.");
	});
});

describe("buildSyncPanelViewModel", () => {
	it("carries the status bar's headline/detail through unchanged", () => {
		const model = buildSyncPanelViewModel(
			event({ state: "error", message: "network unreachable" }),
			[],
			0,
			null,
			false,
			"ready"
		);
		expect(model.headline).toBe("✗ sync error");
		expect(model.detail).toBe("network unreachable");
	});

	it("flags syncing for every active-sync state", () => {
		for (const state of ["staging", "fetching", "integrating", "pushing", "external-write"] as const) {
			const model = buildSyncPanelViewModel(event({ state }), [], 0, null, false, "ready");
			expect(model.syncing).toBe(true);
			expect(model.primaryAction).toBe("sync");
		}
	});

	it("offers a clear action for a persisted external-write block", () => {
		const model = buildSyncPanelViewModel(
			event({ state: "blocked", message: "external write failed" }),
			[],
			0,
			null,
			false,
			"ready",
			true
		);
		expect(model.primaryAction).toBe("clearExternalWriteBlock");
	});

	it("routes to resolveConflict only in the conflict state, never alongside sync", () => {
		const conflicted = buildSyncPanelViewModel(
			event({ state: "conflict", message: "2 files" }),
			[],
			0,
			null,
			false,
			"ready"
		);
		expect(conflicted.primaryAction).toBe("resolveConflict");

		const idle = buildSyncPanelViewModel(event({ state: "idle" }), [], 0, null, false, "ready");
		expect(idle.primaryAction).toBe("sync");
	});

	it("routes to setup, overriding conflict/error/anything else, when unconfigured or incomplete", () => {
		for (const state of ["idle", "conflict", "error", "blocked", "locked"] as const) {
			const unconfigured = buildSyncPanelViewModel(event({ state }), [], 0, null, false, "unconfigured");
			expect(unconfigured.primaryAction).toBe("setup");
			expect(unconfigured.headline).toBe("⚙ set up Halyard Sync");
			expect(unconfigured.setupButtonText).toBe("Run setup wizard");

			const incomplete = buildSyncPanelViewModel(event({ state }), [], 0, null, false, "incomplete");
			expect(incomplete.primaryAction).toBe("setup");
			expect(incomplete.headline).toBe("⚙ finish setup");
			expect(incomplete.setupButtonText).toBe("Continue setup");
		}
	});

	it("orders recent history most-recent-first, capped at 5, and flags overflow", () => {
		const history: SyncHistoryEntry[] = Array.from({ length: 7 }, (_, i) => ({
			at: i * 1000,
			outcome: "synced",
			message: null,
		}));
		const model = buildSyncPanelViewModel(event({}), history, 10_000, null, false, "ready");
		// The newest entry is the header's last round, not a list row: the list
		// starts at the one before it.
		expect(model.recentHistory).toHaveLength(5);
		expect(model.recentHistory[0].exact).toBe(new Date(5000).toLocaleString());
		expect(model.hasMoreHistory).toBe(true);
	});

	it("does not flag overflow when history fits within the cap", () => {
		const history: SyncHistoryEntry[] = [
			{ at: 0, outcome: "synced", message: null },
			{ at: 1000, outcome: "error", message: "oops" },
		];
		const model = buildSyncPanelViewModel(event({}), history, 10_000, null, false, "ready");
		expect(model.recentHistory).toHaveLength(1);
		expect(model.hasMoreHistory).toBe(false);
		// Newest entry is the header; the list holds the one before it.
		expect(model.lastRound?.label).toBe("✗ Error");
		expect(model.lastRound?.message).toBe("oops");
		expect(model.recentHistory[0].label).toBe("✓ Synced");
	});

	it("threads nextFireAt/isPaused through to nextSyncText", () => {
		const model = buildSyncPanelViewModel(event({}), [], 0, 60_000, false, "ready");
		expect(model.nextSyncText).toBe("Next automatic sync: in 1 minute.");

		const paused = buildSyncPanelViewModel(event({}), [], 0, 60_000, true, "ready");
		expect(paused.nextSyncText).toBe("Auto-sync is paused.");
	});

	it("has no last round before the first sync lands", () => {
		const model = buildSyncPanelViewModel(event({}), [], 0, null, false, "ready");
		expect(model.lastRound).toBeNull();
	});

	it("reports the last round with its duration and phase breakdown", () => {
		const history: SyncHistoryEntry[] = [
			{
				at: 1_000,
				outcome: "synced",
				message: null,
				durationMs: 16_000,
				phases: [
					{ state: "fetching", ms: 2_200 },
					{ state: "staging", ms: 9_000 },
					{ state: "pushing", ms: 4_800 },
				],
				bytesRead: 962_560,
				filesRead: 12,
				filesKept: 3_534,
			},
		];
		const model = buildSyncPanelViewModel(event({}), history, 2_000, null, false, "ready");
		expect(model.lastRound?.label).toBe("✓ Synced");
		expect(model.lastRound?.duration).toBe("16s");
		expect(model.lastRound?.phases).toBe("fetch 2.2s · staging 9.0s · push 4.8s");
		expect(model.lastRound?.bytes).toBe("940 KB");
		expect(model.lastRound?.readFiles).toBe(12);
		expect(model.lastRound?.keptFiles).toBe(3_534);
		expect(model.lastRound?.relative).not.toBe("");
		// The same round is not repeated as the first list row.
		expect(model.recentHistory).toHaveLength(0);
	});

	it("shows no duration for an entry recorded outside a sync round", () => {
		const model = buildSyncPanelViewModel(
			event({}),
			[{ at: 5, outcome: "conflict-resolved", message: "discarded" }],
			10,
			null,
			false,
			"ready"
		);
		expect(model.lastRound?.duration).toBeNull();
		expect(model.lastRound?.phases).toBeNull();
	});
});

describe("formatDuration", () => {
	it("keeps sub-second spans in milliseconds", () => {
		expect(formatDuration(0)).toBe("0ms");
		expect(formatDuration(449)).toBe("449ms");
		expect(formatDuration(999)).toBe("999ms");
	});

	it("uses one decimal below ten seconds and whole seconds above", () => {
		expect(formatDuration(1_000)).toBe("1.0s");
		expect(formatDuration(4_230)).toBe("4.2s");
		expect(formatDuration(12_400)).toBe("12s");
		expect(formatDuration(38_600)).toBe("39s");
	});

	it("switches to minutes past a minute", () => {
		expect(formatDuration(60_000)).toBe("1m");
		expect(formatDuration(80_000)).toBe("1m 20s");
		expect(formatDuration(125_000)).toBe("2m 5s");
	});

	it("refuses nonsense instead of printing NaN", () => {
		expect(formatDuration(Number.NaN)).toBe("—");
		expect(formatDuration(-1)).toBe("—");
	});
});

describe("formatPhaseTimings", () => {
	it("labels phases in user terms and drops noise under 100ms", () => {
		expect(
			formatPhaseTimings([
				{ state: "fetching", ms: 2_100 },
				{ state: "staging", ms: 8_000 },
				{ state: "integrating", ms: 0.4 },
				{ state: "pushing", ms: 4_900 },
			])
		).toBe("fetch 2.1s · staging 8.0s · push 4.9s");
	});

	it("returns null when there is nothing worth a line", () => {
		expect(formatPhaseTimings(undefined)).toBeNull();
		expect(formatPhaseTimings([])).toBeNull();
		expect(formatPhaseTimings([{ state: "idle", ms: 5 }])).toBeNull();
	});
});

describe("formatBytes", () => {
	it("keeps bytes under a kilobyte", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(512)).toBe("512 B");
	});

	it("uses one decimal only for single-digit kilobytes and megabytes", () => {
		expect(formatBytes(1024)).toBe("1.0 KB");
		expect(formatBytes(48128)).toBe("47 KB");
		expect(formatBytes(1468006)).toBe("1.4 MB");
		expect(formatBytes(120 * 1024 * 1024)).toBe("120 MB");
	});

	it("refuses nonsense instead of printing NaN", () => {
		expect(formatBytes(Number.NaN)).toBe("—");
		expect(formatBytes(-1)).toBe("—");
	});
});

describe("buildSyncPanelViewModel with sync off on this device", () => {
	it("offers only the switch that turns it back on", () => {
		const model = buildSyncPanelViewModel(
			event({ state: "conflict", message: "2 conflicting files" }),
			[],
			0,
			60_000,
			false,
			"ready",
			false,
			false
		);
		expect(model.headline).toBe("⏸ sync off");
		expect(model.primaryAction).toBe("enableOnDevice");
		expect(model.nextSyncText).toContain("off on this device");
	});

	it("still reports the last round, so the panel isn't blank", () => {
		const model = buildSyncPanelViewModel(
			event({ state: "idle", lastSyncAt: 0 }),
			[{ at: 0, outcome: "synced" as const, message: null }],
			0,
			null,
			false,
			"ready",
			false,
			false
		);
		expect(model.lastRound?.label).toBe("✓ Synced");
		expect(model.primaryAction).toBe("enableOnDevice");
	});
});
