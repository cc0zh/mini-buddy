import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentMessage } from "../engine/index.ts";
import type { Redactor } from "./redact.ts";
import type {
	RunInputRecord,
	RunInputStatus,
	RunRecord,
	RunStatus,
	RuntimeEvent,
	RuntimeEventType,
	SessionRecord,
	StoredMessageRecord,
} from "./types.ts";

const SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
	id TEXT PRIMARY KEY,
	title TEXT,
	system_prompt TEXT,
	model_provider TEXT NOT NULL,
	model_id TEXT NOT NULL,
	model_api TEXT NOT NULL,
	model_base_url TEXT,
	active_run_id TEXT,
	next_seq INTEGER NOT NULL DEFAULT 1,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
	id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	epoch INTEGER NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
	prompt_text TEXT NOT NULL,
	result_text TEXT,
	error_summary TEXT,
	limit_kind TEXT,
	limit_used INTEGER,
	limit_max INTEGER,
	cancel_requested INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	started_at INTEGER,
	updated_at INTEGER NOT NULL,
	finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_runs_session_epoch ON runs(session_id, epoch, id);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status, created_at);

CREATE TABLE IF NOT EXISTS messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
	seq INTEGER NOT NULL,
	role TEXT NOT NULL,
	tool_call_id TEXT,
	payload_json TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_run_tool_result
	ON messages(run_id, tool_call_id)
	WHERE role = 'toolResult' AND tool_call_id IS NOT NULL AND run_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS run_inputs (
	id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
	epoch INTEGER NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('steer')),
	status TEXT NOT NULL CHECK (status IN ('accepted', 'consumed', 'sent_to_model', 'discarded')),
	text TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	consumed_at INTEGER,
	sent_at INTEGER,
	discarded_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_run_inputs_run ON run_inputs(session_id, run_id, created_at, id);

CREATE TABLE IF NOT EXISTS events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	run_id TEXT,
	seq INTEGER NOT NULL,
	type TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq, id);
