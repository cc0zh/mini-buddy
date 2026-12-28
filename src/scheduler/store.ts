import type { DatabaseSync } from "node:sqlite";
import type { ScheduleAction, ScheduleKind, ScheduleRecord, ScheduleRunRecord, ScheduleRunStatus } from "./types.ts";

const SCHEDULER_SCHEMA_VERSION = 2;

const SCHEDULER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduler_schema_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedules (
	id TEXT PRIMARY KEY,
	owner_session_id TEXT NOT NULL,
	name TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('once', 'cron')),
	action TEXT NOT NULL CHECK (action IN ('notify', 'run')),
	at_ms INTEGER,
	cron_expr TEXT,
	timezone TEXT NOT NULL,
	message TEXT NOT NULL,
	enabled INTEGER NOT NULL DEFAULT 1,
	revision INTEGER NOT NULL DEFAULT 1,
	state_epoch INTEGER NOT NULL DEFAULT 1,
	last_state_json TEXT,
	next_run_at_ms INTEGER,
	last_scheduled_for_ms INTEGER,
	last_wall_clock_key TEXT,
	last_delivered_at_ms INTEGER,
	missed_count INTEGER NOT NULL DEFAULT 0,
	last_missed_at_ms INTEGER,
	create_mutation_id TEXT UNIQUE,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	completed_at INTEGER,
	cancelled_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_schedules_owner ON schedules(owner_session_id, cancelled_at, next_run_at_ms);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, cancelled_at, completed_at, next_run_at_ms);

