export type ScheduleKind = "once" | "cron";

export type ScheduleAction = "notify";

export type ScheduleState = "active" | "paused" | "completed" | "cancelled";

export type ScheduleRunStatus =
	| "pending"
	| "delivered"
	| "uncertain"
	| "skipped_missed"
	| "skipped_paused"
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
	/** Once target: ISO-8601 string, local wall-clock "YYYY-MM-DD HH:mm(:ss)?", or UTC epoch ms. */
	at?: string | number;
	/** Once relative delay in milliseconds (mutually exclusive with `at`). */
	afterMs?: number;
	/** 5-field Vixie cron expression (`min hour dom month dow`). */
	cron?: string;
	/** IANA timezone (defaults to system local IANA timezone). */
	timezone?: string;
	/** Untrusted display text emitted when the reminder fires. */
	message: string;
	/** Defaults to true. */
	enabled?: boolean;
}

export interface ScheduleUpdateInput {
	id: string;
	name?: string;
	at?: string | number;
	afterMs?: number;
	cron?: string;
	timezone?: string;
	message?: string;
	enabled?: boolean;
	expectedRevision?: number;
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
}

export interface SchedulerTickSummary {
	delivered: string[];
	uncertain: string[];
	skippedMissed: Array<{ scheduleId: string; count: number; fromMs: number; toMs: number }>;
	skippedStale: string[];
}

export interface SchedulerOptions {
	now?: () => number;
	lateGraceMs?: number;
	defaultTimezone?: string;
	onNotify?: (event: ScheduleNotificationEvent) => boolean | undefined;
	onTick?: (summary: SchedulerTickSummary) => void;
}