CREATE INDEX IF NOT EXISTS idx_events_run ON events(session_id, run_id, seq);
`;

function mapSession(row: Record<string, any>): SessionRecord {
	return {
		id: row.id as string,
		...(row.title !== null ? { title: row.title as string } : {}),
		...(row.system_prompt !== null ? { systemPrompt: row.system_prompt as string } : {}),
		modelProvider: row.model_provider as string,
		modelId: row.model_id as string,
		modelApi: row.model_api as string,
		...(row.model_base_url !== null ? { modelBaseUrl: row.model_base_url as string } : {}),
		...(row.active_run_id !== null ? { activeRunId: row.active_run_id as string } : {}),
		nextSeq: row.next_seq as number,
		createdAt: row.created_at as number,
		updatedAt: row.updated_at as number,
	};
}

function mapRun(row: Record<string, any>): RunRecord {
	return {
		id: row.id as string,
		sessionId: row.session_id as string,
		epoch: row.epoch as number,
		status: row.status as RunStatus,
		promptText: row.prompt_text as string,
		...(row.result_text !== null ? { resultText: row.result_text as string } : {}),
		...(row.error_summary !== null ? { errorSummary: row.error_summary as string } : {}),
		...(row.limit_kind !== null ? { limitKind: row.limit_kind as "max_turns" | "max_tool_calls" } : {}),
		...(row.limit_used !== null ? { limitUsed: row.limit_used as number } : {}),
		...(row.limit_max !== null ? { limitMax: row.limit_max as number } : {}),
		cancelRequested: Boolean(row.cancel_requested),
		createdAt: row.created_at as number,
		...(row.started_at !== null ? { startedAt: row.started_at as number } : {}),
		updatedAt: row.updated_at as number,
		...(row.finished_at !== null ? { finishedAt: row.finished_at as number } : {}),
	};
}

function mapInput(row: Record<string, any>): RunInputRecord {
	return {
		id: row.id as string,
		sessionId: row.session_id as string,
		runId: row.run_id as string,
		epoch: row.epoch as number,
		kind: row.kind as "steer",
		status: row.status as RunInputStatus,
		text: row.text as string,
		createdAt: row.created_at as number,
		...(row.consumed_at !== null ? { consumedAt: row.consumed_at as number } : {}),
		...(row.sent_at !== null ? { sentAt: row.sent_at as number } : {}),
		...(row.discarded_at !== null ? { discardedAt: row.discarded_at as number } : {}),
	};
}

function mapEvent(row: Record<string, any>): RuntimeEvent {
	return {
		id: row.id as number,
		sessionId: row.session_id as string,
		...(row.run_id !== null ? { runId: row.run_id as string } : {}),
		seq: row.seq as number,
		type: row.type as RuntimeEventType,
		payload: JSON.parse(row.payload_json as string) as Record<string, unknown>,
		createdAt: row.created_at as number,
	};
}

function mapMessage(row: Record<string, any>): StoredMessageRecord {
	return {
		id: row.id as number,
		sessionId: row.session_id as string,
		...(row.run_id !== null ? { runId: row.run_id as string } : {}),
		seq: row.seq as number,
		role: row.role as AgentMessage["role"],
		...(row.tool_call_id !== null ? { toolCallId: row.tool_call_id as string } : {}),
		message: JSON.parse(row.payload_json as string) as AgentMessage,
		createdAt: row.created_at as number,
	};
}

/**
 * Single SQLite persistence layer using Node's built-in `node:sqlite`.
 * WAL + `synchronous = FULL` ensures committed state and events survive process exits.
 */
export class RuntimeStore {
	private readonly db: DatabaseSync;
	private readonly redactor: Redactor;
	private readonly now: () => number;
	private closed = false;
	private txDepth = 0;

	constructor(dbPath: string, redactor: Redactor, now: () => number = Date.now) {
		this.redactor = redactor;
		this.now = now;
		if (dbPath !== ":memory:") {
			fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
		}
		this.db = new DatabaseSync(dbPath);
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA synchronous = FULL;");
		this.db.exec("PRAGMA foreign_keys = ON;");
		this.db.exec("PRAGMA busy_timeout = 5000;");
		this.migrate();
	}

	private migrate(): void {
		this.transaction(() => {
			this.db.exec(SCHEMA_SQL);
			const row = this.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as
				| { value: string }
				| undefined;
			if (!row) {
				this.db
					.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)")
					.run(String(SCHEMA_VERSION));
			} else if (Number(row.value) > SCHEMA_VERSION) {
				throw new Error(`Unsupported schema version ${row.value} (max supported: ${SCHEMA_VERSION}).`);
			}
		});
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}

	transaction<T>(fn: () => T): T {
		if (this.txDepth > 0) {
			const sp = `sp_${this.txDepth}`;
			this.txDepth++;
			this.db.exec(`SAVEPOINT ${sp};`);
			try {
				const result = fn();
				this.db.exec(`RELEASE SAVEPOINT ${sp};`);
				return result;
			} catch (error) {
				this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
				this.db.exec(`RELEASE SAVEPOINT ${sp};`);
				throw error;
			} finally {
				this.txDepth--;
			}
		}
		this.txDepth++;
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			const result = fn();
			this.db.exec("COMMIT;");
			return result;
		} catch (error) {
			try {
				this.db.exec("ROLLBACK;");
			} catch {
				// Ignore rollback failure on dead connection.
			}
			throw error;
		} finally {
			this.txDepth--;
		}
	}

	private allocateSeq(sessionId: string): number {
		const row = this.db
			.prepare(
				"UPDATE sessions SET next_seq = next_seq + 1, updated_at = ? WHERE id = ? RETURNING next_seq - 1 AS seq",
			)
			.get(this.now(), sessionId) as { seq: number } | undefined;
		if (!row) throw new Error(`Session "${sessionId}" not found.`);
		return row.seq;
	}

	appendEvent(
		sessionId: string,
		type: RuntimeEventType,
		payload: Record<string, unknown>,
		runId?: string,
	): RuntimeEvent {
		return this.transaction(() => {
			const seq = this.allocateSeq(sessionId);
			const createdAt = this.now();
			const safePayload = this.redactor.value(payload, 1_024, 5) as Record<string, unknown>;
			const info = this.db
				.prepare(
					"INSERT INTO events (session_id, run_id, seq, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
				)
				.run(sessionId, runId ?? null, seq, type, JSON.stringify(safePayload), createdAt);
			return {
				id: Number(info.lastInsertRowid),
				sessionId,
				...(runId !== undefined ? { runId } : {}),
				seq,
				type,
				payload: safePayload,
				createdAt,
			};
		});
	}

	createSession(input: {
		id: string;
		title?: string;
		systemPrompt?: string;
		modelProvider: string;
		modelId: string;
		modelApi: string;
		modelBaseUrl?: string;
	}): { session: SessionRecord; event: RuntimeEvent } {
		return this.transaction(() => {
			const now = this.now();
			this.db
				.prepare(
					`INSERT INTO sessions (id, title, system_prompt, model_provider, model_id, model_api, model_base_url, active_run_id, next_seq, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)`,
				)
				.run(
					input.id,
					input.title ? this.redactor.text(input.title, 200) : null,
					input.systemPrompt !== undefined ? this.redactor.text(input.systemPrompt, 64_000) : null,
					input.modelProvider,
					input.modelId,
					input.modelApi,
					input.modelBaseUrl ?? null,
					now,
					now,
				);
			const event = this.appendEvent(input.id, "session.created", {
				modelProvider: input.modelProvider,
				modelId: input.modelId,
				modelApi: input.modelApi,
			});
			return { session: this.getSession(input.id)!, event };
		});
	}

	getSession(sessionId: string): SessionRecord | undefined {
		const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as
			| Record<string, any>
			| undefined;
		return row ? mapSession(row) : undefined;
	}

	listSessions(): SessionRecord[] {
		const rows = this.db.prepare("SELECT * FROM sessions ORDER BY updated_at DESC, id ASC").all() as Record<
			string,
			any
		>[];
		return rows.map(mapSession);
	}

	createRun(input: { id: string; sessionId: string; status: "queued" | "running"; promptText: string }): RunRecord {
		return this.transaction(() => {
			const now = this.now();
			const epoch = this.allocateSeq(input.sessionId);
			const safePrompt = this.redactor.text(input.promptText, 64_000);
			this.db
				.prepare(
					`INSERT INTO runs (id, session_id, epoch, status, prompt_text, cancel_requested, created_at, started_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
				)
				.run(
					input.id,
					input.sessionId,
					epoch,
					input.status,
					safePrompt,
					now,
					input.status === "running" ? now : null,
					now,
				);
			if (input.status === "running") {
				this.db
					.prepare("UPDATE sessions SET active_run_id = ?, updated_at = ? WHERE id = ?")
					.run(input.id, now, input.sessionId);
			}
			return this.getRun(input.sessionId, input.id)!;
		});
	}

	getRun(sessionId: string, runId: string): RunRecord | undefined {
		const row = this.db.prepare("SELECT * FROM runs WHERE id = ? AND session_id = ?").get(runId, sessionId) as
			| Record<string, any>
			| undefined;
		return row ? mapRun(row) : undefined;
	}

	listRuns(sessionId: string): RunRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY epoch ASC, id ASC")
			.all(sessionId) as Record<string, any>[];
		return rows.map(mapRun);
	}

	listRunningRuns(): RunRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY epoch ASC, id ASC")
			.all() as Record<string, any>[];
		return rows.map(mapRun);
	}

	listQueuedSessions(): string[] {
		const rows = this.db
			.prepare(
				"SELECT DISTINCT session_id FROM runs WHERE status = 'queued' ORDER BY created_at ASC, session_id ASC",
			)
			.all() as Array<{ session_id: string }>;
		return rows.map((r) => r.session_id);
	}

	countQueuedRuns(): number {
		const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM runs WHERE status = 'queued'").get() as { cnt: number };
		return row.cnt;
	}

	getBlockingRun(sessionId: string): RunRecord | undefined {
		const row = this.db
			.prepare(
				"SELECT * FROM runs WHERE session_id = ? AND status IN ('running', 'interrupted') ORDER BY epoch ASC LIMIT 1",
			)
			.get(sessionId) as Record<string, any> | undefined;
		return row ? mapRun(row) : undefined;
	}

	getNextQueuedRun(sessionId: string): RunRecord | undefined {
		const row = this.db
			.prepare("SELECT * FROM runs WHERE session_id = ? AND status = 'queued' ORDER BY epoch ASC, id ASC LIMIT 1")
			.get(sessionId) as Record<string, any> | undefined;
		return row ? mapRun(row) : undefined;
	}

	transitionRunStatus(
		sessionId: string,
		runId: string,
		allowedFrom: readonly RunStatus[],
		to: RunStatus,
		patch?: {
			expectedEpoch?: number;
			resultText?: string;
			errorSummary?: string;
			limitKind?: "max_turns" | "max_tool_calls";
			limitUsed?: number;
			limitMax?: number;
			cancelRequested?: boolean;
			setStartedAt?: boolean;
			setFinishedAt?: boolean;
		},
	): RunRecord | undefined {
		return this.transaction(() => {
			const now = this.now();
			const sets = ["status = ?", "updated_at = ?"];
			const params: Array<string | number | null> = [to, now];

			if (patch?.resultText !== undefined) {
				sets.push("result_text = ?");
				params.push(this.redactor.text(patch.resultText, 64_000));
			}
			if (patch?.errorSummary !== undefined) {
				sets.push("error_summary = ?");
				params.push(this.redactor.text(patch.errorSummary, 1_024));
			}
			if (patch?.limitKind !== undefined) {
				sets.push("limit_kind = ?, limit_used = ?, limit_max = ?");
				params.push(patch.limitKind, patch.limitUsed ?? null, patch.limitMax ?? null);
			}
			if (patch?.cancelRequested !== undefined) {
				sets.push("cancel_requested = ?");
				params.push(patch.cancelRequested ? 1 : 0);
			}
			if (patch?.setStartedAt) {
				sets.push("started_at = COALESCE(started_at, ?)");
				params.push(now);
			}
			if (patch?.setFinishedAt) {
				sets.push("finished_at = ?");
				params.push(now);
			}

			const placeholders = allowedFrom.map(() => "?").join(", ");
			let sql = `UPDATE runs SET ${sets.join(", ")} WHERE id = ? AND session_id = ? AND status IN (${placeholders})`;
			params.push(runId, sessionId, ...allowedFrom);
			if (patch?.expectedEpoch !== undefined) {
				sql += " AND epoch = ?";
				params.push(patch.expectedEpoch);
			}

			const info = this.db.prepare(sql).run(...params);
			if (info.changes === 0) return undefined;

			if (to === "running") {
				this.db
					.prepare("UPDATE sessions SET active_run_id = ?, updated_at = ? WHERE id = ?")
					.run(runId, now, sessionId);
			} else {
				this.db
					.prepare("UPDATE sessions SET active_run_id = NULL, updated_at = ? WHERE id = ? AND active_run_id = ?")
					.run(now, sessionId, runId);
			}
			return this.getRun(sessionId, runId);
		});
	}

	markRunCancelRequested(sessionId: string, runId: string, expectedEpoch: number): boolean {
		const info = this.db
			.prepare(
				"UPDATE runs SET cancel_requested = 1, updated_at = ? WHERE id = ? AND session_id = ? AND epoch = ? AND status = 'running'",
			)
			.run(this.now(), runId, sessionId, expectedEpoch);
		return info.changes > 0;
	}

	appendMessage(sessionId: string, message: AgentMessage, runId: string, authSource?: string): StoredMessageRecord {
		return this.transaction(() => {
			const sanitized = this.redactor.sanitizeMessage(message, authSource);
			const toolCallId =
				sanitized.role === "toolResult" && typeof sanitized.toolCallId === "string" ? sanitized.toolCallId : null;
			if (sanitized.role === "toolResult" && toolCallId) {
				const existing = this.db
					.prepare("SELECT * FROM messages WHERE run_id = ? AND role = 'toolResult' AND tool_call_id = ? LIMIT 1")
					.get(runId, toolCallId) as Record<string, any> | undefined;
				if (existing) return mapMessage(existing);
			}
			const seq = this.allocateSeq(sessionId);
			const createdAt = this.now();
			const info = this.db
				.prepare(
					"INSERT INTO messages (session_id, run_id, seq, role, tool_call_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
				)
				.run(sessionId, runId, seq, sanitized.role, toolCallId, JSON.stringify(sanitized), createdAt);
			return {
				id: Number(info.lastInsertRowid),
				sessionId,
				runId,
				seq,
				role: sanitized.role,
				...(toolCallId !== null ? { toolCallId } : {}),
				message: sanitized,
				createdAt,
			};
		});
	}

	listMessages(sessionId: string): StoredMessageRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC, id ASC")
			.all(sessionId) as Record<string, any>[];
		return rows.map(mapMessage);
	}

	hasToolResultForRun(runId: string, toolCallId: string): boolean {
		const row = this.db
			.prepare("SELECT 1 AS ok FROM messages WHERE run_id = ? AND role = 'toolResult' AND tool_call_id = ?")
			.get(runId, toolCallId) as { ok: number } | undefined;
		return Boolean(row);
	}

	createSteerInput(input: {
		id: string;
		sessionId: string;
		runId: string;
		epoch: number;
		text: string;
	}): RunInputRecord {
		const now = this.now();
		const safeText = this.redactor.text(input.text, 16_384);
		this.db
			.prepare(
				`INSERT INTO run_inputs (id, session_id, run_id, epoch, kind, status, text, created_at)
				 VALUES (?, ?, ?, ?, 'steer', 'accepted', ?, ?)`,
			)
			.run(input.id, input.sessionId, input.runId, input.epoch, safeText, now);
		return mapInput(this.db.prepare("SELECT * FROM run_inputs WHERE id = ?").get(input.id) as Record<string, any>);
	}

	markInputConsumed(inputId: string, sessionId: string, runId: string, epoch: number): boolean {
		const info = this.db
			.prepare(
				`UPDATE run_inputs SET status = 'consumed', consumed_at = ?
				 WHERE id = ? AND session_id = ? AND run_id = ? AND epoch = ? AND status = 'accepted'`,
			)
			.run(this.now(), inputId, sessionId, runId, epoch);
		return info.changes > 0;
	}

	markInputSentToModel(inputId: string, sessionId: string, runId: string, epoch: number): boolean {
		const info = this.db
			.prepare(
				`UPDATE run_inputs SET status = 'sent_to_model', sent_at = ?
				 WHERE id = ? AND session_id = ? AND run_id = ? AND epoch = ? AND status = 'consumed'`,
			)
			.run(this.now(), inputId, sessionId, runId, epoch);
		return info.changes > 0;
	}

	discardUnconsumedInputs(sessionId: string, runId: string, epoch: number): string[] {
		return this.transaction(() => {
			const rows = this.db
				.prepare(
					"SELECT id FROM run_inputs WHERE session_id = ? AND run_id = ? AND epoch = ? AND status IN ('accepted', 'consumed')",
				)
				.all(sessionId, runId, epoch) as Array<{ id: string }>;
			if (rows.length === 0) return [];
			this.db
				.prepare(
					`UPDATE run_inputs SET status = 'discarded', discarded_at = ?
					 WHERE session_id = ? AND run_id = ? AND epoch = ? AND status IN ('accepted', 'consumed')`,
				)
				.run(this.now(), sessionId, runId, epoch);
			return rows.map((r) => r.id);
		});
	}

	listInputs(sessionId: string, runId?: string): RunInputRecord[] {
		const rows =
			runId !== undefined
				? (this.db
						.prepare(
							"SELECT * FROM run_inputs WHERE session_id = ? AND run_id = ? ORDER BY created_at ASC, id ASC",
						)
						.all(sessionId, runId) as Record<string, any>[])
				: (this.db
						.prepare("SELECT * FROM run_inputs WHERE session_id = ? ORDER BY created_at ASC, id ASC")
						.all(sessionId) as Record<string, any>[]);
		return rows.map(mapInput);
	}

	listEvents(sessionId: string, runId?: string): RuntimeEvent[] {
		const rows =
			runId !== undefined
				? (this.db
						.prepare("SELECT * FROM events WHERE session_id = ? AND run_id = ? ORDER BY seq ASC, id ASC")
						.all(sessionId, runId) as Record<string, any>[])
				: (this.db
						.prepare("SELECT * FROM events WHERE session_id = ? ORDER BY seq ASC, id ASC")
						.all(sessionId) as Record<string, any>[]);
		return rows.map(mapEvent);
	}
}
