import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
	computeNextCronRun,
	countMissedCronSlots,
	formatZonedDateTime,
	parseOnceTargetMs,
	resolveLocalTimeZone,
	validateCronExpression,
	validateTimeZone,
	wallClockKey,
} from "./cron.ts";
import { SchedulerStore } from "./store.ts";
import type {
	ScheduleCreateInput,
	ScheduleListOptions,
	ScheduleMutationAuthority,
	ScheduleMutationResult,
	ScheduleNotificationEvent,
	ScheduleRecord,
	SchedulerOptions,
	SchedulerTickSummary,
	ScheduleState,
	ScheduleUpdateInput,
	ScheduleView,
} from "./types.ts";

export const DEFAULT_LATE_GRACE_MS = 60_000;
export const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_NAME_CHARS = 120;
const MAX_MESSAGE_CHARS = 2_000;

// Strip ANSI/VT escape sequences (CSI/OSC/single-char ESC) and C0/C1 control chars except \n and \t.
const ANSI_ESC_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const CTRL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

export function sanitizeNotificationText(raw: string, maxChars = MAX_MESSAGE_CHARS): string {
	const cleaned = raw.replace(ANSI_ESC_RE, "").replace(CTRL_CHAR_RE, "").trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function formatNotificationLine(event: ScheduleNotificationEvent): string {
	const tag = event.delayed
		? `[REMINDER · 延迟补发 · 原定 ${event.scheduledForLocal} ${event.timezone} · NOT_USER_INSTRUCTION]`
		: `[REMINDER · ${event.scheduledForLocal} ${event.timezone} · NOT_USER_INSTRUCTION]`;
	return `${tag} (${event.scheduleId}) ${event.name}：${event.message}`;
}

export function buildTimeContextViewText(nowMs: number, timezone: string): string {
	const local = formatZonedDateTime(nowMs, timezone);
	return `[CURRENT_TIME_VIEW · 非用户消息]\n当前本地时间：${local}（时区：${timezone}，UTC：${new Date(nowMs).toISOString()}）。创建一次性或周期提醒时请据此换算，并向用户明确展示下一次触发时间与时区。`;
}

function deriveState(rec: ScheduleRecord): ScheduleState {
	if (rec.cancelledAt !== undefined) return "cancelled";
	if (rec.completedAt !== undefined) return "completed";
	return rec.enabled ? "active" : "paused";
}

function toView(rec: ScheduleRecord, store: SchedulerStore, includeRuns: boolean, runsLimit: number): ScheduleView {
	return {
		id: rec.id,
		ownerSessionId: rec.ownerSessionId,
		name: rec.name,
		kind: rec.kind,
		action: rec.action,
		state: deriveState(rec),
		enabled: rec.enabled,
		revision: rec.revision,
		timezone: rec.timezone,
		...(rec.atMs !== undefined ? { atMs: rec.atMs, atLocal: formatZonedDateTime(rec.atMs, rec.timezone) } : {}),
		...(rec.cronExpr !== undefined ? { cronExpr: rec.cronExpr } : {}),
		message: rec.message,
		...(rec.nextRunAtMs !== undefined
			? {
					nextRunAtMs: rec.nextRunAtMs,
					nextRunAtLocal: formatZonedDateTime(rec.nextRunAtMs, rec.timezone),
					nextRunAtIso: new Date(rec.nextRunAtMs).toISOString(),
				}
			: {}),
		...(rec.lastScheduledForMs !== undefined ? { lastScheduledForMs: rec.lastScheduledForMs } : {}),
		...(rec.lastDeliveredAtMs !== undefined ? { lastDeliveredAtMs: rec.lastDeliveredAtMs } : {}),
		missedCount: rec.missedCount,
		...(rec.lastMissedAtMs !== undefined ? { lastMissedAtMs: rec.lastMissedAtMs } : {}),
		createdAt: rec.createdAt,
		updatedAt: rec.updatedAt,
		...(rec.completedAt !== undefined ? { completedAt: rec.completedAt } : {}),
		...(rec.cancelledAt !== undefined ? { cancelledAt: rec.cancelledAt } : {}),
		...(includeRuns ? { recentRuns: store.listRunsForSchedule(rec.id, rec.ownerSessionId, runsLimit) } : {}),
	};
}

function normalizeName(raw: string): string {
	const cleaned = sanitizeNotificationText(raw, MAX_NAME_CHARS);
	if (!cleaned) throw new Error("Schedule name must not be empty.");
	return cleaned;
}

function normalizeMessage(raw: string): string {
	const cleaned = sanitizeNotificationText(raw, MAX_MESSAGE_CHARS);
	if (!cleaned) throw new Error("Reminder message must not be empty.");
	return cleaned;
}

export class Scheduler {
	public readonly store: SchedulerStore;
	private readonly now: () => number;
	private readonly lateGraceMs: number;
	private readonly defaultTimezone: string;
	private readonly onNotify?: (event: ScheduleNotificationEvent) => boolean | undefined;
	private readonly onTick?: (summary: SchedulerTickSummary) => void;
	private readonly readOnly: boolean;
	private timer?: ReturnType<typeof setTimeout>;
	private started = false;
	private ticking = false;

	constructor(db: DatabaseSync, options: SchedulerOptions & { readOnly?: boolean } = {}) {
		this.now = options.now ?? Date.now;
		this.readOnly = options.readOnly === true;
		this.lateGraceMs = Math.max(0, Math.floor(options.lateGraceMs ?? DEFAULT_LATE_GRACE_MS));
		this.defaultTimezone = options.defaultTimezone
			? validateTimeZone(options.defaultTimezone)
			: resolveLocalTimeZone();
		this.onNotify = options.onNotify;
		this.onTick = options.onTick;
		this.store = new SchedulerStore(db, { readOnly: this.readOnly, now: this.now });
	}

	getDefaultTimezone(): string {
		return this.defaultTimezone;
	}

	getNow(): number {
		return this.now();
	}

	isRunning(): boolean {
		return this.started;
	}

	start(): SchedulerTickSummary {
		if (this.readOnly) {
			throw new Error("Scheduler cannot start in readOnly mode.");
		}
		if (this.started) {
			return { delivered: [], uncertain: [], skippedMissed: [], skippedStale: [] };
		}
		this.started = true;
		// Never falsely report crashed pending notifications as delivered or blindly re-send them.
		this.store.markOrphanedPendingUncertain();
		const summary = this.tick();
		this.arm();
		return summary;
	}

	stop(): void {
		this.started = false;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
	}

	/** Public entry point for deterministic clock-driven testing and timer wakeups. */
	tick(): SchedulerTickSummary {
		const summary: SchedulerTickSummary = {
			delivered: [],
			uncertain: [],
			skippedMissed: [],
			skippedStale: [],
		};
		if (this.readOnly || this.ticking) return summary;
		this.ticking = true;
		try {
			const nowMs = this.now();
			const runnable = this.store.listActiveRunnable();
			for (const rec of runnable) {
				const dueMs = rec.nextRunAtMs;
				if (dueMs === undefined || dueMs > nowMs) continue;
				if (rec.kind === "once") {
					this.fireOnce(rec, dueMs, nowMs, summary);
				} else {
					this.fireCron(rec, dueMs, nowMs, summary);
				}
			}
		} finally {
			this.ticking = false;
			if (this.started) {
				this.arm();
			}
		}
		if (
			summary.delivered.length > 0 ||
			summary.uncertain.length > 0 ||
			summary.skippedMissed.length > 0 ||
			summary.skippedStale.length > 0
		) {
			this.onTick?.(summary);
		}
		return summary;
	}

	/** Trigger a single pre-captured snapshot (exposed for race tests: stale revision after update/pause/cancel). */
	fireSnapshotForTest(snapshot: ScheduleRecord): SchedulerTickSummary {
		const summary: SchedulerTickSummary = {
			delivered: [],
			uncertain: [],
			skippedMissed: [],
			skippedStale: [],
		};
		const dueMs = snapshot.nextRunAtMs;
		if (this.readOnly || dueMs === undefined) return summary;
		if (snapshot.kind === "once") {
			this.fireOnce(snapshot, dueMs, this.now(), summary);
		} else {
			this.fireCron(snapshot, dueMs, this.now(), summary);
		}
		return summary;
	}

	private fireOnce(rec: ScheduleRecord, dueMs: number, nowMs: number, summary: SchedulerTickSummary): void {
		const delayed = nowMs - dueMs > this.lateGraceMs;
		const runRecordId = `srun_${randomUUID()}`;
		const wk = wallClockKey(dueMs, rec.timezone);
		const claimed = this.store.claimOccurrence({
			runRecordId,
			scheduleId: rec.id,
			ownerSessionId: rec.ownerSessionId,
			revision: rec.revision,
			scheduledForMs: dueMs,
			wallClockKey: wk,
			delayed,
			nextRunAtMs: null,
			markCompleted: true,
		});
		if (!claimed.claimed) {
			summary.skippedStale.push(`${rec.id}:${claimed.reason ?? "skipped"}`);
			return;
		}
		this.emitAndSettle(rec, runRecordId, dueMs, delayed, summary);
	}

	private fireCron(rec: ScheduleRecord, dueMs: number, nowMs: number, summary: SchedulerTickSummary): void {
		if (!rec.cronExpr) return;
		const lateness = nowMs - dueMs;
		if (lateness > this.lateGraceMs) {
			const missed = countMissedCronSlots(rec.cronExpr, rec.timezone, dueMs, nowMs);
			const nextRunAtMs = computeNextCronRun(rec.cronExpr, rec.timezone, nowMs);
			const detail = missed.truncated
				? `Skipped ${missed.count}+ missed cron slot(s) while offline/inactive.`
				: `Skipped ${missed.count} missed cron slot(s) while offline/inactive.`;
			const recorded = this.store.recordMissedAndAdvance({
				runRecordId: `smiss_${randomUUID()}`,
				scheduleId: rec.id,
				ownerSessionId: rec.ownerSessionId,
				revision: rec.revision,
				firstMissedMs: missed.firstMs,
				lastMissedMs: missed.lastMs,
				missedCount: missed.count,
				nextRunAtMs: nextRunAtMs ?? null,
				detail,
			});
			if (recorded) {
				summary.skippedMissed.push({
					scheduleId: rec.id,
					count: missed.count,
					fromMs: missed.firstMs,
					toMs: missed.lastMs,
				});
			} else {
				summary.skippedStale.push(`${rec.id}:stale_missed_advance`);
			}
			return;
		}

		const wk = wallClockKey(dueMs, rec.timezone);
		const nextRunAtMs = computeNextCronRun(rec.cronExpr, rec.timezone, dueMs, { skipWallClockKey: wk });
		const runRecordId = `srun_${randomUUID()}`;
		const claimed = this.store.claimOccurrence({
			runRecordId,
			scheduleId: rec.id,
			ownerSessionId: rec.ownerSessionId,
			revision: rec.revision,
			scheduledForMs: dueMs,
			wallClockKey: wk,
			delayed: false,
			nextRunAtMs: nextRunAtMs ?? null,
			markCompleted: false,
		});
		if (!claimed.claimed) {
			summary.skippedStale.push(`${rec.id}:${claimed.reason ?? "skipped"}`);
			return;
		}
		this.emitAndSettle(rec, runRecordId, dueMs, false, summary);
	}

	private emitAndSettle(
		rec: ScheduleRecord,
		runRecordId: string,
		scheduledForMs: number,
		delayed: boolean,
		summary: SchedulerTickSummary,
	): void {
		const emittedAtMs = this.now();
		const event: ScheduleNotificationEvent = {
			runRecordId,
			scheduleId: rec.id,
			ownerSessionId: rec.ownerSessionId,
			revision: rec.revision,
			name: sanitizeNotificationText(rec.name, MAX_NAME_CHARS),
			message: sanitizeNotificationText(rec.message, MAX_MESSAGE_CHARS),
			scheduledForMs,
			scheduledForLocal: formatZonedDateTime(scheduledForMs, rec.timezone),
			timezone: rec.timezone,
			emittedAtMs,
			delayed,
			kind: rec.kind,
		};
		if (!this.onNotify) {
			this.store.settleOccurrence(runRecordId, "uncertain", "No notification sink configured.");
			summary.uncertain.push(runRecordId);
			return;
		}
		try {
			const res = this.onNotify(event);
			if (res === false) {
				this.store.settleOccurrence(runRecordId, "uncertain", "Notification sink reported delivery failure.");
				summary.uncertain.push(runRecordId);
				return;
			}
			this.store.settleOccurrence(
				runRecordId,
				"delivered",
				delayed ? `Delayed delivery (planned ${event.scheduledForLocal} ${rec.timezone}).` : undefined,
			);
			summary.delivered.push(runRecordId);
		} catch (error) {
			const msg = sanitizeNotificationText(error instanceof Error ? error.message : String(error), 240);
			this.store.settleOccurrence(runRecordId, "uncertain", `Notification sink threw: ${msg}`);
			summary.uncertain.push(runRecordId);
		}
	}

	private arm(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		if (!this.started || this.readOnly) return;
		const earliest = this.store.getEarliestNextRunAt();
		if (earliest === undefined) return;
		const rawDelay = earliest - this.now();
		const delayMs = rawDelay <= 0 ? 0 : Math.min(rawDelay, MAX_TIMEOUT_MS);
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (!this.started) return;
			this.tick();
		}, delayMs);
		this.timer.unref?.();
	}

	// ──────────────────── Shared Business Operations ────────────────────

	list(ownerSessionId: string, options: ScheduleListOptions = {}): ScheduleView[] {
		const includeRuns = options.includeRuns !== false;
		const runsLimit = options.runsLimit ?? 5;
		return this.store
			.listSchedules(ownerSessionId, {
				includeCancelled: options.includeCancelled,
				includeCompleted: options.includeCompleted,
			})
			.map((rec) => toView(rec, this.store, includeRuns, runsLimit));
	}

	get(ownerSessionId: string, scheduleId: string, includeRuns = true): ScheduleView | undefined {
		const rec = this.store.getSchedule(scheduleId, ownerSessionId);
		return rec ? toView(rec, this.store, includeRuns, 10) : undefined;
	}

	create(
		ownerSessionId: string,
		input: ScheduleCreateInput,
		authority: ScheduleMutationAuthority,
		mutationId?: string,
	): ScheduleMutationResult<ScheduleView> {
		if (!authority.allowed) {
			return { ok: false, code: authority.code, error: authority.reason };
		}
		if (this.readOnly) {
			return { ok: false, code: "READ_ONLY", error: "Scheduler is opened in read-only mode." };
		}
		try {
			const res = this.store.transaction((): ScheduleMutationResult<ScheduleView> => {
				if (mutationId) {
					const prev = this.store.getMutation<ScheduleView>(mutationId, ownerSessionId);
					if (prev) {
						return { ok: true, value: prev.result, replayed: true };
					}
				}
				const name = normalizeName(input.name);
				const message = normalizeMessage(input.message);
				const timezone = input.timezone ? validateTimeZone(input.timezone) : this.defaultTimezone;
				const enabled = input.enabled !== false;
				const nowMs = this.now();
				const id = `sch_${randomUUID().slice(0, 12)}`;

				let atMs: number | undefined;
				let cronExpr: string | undefined;
				let nextRunAtMs: number | undefined;

				if (input.kind === "once") {
					if (input.cron !== undefined) {
						return { ok: false, code: "INVALID_SCHEDULE", error: "Once schedule must not include 'cron'." };
					}
					atMs = parseOnceTargetMs({ at: input.at, afterMs: input.afterMs, timezone }, nowMs);
					nextRunAtMs = enabled ? atMs : undefined;
				} else if (input.kind === "cron") {
					if (input.at !== undefined || input.afterMs !== undefined) {
						return {
							ok: false,
							code: "INVALID_SCHEDULE",
							error: "Cron schedule must not include 'at' or 'afterMs'.",
						};
					}
					if (!input.cron || !input.cron.trim()) {
						return { ok: false, code: "INVALID_SCHEDULE", error: "Cron schedule requires 'cron'." };
					}
					const checked = validateCronExpression(input.cron, timezone, nowMs);
					cronExpr = checked.normalized;
					nextRunAtMs = enabled ? checked.nextRunAtMs : undefined;
				} else {
					return {
						ok: false,
						code: "INVALID_SCHEDULE",
						error: `Unsupported schedule kind: ${String(input.kind)}.`,
					};
				}

				const created = this.store.insertSchedule({
					id,
					ownerSessionId,
					name,
					kind: input.kind,
					action: "notify",
					atMs,
					cronExpr,
					timezone,
					message,
					enabled,
					nextRunAtMs,
					createMutationId: mutationId,
				});
				const view = toView(created, this.store, false, 0);
				if (mutationId) {
					this.store.saveMutation(mutationId, ownerSessionId, "create", created.id, view);
				}
				return { ok: true, value: view };
			});
			if (res.ok && !res.replayed && this.started) {
				this.arm();
			}
			return res;
		} catch (error) {
			return { ok: false, code: "INVALID_SCHEDULE", error: error instanceof Error ? error.message : String(error) };
		}
	}

	update(
		ownerSessionId: string,
		input: ScheduleUpdateInput,
		authority: ScheduleMutationAuthority,
		mutationId?: string,
	): ScheduleMutationResult<ScheduleView> {
		if (!authority.allowed) {
			return { ok: false, code: authority.code, error: authority.reason };
		}
		if (this.readOnly) {
			return { ok: false, code: "READ_ONLY", error: "Scheduler is opened in read-only mode." };
		}
		try {
			const res = this.store.transaction((): ScheduleMutationResult<ScheduleView> => {
				if (mutationId) {
					const prev = this.store.getMutation<ScheduleView>(mutationId, ownerSessionId);
					if (prev) {
						return { ok: true, value: prev.result, replayed: true };
					}
				}
				const existing = this.store.getSchedule(input.id, ownerSessionId);
				if (!existing) {
					return { ok: false, code: "NOT_FOUND", error: `Schedule "${input.id}" not found for this session.` };
				}
				if (existing.cancelledAt !== undefined) {
					return { ok: false, code: "CANCELLED", error: `Schedule "${input.id}" is already cancelled.` };
				}
				if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
					return {
						ok: false,
						code: "REVISION_CONFLICT",
						error: `Schedule "${input.id}" revision mismatch: expected ${input.expectedRevision}, current ${existing.revision}.`,
					};
				}

				const nowMs = this.now();
				const nextName = input.name !== undefined ? normalizeName(input.name) : existing.name;
				const nextMessage = input.message !== undefined ? normalizeMessage(input.message) : existing.message;
				const nextTimezone = input.timezone !== undefined ? validateTimeZone(input.timezone) : existing.timezone;
				const nextEnabled = input.enabled !== undefined ? input.enabled : existing.enabled;

				const changingTime =
					input.at !== undefined ||
					input.afterMs !== undefined ||
					input.cron !== undefined ||
					input.timezone !== undefined;
				const resuming = !existing.enabled && nextEnabled;

				if (existing.completedAt !== undefined && !changingTime) {
					return {
						ok: false,
						code: "COMPLETED",
						error: `Once schedule "${input.id}" already completed; specify a new 'at' or 'afterMs' to reschedule.`,
					};
				}

				let nextAtMs: number | null = existing.atMs ?? null;
				let nextCron: string | null = existing.cronExpr ?? null;
				let nextRunAtMs: number | null = existing.nextRunAtMs ?? null;
				let nextCompletedAt: number | null | undefined;

				if (existing.kind === "once") {
					if (input.cron !== undefined) {
						return { ok: false, code: "INVALID_SCHEDULE", error: "Cannot set 'cron' on a once schedule." };
					}
					if (input.at !== undefined || input.afterMs !== undefined) {
						nextAtMs = parseOnceTargetMs({ at: input.at, afterMs: input.afterMs, timezone: nextTimezone }, nowMs);
						nextCompletedAt = null;
					} else if (resuming && (nextAtMs === null || nextAtMs <= nowMs)) {
						return {
							ok: false,
							code: "ONCE_TIME_PAST",
							error: "Cannot resume a once reminder whose target time is already in the past; provide a new 'at' or 'afterMs'.",
						};
					}
					nextRunAtMs = nextEnabled && nextAtMs !== null ? nextAtMs : null;
				} else {
					if (input.at !== undefined || input.afterMs !== undefined) {
						return {
							ok: false,
							code: "INVALID_SCHEDULE",
							error: "Cannot set 'at' or 'afterMs' on a cron schedule.",
						};
					}
					if (input.cron !== undefined || input.timezone !== undefined || resuming) {
						const expr = input.cron ?? existing.cronExpr;
						if (!expr) {
							return { ok: false, code: "INVALID_SCHEDULE", error: "Missing cron expression." };
						}
						const checked = validateCronExpression(expr, nextTimezone, nowMs);
						nextCron = checked.normalized;
						nextRunAtMs = nextEnabled ? checked.nextRunAtMs : null;
					} else if (!nextEnabled) {
						nextRunAtMs = null;
					}
				}

				const updated = this.store.updateScheduleCas(existing.id, ownerSessionId, existing.revision, {
					name: nextName,
					atMs: nextAtMs,
					cronExpr: nextCron,
					timezone: nextTimezone,
					message: nextMessage,
					enabled: nextEnabled,
					nextRunAtMs,
					...(nextCompletedAt !== undefined ? { completedAt: nextCompletedAt } : {}),
				});
				if (!updated) {
					return {
						ok: false,
						code: "REVISION_CONFLICT",
						error: `Schedule "${input.id}" was modified concurrently.`,
					};
				}
				const view = toView(updated, this.store, false, 0);
				if (mutationId) {
					this.store.saveMutation(mutationId, ownerSessionId, "update", updated.id, view);
				}
				return { ok: true, value: view };
			});
			if (res.ok && !res.replayed && this.started) {
				this.arm();
			}
			return res;
		} catch (error) {
			return { ok: false, code: "INVALID_SCHEDULE", error: error instanceof Error ? error.message : String(error) };
		}
	}

	cancel(
		ownerSessionId: string,
		scheduleId: string,
		authority: ScheduleMutationAuthority,
		mutationId?: string,
	): ScheduleMutationResult<ScheduleView> {
		if (!authority.allowed) {
			return { ok: false, code: authority.code, error: authority.reason };
		}
		if (this.readOnly) {
			return { ok: false, code: "READ_ONLY", error: "Scheduler is opened in read-only mode." };
		}
		const res = this.store.transaction((): ScheduleMutationResult<ScheduleView> => {
			if (mutationId) {
				const prev = this.store.getMutation<ScheduleView>(mutationId, ownerSessionId);
				if (prev) {
					return { ok: true, value: prev.result, replayed: true };
				}
			}
			const existing = this.store.getSchedule(scheduleId, ownerSessionId);
			if (!existing) {
				return { ok: false, code: "NOT_FOUND", error: `Schedule "${scheduleId}" not found for this session.` };
			}
			if (existing.cancelledAt !== undefined) {
				const view = toView(existing, this.store, false, 0);
				if (mutationId) {
					this.store.saveMutation(mutationId, ownerSessionId, "cancel", existing.id, view);
				}
				return { ok: true, value: view, replayed: true };
			}
			const cancelled = this.store.cancelScheduleCas(existing.id, ownerSessionId, existing.revision);
			if (!cancelled) {
				return {
					ok: false,
					code: "REVISION_CONFLICT",
					error: `Schedule "${scheduleId}" was modified concurrently.`,
				};
			}
			const view = toView(cancelled, this.store, false, 0);
			if (mutationId) {
				this.store.saveMutation(mutationId, ownerSessionId, "cancel", cancelled.id, view);
			}
			return { ok: true, value: view };
		});
		if (res.ok && !res.replayed && this.started) {
			this.arm();
		}
		return res;
	}
}
