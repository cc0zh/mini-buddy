export type ScheduleKind = "once" | "cron";

export type ScheduleAction = "notify" | "run";

export type ScheduleState = "active" | "paused" | "completed" | "cancelled";

export type ScheduleRunStatus =
	| "pending"
	| "dispatched"
	| "delivered"
	| "quiet"
	| "uncertain"
	| "failed"
	| "skipped_missed"
	| "skipped_paused"
	| "skipped_busy"
	| "cancelled";

export type ScheduleMutationAuthority =
	| { allowed: true; source: "host" | "user_run"; sourceRunId?: string }
	| { allowed: false; code: string; reason: string };

export interface ScheduleRecord {
	id: string;
	ownerSessionId: string;
	name: string;
	kind: ScheduleKind;
	action: ScheduleAction;
	atMs?: number;
	cronExpr?: string;
	timezone: string;
	message: string;
	enabled: boolean;
	revision: number;
	stateEpoch: number;
	lastState?: string;
	nextRunAtMs?: number;
	lastScheduledForMs?: number;
	lastWallClockKey?: string;
	lastDeliveredAtMs?: number;
	missedCount: number;
	lastMissedAtMs?: number;
	createdAt: number;
	updatedAt: number;
	completedAt?: number;
	cancelledAt?: number;
}

export interface ScheduleRunRecord {
	id: string;
	scheduleId: string;
	ownerSessionId: string;
	revision: number;
	stateEpoch: number;
	action: ScheduleAction;
	runtimeRunId?: string;
	scheduledForMs: number;
	wallClockKey?: string;
	status: ScheduleRunStatus;
	delayed: boolean;
	missedCount?: number;
	missedFromMs?: number;
	missedToMs?: number;
	attemptAtMs: number;
	deliveredAtMs?: number;
	detail?: string;
	createdAt: number;
	updatedAt: number;
}

export interface ScheduleView {
	id: string;
	ownerSessionId: string;
	name: string;
	kind: ScheduleKind;
	action: ScheduleAction;
	state: ScheduleState;
	enabled: boolean;
	revision: number;
	stateEpoch: number;
	lastState?: string;
	timezone: string;
	atMs?: number;
	atLocal?: string;
	cronExpr?: string;
	message: string;
	nextRunAtMs?: number;
	nextRunAtLocal?: string;
	nextRunAtIso?: string;
	lastScheduledForMs?: number;
	lastDeliveredAtMs?: number;
	missedCount: number;
	lastMissedAtMs?: number;
	createdAt: number;
	updatedAt: number;
	completedAt?: number;
	cancelledAt?: number;
	recentRuns?: ScheduleRunRecord[];
}

export interface ScheduleCreateInput {
	name: string;
	kind: ScheduleKind;
	/** `notify` (default, direct zero-model reminder) or `run` (scheduled Secretary execution). */
	action?: ScheduleAction;
	/** Once target: ISO-8601 string, local wall-clock "YYYY-MM-DD HH:mm(:ss)?", or UTC epoch ms. */
	at?: string | number;
	/** Once relative delay in milliseconds (mutually exclusive with `at`). */
	afterMs?: number;
	/** 5-field Vixie cron expression (`min hour dom month dow`). */
	cron?: string;
	/** IANA timezone (defaults to system local IANA timezone). */
	timezone?: string;
	/** For `notify`: display text. For `run`: task instruction & optional notification condition. */
	message: string;
	/** Defaults to true. */
	enabled?: boolean;
}

export interface ScheduleUpdateInput {
	id: string;
	name?: string;
	action?: ScheduleAction;
	at?: string | number;
	afterMs?: number;
	cron?: string;
	timezone?: string;
	message?: string;
	enabled?: boolean;
	expectedRevision?: number;
}

export interface ScheduleReportInput {
	scheduleRunId?: string;
	outcome: "notify" | "quiet";
	summary: string;
	observationState?: string;
}

export interface ScheduleListOptions {
	includeCancelled?: boolean;
	includeCompleted?: boolean;
	includeRuns?: boolean;
	runsLimit?: number;
}

export type ScheduleMutationResult<T> =
	| { ok: true; value: T; replayed?: boolean }
	| { ok: false; code: string; error: string };

export interface ScheduleNotificationEvent {
	runRecordId: string;
	scheduleId: string;
	ownerSessionId: string;
	revision: number;
	action: ScheduleAction;
	name: string;
	/** Sanitized untrusted display message (control sequences stripped). */
	message: string;
	/** Raw planned UTC timestamp in milliseconds. */
	scheduledForMs: number;
	scheduledForLocal: string;
	timezone: string;
	emittedAtMs: number;
	delayed: boolean;
	kind: ScheduleKind;
	severity?: "reminder" | "report" | "error";
}

export interface ScheduleDispatchContext {
	runRecordId: string;
	runtimeRunId: string;
	scheduleId: string;
	ownerSessionId: string;
	revision: number;
	stateEpoch: number;
	name: string;
	task: string;
	lastState?: string;
	scheduledForMs: number;
	scheduledForLocal: string;
	timezone: string;
	prompt: string;
}

export interface ChainRunInfo {
	sessionId: string;
	runId: string;
	status: string;
	isChild: boolean;
	errorSummary?: string;
}

export interface SchedulerTickSummary {
	delivered: string[];
	dispatched: string[];
	uncertain: string[];
	failed: string[];
	skippedMissed: Array<{ scheduleId: string; count: number; fromMs: number; toMs: number }>;
	skippedBusy: Array<{ scheduleId: string; scheduledForMs: number }>;
	skippedStale: string[];
}

export interface SchedulerOptions {
	now?: () => number;
	lateGraceMs?: number;
	defaultTimezone?: string;
	onNotify?: (event: ScheduleNotificationEvent) => boolean | undefined;
	/** Dispatch callback for `action: "run"`. MUST run outside any SQLite transaction. */
	onDispatchRun?: (ctx: ScheduleDispatchContext) => { ok: boolean; status?: string; error?: string };
	/** Inspect all Runtime runs belonging to one structured `triggerChainId`. */
	inspectChainRuns?: (triggerChainId: string) => ReadonlyArray<ChainRunInfo>;
	/** Best-effort cancel of an unstarted `queued` Runtime run when its schedule is paused/cancelled/replaced. Returns true when a queued run was actually stopped. */
	stopQueuedRun?: (ownerSessionId: string, runtimeRunId: string) => boolean | undefined;
	onTick?: (summary: SchedulerTickSummary) => void;
}