CREATE TABLE IF NOT EXISTS schedule_runs (
	id TEXT PRIMARY KEY,
	schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
	owner_session_id TEXT NOT NULL,
	revision INTEGER NOT NULL,
	state_epoch INTEGER NOT NULL DEFAULT 1,
	action TEXT NOT NULL DEFAULT 'notify' CHECK (action IN ('notify', 'run')),
	runtime_run_id TEXT,
	scheduled_for_ms INTEGER NOT NULL,
	wall_clock_key TEXT,
	status TEXT NOT NULL CHECK (status IN ('pending', 'dispatched', 'delivered', 'quiet', 'uncertain', 'failed', 'skipped_missed', 'skipped_paused', 'skipped_busy', 'cancelled')),
	delayed INTEGER NOT NULL DEFAULT 0,
	missed_count INTEGER,
	missed_from_ms INTEGER,
	missed_to_ms INTEGER,
	attempt_at_ms INTEGER NOT NULL,
	delivered_at_ms INTEGER,
	detail TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	UNIQUE(schedule_id, scheduled_for_ms)
);
CREATE INDEX IF NOT EXISTS idx_schedule_runs_sched ON schedule_runs(schedule_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_schedule_runs_wall ON schedule_runs(schedule_id, revision, wall_clock_key)
	WHERE wall_clock_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_schedule_runs_status ON schedule_runs(action, status);

CREATE TABLE IF NOT EXISTS schedule_mutations (
	mutation_id TEXT PRIMARY KEY,
	owner_session_id TEXT NOT NULL,
	op TEXT NOT NULL,
	schedule_id TEXT,
	result_json TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
`;

interface RawScheduleRow {
	id: string;
	owner_session_id: string;
	name: string;
	kind: ScheduleKind;
	action: ScheduleAction;
	at_ms: number | null;
	cron_expr: string | null;
	timezone: string;
	message: string;
	enabled: number;
	revision: number;
	state_epoch?: number;
	last_state_json?: string | null;
	next_run_at_ms: number | null;
	last_scheduled_for_ms: number | null;
	last_wall_clock_key: string | null;
	last_delivered_at_ms: number | null;
	missed_count: number;
	last_missed_at_ms: number | null;
	created_at: number;
	updated_at: number;
	completed_at: number | null;
	cancelled_at: number | null;
}

interface RawScheduleRunRow {
	id: string;
	schedule_id: string;
	owner_session_id: string;
	revision: number;
	state_epoch?: number;
	action?: ScheduleAction;
	runtime_run_id?: string | null;
	scheduled_for_ms: number;
	wall_clock_key: string | null;
	status: ScheduleRunStatus;
	delayed: number;
	missed_count: number | null;
	missed_from_ms: number | null;
	missed_to_ms: number | null;
	attempt_at_ms: number;
	delivered_at_ms: number | null;
	detail: string | null;
	created_at: number;
	updated_at: number;
}

function mapSchedule(row: RawScheduleRow): ScheduleRecord {
	return {
		id: row.id,
		ownerSessionId: row.owner_session_id,
		name: row.name,
		kind: row.kind,
		action: row.action,
		...(row.at_ms !== null ? { atMs: row.at_ms } : {}),
		...(row.cron_expr !== null ? { cronExpr: row.cron_expr } : {}),
		timezone: row.timezone,
		message: row.message,
		enabled: row.enabled === 1,
		revision: row.revision,
		stateEpoch: row.state_epoch ?? 1,
		...(row.last_state_json !== null && row.last_state_json !== undefined ? { lastState: row.last_state_json } : {}),
		...(row.next_run_at_ms !== null ? { nextRunAtMs: row.next_run_at_ms } : {}),
		...(row.last_scheduled_for_ms !== null ? { lastScheduledForMs: row.last_scheduled_for_ms } : {}),
		...(row.last_wall_clock_key !== null ? { lastWallClockKey: row.last_wall_clock_key } : {}),
		...(row.last_delivered_at_ms !== null ? { lastDeliveredAtMs: row.last_delivered_at_ms } : {}),
		missedCount: row.missed_count,
		...(row.last_missed_at_ms !== null ? { lastMissedAtMs: row.last_missed_at_ms } : {}),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
		...(row.cancelled_at !== null ? { cancelledAt: row.cancelled_at } : {}),
	};
}

function mapScheduleRun(row: RawScheduleRunRow): ScheduleRunRecord {
	return {
		id: row.id,
		scheduleId: row.schedule_id,
		ownerSessionId: row.owner_session_id,
		revision: row.revision,
		stateEpoch: row.state_epoch ?? 1,
		action: row.action ?? "notify",
		...(row.runtime_run_id !== null && row.runtime_run_id !== undefined ? { runtimeRunId: row.runtime_run_id } : {}),
		scheduledForMs: row.scheduled_for_ms,
		...(row.wall_clock_key !== null ? { wallClockKey: row.wall_clock_key } : {}),
		status: row.status,
		delayed: row.delayed === 1,
		...(row.missed_count !== null ? { missedCount: row.missed_count } : {}),
		...(row.missed_from_ms !== null ? { missedFromMs: row.missed_from_ms } : {}),
		...(row.missed_to_ms !== null ? { missedToMs: row.missed_to_ms } : {}),
		attemptAtMs: row.attempt_at_ms,
		...(row.delivered_at_ms !== null ? { deliveredAtMs: row.delivered_at_ms } : {}),
		...(row.detail !== null ? { detail: row.detail } : {}),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export interface SchedulerStoreOptions {
	readOnly?: boolean;
	now?: () => number;
}

export class SchedulerStore {
	private readonly db: DatabaseSync;
	private readonly readOnly: boolean;
	private readonly now: () => number;
	private txDepth = 0;
	private hasTablesCache?: boolean;

	constructor(db: DatabaseSync, options: SchedulerStoreOptions = {}) {
		this.db = db;
		this.readOnly = options.readOnly === true;
		this.now = options.now ?? Date.now;
		if (!this.readOnly) {
			this.migrate();
		}
	}

	isReadOnly(): boolean {
		return this.readOnly;
	}

	private assertWritable(): void {
		if (this.readOnly) {
			throw new Error("SchedulerStore is opened in readOnly mode and cannot mutate state.");
		}
	}

	private hasTables(): boolean {
		if (!this.readOnly) return true;
		if (this.hasTablesCache !== undefined) return this.hasTablesCache;
		const row = this.db
			.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'schedules' LIMIT 1")
			.get() as { ok: number } | undefined;
		this.hasTablesCache = row !== undefined;
		return this.hasTablesCache;
	}

	private getTableSql(table: string): string | undefined {
		const row = this.db
			.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
			.get(table) as { sql: string } | undefined;
		return row?.sql;
	}

	private migrate(): void {
		const schedSql = this.getTableSql("schedules");
		const runsSql = this.getTableSql("schedule_runs");
		const needsV2Rebuild =
			(schedSql !== undefined && !schedSql.includes("'run'")) ||
			(runsSql !== undefined && !runsSql.includes("'dispatched'"));

		if (needsV2Rebuild) {
			// PRAGMA foreign_keys cannot change inside a transaction; disable temporarily to rebuild CHECK constraints.
			this.db.exec("PRAGMA foreign_keys = OFF;");
			try {
				this.transaction(() => {
					if (schedSql !== undefined && !schedSql.includes("'run'")) {
						this.db.exec(`
							ALTER TABLE schedules RENAME TO schedules_v1_bak;
							CREATE TABLE schedules (
								id TEXT PRIMARY KEY,
								owner_session_id TEXT NOT NULL,
								name TEXT NOT NULL,
								kind TEXT NOT NULL CHECK (kind IN ('once', 'cron')),
								action TEXT NOT NULL CHECK (action IN ('notify', 'run')),
								at_ms INTEGER,
								cron_expr TEXT,
								timezone TEXT NOT NULL,
								message TEXT NOT NULL,
								enabled INTEGER NOT NULL DEFAULT 1,
								revision INTEGER NOT NULL DEFAULT 1,
								state_epoch INTEGER NOT NULL DEFAULT 1,
								last_state_json TEXT,
								next_run_at_ms INTEGER,
								last_scheduled_for_ms INTEGER,
								last_wall_clock_key TEXT,
								last_delivered_at_ms INTEGER,
								missed_count INTEGER NOT NULL DEFAULT 0,
								last_missed_at_ms INTEGER,
								create_mutation_id TEXT UNIQUE,
								created_at INTEGER NOT NULL,
								updated_at INTEGER NOT NULL,
								completed_at INTEGER,
								cancelled_at INTEGER
							);
							INSERT INTO schedules (
								id, owner_session_id, name, kind, action, at_ms, cron_expr, timezone, message,
								enabled, revision, state_epoch, last_state_json, next_run_at_ms, last_scheduled_for_ms,
								last_wall_clock_key, last_delivered_at_ms, missed_count, last_missed_at_ms,
								create_mutation_id, created_at, updated_at, completed_at, cancelled_at
							)
							SELECT
								id, owner_session_id, name, kind, action, at_ms, cron_expr, timezone, message,
								enabled, revision, 1, NULL, next_run_at_ms, last_scheduled_for_ms,
								last_wall_clock_key, last_delivered_at_ms, missed_count, last_missed_at_ms,
								create_mutation_id, created_at, updated_at, completed_at, cancelled_at
							FROM schedules_v1_bak;
							DROP TABLE schedules_v1_bak;
						`);
					}
					if (runsSql !== undefined && !runsSql.includes("'dispatched'")) {
						this.db.exec(`
							ALTER TABLE schedule_runs RENAME TO schedule_runs_v1_bak;
							CREATE TABLE schedule_runs (
								id TEXT PRIMARY KEY,
								schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
								owner_session_id TEXT NOT NULL,
								revision INTEGER NOT NULL,
								state_epoch INTEGER NOT NULL DEFAULT 1,
								action TEXT NOT NULL DEFAULT 'notify' CHECK (action IN ('notify', 'run')),
								runtime_run_id TEXT,
								scheduled_for_ms INTEGER NOT NULL,
								wall_clock_key TEXT,
								status TEXT NOT NULL CHECK (status IN ('pending', 'dispatched', 'delivered', 'quiet', 'uncertain', 'failed', 'skipped_missed', 'skipped_paused', 'skipped_busy', 'cancelled')),
								delayed INTEGER NOT NULL DEFAULT 0,
								missed_count INTEGER,
								missed_from_ms INTEGER,
								missed_to_ms INTEGER,
								attempt_at_ms INTEGER NOT NULL,
								delivered_at_ms INTEGER,
								detail TEXT,
								created_at INTEGER NOT NULL,
								updated_at INTEGER NOT NULL,
								UNIQUE(schedule_id, scheduled_for_ms)
							);
							INSERT INTO schedule_runs (
								id, schedule_id, owner_session_id, revision, state_epoch, action, runtime_run_id,
								scheduled_for_ms, wall_clock_key, status, delayed, missed_count, missed_from_ms,
								missed_to_ms, attempt_at_ms, delivered_at_ms, detail, created_at, updated_at
							)
							SELECT
								id, schedule_id, owner_session_id, revision, 1, 'notify', NULL,
								scheduled_for_ms, wall_clock_key, status, delayed, missed_count, missed_from_ms,
								missed_to_ms, attempt_at_ms, delivered_at_ms, detail, created_at, updated_at
							FROM schedule_runs_v1_bak;
							DROP TABLE schedule_runs_v1_bak;
						`);
					}
					this.db.exec(SCHEDULER_SCHEMA_SQL);
					this.db
						.prepare("INSERT OR REPLACE INTO scheduler_schema_meta (key, value) VALUES ('schema_version', ?)")
						.run(String(SCHEDULER_SCHEMA_VERSION));
					this.hasTablesCache = true;
				});
			} finally {
				this.db.exec("PRAGMA foreign_keys = ON;");
			}
			return;
		}

		this.transaction(() => {
			this.db.exec(SCHEDULER_SCHEMA_SQL);
			this.db
				.prepare("INSERT OR REPLACE INTO scheduler_schema_meta (key, value) VALUES ('schema_version', ?)")
				.run(String(SCHEDULER_SCHEMA_VERSION));
			this.hasTablesCache = true;
		});
	}

	transaction<T>(fn: () => T): T {
		this.assertWritable();
		if (this.txDepth > 0) {
			const sp = `sched_sp_${this.txDepth}`;
			this.txDepth++;
			this.db.exec(`SAVEPOINT ${sp};`);
			try {
				const res = fn();
				this.db.exec(`RELEASE SAVEPOINT ${sp};`);
				return res;
			} catch (err) {
				this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
				this.db.exec(`RELEASE SAVEPOINT ${sp};`);
				throw err;
			} finally {
				this.txDepth--;
			}
		}
		this.txDepth++;
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			const res = fn();
			this.db.exec("COMMIT;");
			return res;
		} catch (err) {
			try {
				this.db.exec("ROLLBACK;");
			} catch {
				// Ignore rollback failure on closed connection.
			}
			throw err;
		} finally {
			this.txDepth--;
		}
	}

	getMutation<T>(
		mutationId: string,
		ownerSessionId: string,
	): { op: string; scheduleId?: string; result: T } | undefined {
		if (!this.hasTables()) return undefined;
		const hasMut = this.readOnly
			? this.db
					.prepare(
						"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'schedule_mutations' LIMIT 1",
					)
					.get()
			: { ok: 1 };
		if (!hasMut) return undefined;
		const row = this.db
			.prepare(
				"SELECT op, schedule_id, result_json FROM schedule_mutations WHERE mutation_id = ? AND owner_session_id = ?",
			)
			.get(mutationId, ownerSessionId) as
			| { op: string; schedule_id: string | null; result_json: string }
			| undefined;
		if (!row) return undefined;
		return {
			op: row.op,
			...(row.schedule_id !== null ? { scheduleId: row.schedule_id } : {}),
			result: JSON.parse(row.result_json) as T,
		};
	}

	saveMutation(
		mutationId: string,
		ownerSessionId: string,
		op: string,
		scheduleId: string | undefined,
		result: unknown,
	): void {
		this.assertWritable();
		this.db
			.prepare(
				`INSERT INTO schedule_mutations (mutation_id, owner_session_id, op, schedule_id, result_json, created_at)
				 VALUES (?, ?, ?, ?, ?, ?)`,
			)
			.run(mutationId, ownerSessionId, op, scheduleId ?? null, JSON.stringify(result), this.now());
	}

	insertSchedule(input: {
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
		nextRunAtMs?: number;
		createMutationId?: string;
	}): ScheduleRecord {
		this.assertWritable();
		const now = this.now();
		this.db
			.prepare(
				`INSERT INTO schedules (
					id, owner_session_id, name, kind, action, at_ms, cron_expr, timezone, message,
					enabled, revision, state_epoch, last_state_json, next_run_at_ms, missed_count, create_mutation_id, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, NULL, ?, 0, ?, ?, ?)`,
			)
			.run(
				input.id,
				input.ownerSessionId,
				input.name,
				input.kind,
				input.action,
				input.atMs ?? null,
				input.cronExpr ?? null,
				input.timezone,
				input.message,
				input.enabled ? 1 : 0,
				input.nextRunAtMs ?? null,
				input.createMutationId ?? null,
				now,
				now,
			);
		return this.getSchedule(input.id, input.ownerSessionId)!;
	}

	getSchedule(id: string, ownerSessionId: string): ScheduleRecord | undefined {
		if (!this.hasTables()) return undefined;
		const row = this.db
			.prepare("SELECT * FROM schedules WHERE id = ? AND owner_session_id = ? LIMIT 1")
			.get(id, ownerSessionId) as RawScheduleRow | undefined;
		return row ? mapSchedule(row) : undefined;
	}

	listSchedules(
		ownerSessionId: string,
		options: { includeCancelled?: boolean; includeCompleted?: boolean } = {},
	): ScheduleRecord[] {
		if (!this.hasTables()) return [];
		const clauses = ["owner_session_id = ?"];
		if (!options.includeCancelled) clauses.push("cancelled_at IS NULL");
		if (!options.includeCompleted) clauses.push("completed_at IS NULL");
		const rows = this.db
			.prepare(`SELECT * FROM schedules WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC`)
			.all(ownerSessionId) as unknown as RawScheduleRow[];
		return rows.map(mapSchedule);
	}

	listActiveRunnable(): ScheduleRecord[] {
		if (!this.hasTables()) return [];
		const rows = this.db
			.prepare(
				`SELECT * FROM schedules
				 WHERE enabled = 1 AND cancelled_at IS NULL AND completed_at IS NULL AND next_run_at_ms IS NOT NULL
				 ORDER BY next_run_at_ms ASC, id ASC`,
			)
			.all() as unknown as RawScheduleRow[];
		return rows.map(mapSchedule);
	}

	getEarliestNextRunAt(): number | undefined {
		if (!this.hasTables()) return undefined;
		const row = this.db
			.prepare(
				`SELECT MIN(next_run_at_ms) AS min_next FROM schedules
				 WHERE enabled = 1 AND cancelled_at IS NULL AND completed_at IS NULL AND next_run_at_ms IS NOT NULL`,
			)
			.get() as { min_next: number | null } | undefined;
		return row?.min_next ?? undefined;
	}

	updateScheduleCas(
		id: string,
		ownerSessionId: string,
		expectedRevision: number,
		patch: {
			name?: string;
			kind?: ScheduleKind;
			action?: ScheduleAction;
			atMs?: number | null;
			cronExpr?: string | null;
			timezone?: string;
			message?: string;
			enabled?: boolean;
			nextRunAtMs?: number | null;
			completedAt?: number | null;
			resetObservationState?: boolean;
		},
	): ScheduleRecord | undefined {
		this.assertWritable();
		const sets = ["revision = revision + 1", "updated_at = ?"];
		const params: Array<string | number | null> = [this.now()];
		if (patch.name !== undefined) {
			sets.push("name = ?");
			params.push(patch.name);
		}
		if (patch.kind !== undefined) {
			sets.push("kind = ?");
			params.push(patch.kind);
		}
		if (patch.action !== undefined) {
			sets.push("action = ?");
			params.push(patch.action);
		}
		if (patch.atMs !== undefined) {
			sets.push("at_ms = ?");
			params.push(patch.atMs);
		}
		if (patch.cronExpr !== undefined) {
			sets.push("cron_expr = ?");
			params.push(patch.cronExpr);
		}
		if (patch.timezone !== undefined) {
			sets.push("timezone = ?");
			params.push(patch.timezone);
		}
		if (patch.message !== undefined) {
			sets.push("message = ?");
			params.push(patch.message);
		}
		if (patch.enabled !== undefined) {
			sets.push("enabled = ?");
			params.push(patch.enabled ? 1 : 0);
		}
		if (patch.nextRunAtMs !== undefined) {
			sets.push("next_run_at_ms = ?");
			params.push(patch.nextRunAtMs);
		}
		if (patch.completedAt !== undefined) {
			sets.push("completed_at = ?");
			params.push(patch.completedAt);
		}
		if (patch.resetObservationState) {
			sets.push("state_epoch = state_epoch + 1");
			sets.push("last_state_json = NULL");
		}
		params.push(id, ownerSessionId, expectedRevision);
		const info = this.db
			.prepare(
				`UPDATE schedules SET ${sets.join(", ")}
				 WHERE id = ? AND owner_session_id = ? AND revision = ? AND cancelled_at IS NULL`,
			)
			.run(...params);
		if (Number(info.changes) !== 1) return undefined;
		return this.getSchedule(id, ownerSessionId);
	}

	saveObservationState(
		scheduleId: string,
		ownerSessionId: string,
		expectedStateEpoch: number,
		stateText: string,
	): boolean {
		this.assertWritable();
		const info = this.db
			.prepare(
				`UPDATE schedules SET last_state_json = ?, updated_at = ?
				 WHERE id = ? AND owner_session_id = ? AND state_epoch = ? AND cancelled_at IS NULL`,
			)
			.run(stateText, this.now(), scheduleId, ownerSessionId, expectedStateEpoch);
		return Number(info.changes) === 1;
	}

	cancelScheduleCas(id: string, ownerSessionId: string, expectedRevision: number): ScheduleRecord | undefined {
		this.assertWritable();
		const now = this.now();
		const info = this.db
			.prepare(
				`UPDATE schedules
				 SET enabled = 0, next_run_at_ms = NULL, cancelled_at = ?, revision = revision + 1, updated_at = ?
				 WHERE id = ? AND owner_session_id = ? AND revision = ? AND cancelled_at IS NULL`,
			)
			.run(now, now, id, ownerSessionId, expectedRevision);
		if (Number(info.changes) !== 1) return undefined;
		return this.getSchedule(id, ownerSessionId);
	}

	getRunById(runRecordId: string, ownerSessionId: string): ScheduleRunRecord | undefined {
		if (!this.hasTables()) return undefined;
		const row = this.db
			.prepare("SELECT * FROM schedule_runs WHERE id = ? AND owner_session_id = ? LIMIT 1")
			.get(runRecordId, ownerSessionId) as RawScheduleRunRow | undefined;
		return row ? mapScheduleRun(row) : undefined;
	}

	hasRunForSlot(scheduleId: string, scheduledForMs: number): boolean {
		if (!this.hasTables()) return false;
		const row = this.db
			.prepare("SELECT 1 AS ok FROM schedule_runs WHERE schedule_id = ? AND scheduled_for_ms = ? LIMIT 1")
			.get(scheduleId, scheduledForMs);
		return row !== undefined;
	}

	hasRunForWallClock(scheduleId: string, revision: number, wallClockKey: string): boolean {
		if (!this.hasTables()) return false;
		const row = this.db
			.prepare(
				`SELECT 1 AS ok FROM schedule_runs
				 WHERE schedule_id = ? AND revision = ? AND wall_clock_key = ?
				   AND status IN ('pending', 'dispatched', 'delivered', 'quiet', 'uncertain')
				 LIMIT 1`,
			)
			.get(scheduleId, revision, wallClockKey);
		return row !== undefined;
	}

	hasActiveRunForSchedule(scheduleId: string): boolean {
		if (!this.hasTables()) return false;
		const row = this.db
			.prepare(
				`SELECT 1 AS ok FROM schedule_runs
				 WHERE schedule_id = ? AND action = 'run' AND status IN ('pending', 'dispatched')
				 LIMIT 1`,
			)
			.get(scheduleId);
		return row !== undefined;
	}

	listActiveRunOccurrences(): ScheduleRunRecord[] {
		if (!this.hasTables()) return [];
		const rows = this.db
			.prepare(
				`SELECT * FROM schedule_runs
				 WHERE action = 'run' AND status IN ('pending', 'dispatched')
				 ORDER BY created_at ASC, id ASC`,
			)
			.all() as unknown as RawScheduleRunRow[];
		return rows.map(mapScheduleRun);
	}

	listDispatchedRuntimeRunIds(scheduleId: string, ownerSessionId: string): string[] {
		if (!this.hasTables()) return [];
		const rows = this.db
			.prepare(
				`SELECT runtime_run_id FROM schedule_runs
				 WHERE schedule_id = ? AND owner_session_id = ? AND action = 'run'
				   AND status = 'dispatched' AND runtime_run_id IS NOT NULL`,
			)
			.all(scheduleId, ownerSessionId) as Array<{ runtime_run_id: string }>;
		return rows.map((r) => r.runtime_run_id);
	}

	claimOccurrence(input: {
		runRecordId: string;
		scheduleId: string;
		ownerSessionId: string;
		revision: number;
		stateEpoch: number;
		action: ScheduleAction;
		runtimeRunId?: string;
		scheduledForMs: number;
		wallClockKey?: string;
		delayed: boolean;
		nextRunAtMs: number | null;
		markCompleted: boolean;
	}): { claimed: boolean; reason?: string } {
		this.assertWritable();
		return this.transaction(() => {
			const current = this.db
				.prepare(
					`SELECT enabled, revision, cancelled_at, completed_at
					 FROM schedules WHERE id = ? AND owner_session_id = ?`,
				)
				.get(input.scheduleId, input.ownerSessionId) as
				| {
						enabled: number;
						revision: number;
						cancelled_at: number | null;
						completed_at: number | null;
				  }
				| undefined;
			if (!current) return { claimed: false, reason: "missing" };
			if (current.cancelled_at !== null) return { claimed: false, reason: "cancelled" };
			if (current.completed_at !== null) return { claimed: false, reason: "completed" };
			if (current.enabled !== 1) return { claimed: false, reason: "paused" };
			if (current.revision !== input.revision) return { claimed: false, reason: "stale_revision" };

			if (this.hasRunForSlot(input.scheduleId, input.scheduledForMs)) {
				return { claimed: false, reason: "duplicate_slot" };
			}
			if (input.wallClockKey && this.hasRunForWallClock(input.scheduleId, input.revision, input.wallClockKey)) {
				this.db
					.prepare(
						"UPDATE schedules SET next_run_at_ms = ?, updated_at = ? WHERE id = ? AND owner_session_id = ? AND revision = ?",
					)
					.run(input.nextRunAtMs, this.now(), input.scheduleId, input.ownerSessionId, input.revision);
				return { claimed: false, reason: "duplicate_wall_clock" };
			}

			const now = this.now();
			this.db
				.prepare(
					`INSERT INTO schedule_runs (
						id, schedule_id, owner_session_id, revision, state_epoch, action, runtime_run_id,
						scheduled_for_ms, wall_clock_key, status, delayed, attempt_at_ms, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
				)
				.run(
					input.runRecordId,
					input.scheduleId,
					input.ownerSessionId,
					input.revision,
					input.stateEpoch,
					input.action,
					input.runtimeRunId ?? null,
					input.scheduledForMs,
					input.wallClockKey ?? null,
					input.delayed ? 1 : 0,
					now,
					now,
					now,
				);

			this.db
				.prepare(
					`UPDATE schedules
					 SET last_scheduled_for_ms = ?,
					     last_wall_clock_key = COALESCE(?, last_wall_clock_key),
					     next_run_at_ms = ?,
					     enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END,
					     completed_at = CASE WHEN ? = 1 THEN ? ELSE completed_at END,
					     updated_at = ?
					 WHERE id = ? AND owner_session_id = ? AND revision = ?`,
				)
				.run(
					input.scheduledForMs,
					input.wallClockKey ?? null,
					input.nextRunAtMs,
					input.markCompleted ? 1 : 0,
					input.markCompleted ? 1 : 0,
					now,
					now,
					input.scheduleId,
					input.ownerSessionId,
					input.revision,
				);

			return { claimed: true };
		});
	}

	markRunDispatched(runRecordId: string, detail?: string): boolean {
		this.assertWritable();
		const info = this.db
			.prepare(
				`UPDATE schedule_runs SET status = 'dispatched', detail = COALESCE(?, detail), updated_at = ?
				 WHERE id = ? AND status = 'pending'`,
			)
			.run(detail ?? null, this.now(), runRecordId);
		return Number(info.changes) === 1;
	}

	settleOccurrence(
		runRecordId: string,
		status: "delivered" | "quiet" | "uncertain" | "failed" | "skipped_missed",
		detail?: string,
		allowedFrom: readonly ScheduleRunStatus[] = ["pending", "dispatched"],
	): boolean {
		this.assertWritable();
		return this.transaction(() => {
			const now = this.now();
			const ph = allowedFrom.map(() => "?").join(", ");
			const info = this.db
				.prepare(
					`UPDATE schedule_runs
					 SET status = ?, delivered_at_ms = CASE WHEN ? = 'delivered' THEN ? ELSE delivered_at_ms END,
					     detail = ?, updated_at = ?
					 WHERE id = ? AND status IN (${ph})`,
				)
				.run(status, status, now, detail ?? null, now, runRecordId, ...allowedFrom);
			if (Number(info.changes) === 1 && status === "delivered") {
				const row = this.db.prepare("SELECT schedule_id FROM schedule_runs WHERE id = ?").get(runRecordId) as
					| { schedule_id: string }
					| undefined;
				if (row) {
					this.db
						.prepare("UPDATE schedules SET last_delivered_at_ms = ?, updated_at = ? WHERE id = ?")
						.run(now, now, row.schedule_id);
				}
			}
			return Number(info.changes) === 1;
		});
	}

	recordBusySkip(input: {
		runRecordId: string;
		scheduleId: string;
		ownerSessionId: string;
		revision: number;
		stateEpoch: number;
		scheduledForMs: number;
		nextRunAtMs: number | null;
		detail: string;
	}): boolean {
		this.assertWritable();
		return this.transaction(() => {
			const current = this.db
				.prepare(
					"SELECT enabled, revision, cancelled_at, completed_at FROM schedules WHERE id = ? AND owner_session_id = ?",
				)
				.get(input.scheduleId, input.ownerSessionId) as
				| { enabled: number; revision: number; cancelled_at: number | null; completed_at: number | null }
				| undefined;
			if (!current || current.enabled !== 1 || current.cancelled_at !== null || current.completed_at !== null) {
				return false;
			}
			if (current.revision !== input.revision) return false;
			const now = this.now();
			if (!this.hasRunForSlot(input.scheduleId, input.scheduledForMs)) {
				this.db
					.prepare(
						`INSERT INTO schedule_runs (
							id, schedule_id, owner_session_id, revision, state_epoch, action,
							scheduled_for_ms, status, delayed, attempt_at_ms, detail, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, 'run', ?, 'skipped_busy', 0, ?, ?, ?, ?)`,
					)
					.run(
						input.runRecordId,
						input.scheduleId,
						input.ownerSessionId,
						input.revision,
						input.stateEpoch,
						input.scheduledForMs,
						now,
						input.detail,
						now,
						now,
					);
			}
			this.db
				.prepare(
					"UPDATE schedules SET next_run_at_ms = ?, updated_at = ? WHERE id = ? AND owner_session_id = ? AND revision = ?",
				)
				.run(input.nextRunAtMs, now, input.scheduleId, input.ownerSessionId, input.revision);
			return true;
		});
	}

	recordMissedAndAdvance(input: {
		runRecordId: string;
		scheduleId: string;
		ownerSessionId: string;
		revision: number;
		stateEpoch: number;
		action: ScheduleAction;
		firstMissedMs: number;
		lastMissedMs: number;
		missedCount: number;
		nextRunAtMs: number | null;
		markCompleted?: boolean;
		detail: string;
	}): boolean {
		this.assertWritable();
		return this.transaction(() => {
			const current = this.db
				.prepare(
					"SELECT enabled, revision, cancelled_at, completed_at FROM schedules WHERE id = ? AND owner_session_id = ?",
				)
				.get(input.scheduleId, input.ownerSessionId) as
				| { enabled: number; revision: number; cancelled_at: number | null; completed_at: number | null }
				| undefined;
			if (!current || current.enabled !== 1 || current.cancelled_at !== null || current.completed_at !== null) {
				return false;
			}
			if (current.revision !== input.revision) return false;
			const now = this.now();
			if (!this.hasRunForSlot(input.scheduleId, input.firstMissedMs)) {
				this.db
					.prepare(
						`INSERT INTO schedule_runs (
							id, schedule_id, owner_session_id, revision, state_epoch, action, scheduled_for_ms,
							status, delayed, missed_count, missed_from_ms, missed_to_ms,
							attempt_at_ms, detail, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, 'skipped_missed', 0, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						input.runRecordId,
						input.scheduleId,
						input.ownerSessionId,
						input.revision,
						input.stateEpoch,
						input.action,
						input.firstMissedMs,
						input.missedCount,
						input.firstMissedMs,
						input.lastMissedMs,
						now,
						input.detail,
						now,
						now,
					);
			}
			this.db
				.prepare(
					`UPDATE schedules
					 SET next_run_at_ms = ?,
					     missed_count = missed_count + ?,
					     last_missed_at_ms = ?,
					     enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END,
					     completed_at = CASE WHEN ? = 1 THEN ? ELSE completed_at END,
					     updated_at = ?
					 WHERE id = ? AND owner_session_id = ? AND revision = ?`,
				)
				.run(
					input.nextRunAtMs,
					input.missedCount,
					input.lastMissedMs,
					input.markCompleted ? 1 : 0,
					input.markCompleted ? 1 : 0,
					now,
					now,
					input.scheduleId,
					input.ownerSessionId,
					input.revision,
				);
			return true;
		});
	}

	markOrphanedNotifyPendingUncertain(): number {
		this.assertWritable();
		const now = this.now();
		const info = this.db
			.prepare(
				`UPDATE schedule_runs
				 SET status = 'uncertain',
				     detail = 'Process exited before notification delivery was confirmed.',
				     updated_at = ?
				 WHERE action = 'notify' AND status = 'pending'`,
			)
			.run(now);
		return Number(info.changes);
	}

	listRunsForSchedule(scheduleId: string, ownerSessionId: string, limit = 10): ScheduleRunRecord[] {
		if (!this.hasTables()) return [];
		const clamped = Math.max(1, Math.min(100, Math.floor(limit)));
		const rows = this.db
			.prepare(
				`SELECT * FROM schedule_runs
				 WHERE schedule_id = ? AND owner_session_id = ?
				 ORDER BY created_at DESC, id DESC
				 LIMIT ?`,
			)
			.all(scheduleId, ownerSessionId, clamped) as unknown as RawScheduleRunRow[];
		return rows.map(mapScheduleRun);
	}
}
