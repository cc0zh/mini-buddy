import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
	EvidenceRefEntry,
	InputAnchorEntry,
	MessageSourceKind,
	SessionSummaryState,
	SummaryMeta,
} from "../context/index.ts";
import { MAX_EVIDENCE_REFS, MAX_USER_ANCHORS, resolveAuthoritativeSourceKind } from "../context/index.ts";
import type { AgentMessage } from "../engine/index.ts";
import { wouldCreateEdgeCycle } from "./lineage.ts";
import type { Redactor } from "./redact.ts";
import type {
	ExecutionPlan,
	ExecutionPlanStep,
	ListSessionsFilter,
	PendingRequestKind,
	PendingRequestRecord,
	PendingRequestStatus,
	ReplayPolicy,
	RunEdgeKind,
	RunEdgeRecord,
	RunExecutionFacts,
	RunInputKind,
	RunInputRecord,
	RunInputStatus,
	RunOutcome,
	RunRecord,
	RunStatus,
	RuntimeEvent,
	RuntimeEventType,
	SessionRecord,
	StoredMessageRecord,
	ToolExecutionRecord,
	ToolExecutionStatus,
	UndeliveredChildEventFilter,
} from "./types.ts";

const SCHEMA_VERSION = 7;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
	id TEXT PRIMARY KEY,
	title TEXT,
	system_prompt TEXT,
	role TEXT,
	parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
	origin_message_id INTEGER,
	origin_run_id TEXT,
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
	status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_input', 'waiting_approval', 'ready', 'completed', 'failed', 'cancelled', 'interrupted')),
	prompt_text TEXT NOT NULL,
	result_text TEXT,
	error_summary TEXT,
	outcome TEXT,
	facts_json TEXT,
	turns_used INTEGER NOT NULL DEFAULT 0,
	tool_calls_used INTEGER NOT NULL DEFAULT 0,
	provider_requests_used INTEGER NOT NULL DEFAULT 0,
	max_turns INTEGER NOT NULL,
	max_tool_calls INTEGER NOT NULL,
	max_nested_tool_calls INTEGER,
	limit_kind TEXT,
	limit_used INTEGER,
	limit_max INTEGER,
	cancel_requested INTEGER NOT NULL DEFAULT 0,
	source_event_id INTEGER,
	origin_message_id INTEGER,
	origin_run_id TEXT,
	trigger_chain_id TEXT,
	expected_output TEXT,
	sources_json TEXT,
	input_kind TEXT NOT NULL DEFAULT 'user' CHECK (input_kind IN ('user', 'notice')),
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
	source_kind TEXT,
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

CREATE TABLE IF NOT EXISTS pending_requests (
	id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
	epoch INTEGER NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('question', 'approval')),
	status TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'approved', 'denied', 'revoked', 'cancelled', 'expired')),
	prompt TEXT NOT NULL,
	options_json TEXT,
	tool_call_id TEXT NOT NULL,
	tool_name TEXT NOT NULL,
	args_hash TEXT,
	args_summary_json TEXT,
	resource_version TEXT,
	response_text TEXT,
	decision_note TEXT,
	result_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
	expires_at INTEGER,
	created_at INTEGER NOT NULL,
	resolved_at INTEGER,
	consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pending_session_status ON pending_requests(session_id, status);
CREATE INDEX IF NOT EXISTS idx_pending_run ON pending_requests(run_id, status);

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

CREATE TABLE IF NOT EXISTS tool_executions (
	id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
	tool_call_id TEXT NOT NULL,
	tool_name TEXT NOT NULL,
	args_hash TEXT NOT NULL,
	args_summary_json TEXT,
	replay_policy TEXT NOT NULL CHECK (replay_policy IN ('safe', 'query', 'never')),
	status TEXT NOT NULL CHECK (status IN ('intent', 'completed', 'error', 'denied', 'blocked', 'unknown')),
	attempt INTEGER NOT NULL DEFAULT 1,
	is_error INTEGER NOT NULL DEFAULT 0,
	duration_ms INTEGER,
	approval_id TEXT,
	result_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
	error_summary TEXT,
	recovery_note TEXT,
	retry_allowed INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	UNIQUE(run_id, tool_call_id)
);
CREATE INDEX IF NOT EXISTS idx_tool_exec_session ON tool_executions(session_id, run_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_exec_approval_unique
	ON tool_executions(approval_id)
	WHERE approval_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS session_summaries (
	session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
	summary_text TEXT NOT NULL,
	covered_up_to_message_id INTEGER NOT NULL,
	source_model TEXT NOT NULL,
	input_anchors_json TEXT NOT NULL DEFAULT '[]',
	evidence_refs_json TEXT NOT NULL DEFAULT '[]',
	summary_meta_json TEXT NOT NULL DEFAULT '{}',
	revision INTEGER NOT NULL DEFAULT 1,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS run_plans (
	run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	goal TEXT NOT NULL,
	facts_json TEXT NOT NULL DEFAULT '[]',
	steps_json TEXT NOT NULL DEFAULT '[]',
	open_gaps_json TEXT NOT NULL DEFAULT '[]',
	revision INTEGER NOT NULL DEFAULT 1,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_plans_session ON run_plans(session_id, updated_at);

CREATE TABLE IF NOT EXISTS run_edges (
	from_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
	from_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	to_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
	to_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	kind TEXT NOT NULL CHECK (kind IN ('depends_on', 'supersedes')),
	note TEXT,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (from_run_id, to_run_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_run_edges_to ON run_edges(to_run_id, kind);
CREATE INDEX IF NOT EXISTS idx_run_edges_from ON run_edges(from_run_id, kind);
`;

const POST_MIGRATE_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_session_source_event
	ON runs(session_id, source_event_id)
	WHERE source_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_runs_session_input_kind ON runs(session_id, input_kind, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_session_chain ON runs(session_id, trigger_chain_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_id_type ON events(id, type);
CREATE TABLE IF NOT EXISTS run_source_events (
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	event_id INTEGER NOT NULL,
	run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
	PRIMARY KEY (session_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_run_source_events_run ON run_source_events(run_id);
`;

function mapSession(row: Record<string, any>): SessionRecord {
	return {
		id: row.id as string,
		...(row.title !== null && row.title !== undefined ? { title: row.title as string } : {}),
		...(row.system_prompt !== null && row.system_prompt !== undefined
			? { systemPrompt: row.system_prompt as string }
			: {}),
		...(row.role !== null && row.role !== undefined ? { role: row.role as string } : {}),
		...(row.parent_session_id !== null && row.parent_session_id !== undefined
			? { parentSessionId: row.parent_session_id as string }
			: {}),
		...(row.origin_message_id !== null && row.origin_message_id !== undefined
			? { originMessageId: row.origin_message_id as number }
			: {}),
		...(row.origin_run_id !== null && row.origin_run_id !== undefined
			? { originRunId: row.origin_run_id as string }
			: {}),
		modelProvider: row.model_provider as string,
		modelId: row.model_id as string,
		modelApi: row.model_api as string,
		...(row.model_base_url !== null && row.model_base_url !== undefined
			? { modelBaseUrl: row.model_base_url as string }
			: {}),
		...(row.active_run_id !== null && row.active_run_id !== undefined
			? { activeRunId: row.active_run_id as string }
			: {}),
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
		...(row.result_text !== null && row.result_text !== undefined ? { resultText: row.result_text as string } : {}),
		...(row.error_summary !== null && row.error_summary !== undefined
			? { errorSummary: row.error_summary as string }
			: {}),
		...(row.outcome !== null && row.outcome !== undefined ? { outcome: row.outcome as RunOutcome } : {}),
		...(row.facts_json !== null && row.facts_json !== undefined
			? { executionFacts: JSON.parse(row.facts_json as string) as RunExecutionFacts }
			: {}),
		turnsUsed: row.turns_used as number,
		toolCallsUsed: row.tool_calls_used as number,
		providerRequestsUsed: (row.provider_requests_used as number | undefined) ?? 0,
		maxTurns: row.max_turns as number,
		maxToolCalls: row.max_tool_calls as number,
		...(row.max_nested_tool_calls !== null && row.max_nested_tool_calls !== undefined
			? { maxNestedToolCalls: row.max_nested_tool_calls as number }
			: {}),
		...(row.limit_kind !== null && row.limit_kind !== undefined
			? { limitKind: row.limit_kind as "max_turns" | "max_tool_calls" }
			: {}),
		...(row.limit_used !== null && row.limit_used !== undefined ? { limitUsed: row.limit_used as number } : {}),
		...(row.limit_max !== null && row.limit_max !== undefined ? { limitMax: row.limit_max as number } : {}),
		cancelRequested: Boolean(row.cancel_requested),
		...(row.source_event_id !== null && row.source_event_id !== undefined
			? { sourceEventId: row.source_event_id as number }
			: {}),
		...(row.origin_message_id !== null && row.origin_message_id !== undefined
			? { originMessageId: row.origin_message_id as number }
			: {}),
		...(row.origin_run_id !== null && row.origin_run_id !== undefined
			? { originRunId: row.origin_run_id as string }
			: {}),
		...(row.trigger_chain_id !== null && row.trigger_chain_id !== undefined
			? { triggerChainId: row.trigger_chain_id as string }
			: {}),
		...(row.expected_output !== null && row.expected_output !== undefined
			? { expectedOutput: row.expected_output as string }
			: {}),
		...(row.sources_json !== null && row.sources_json !== undefined
			? {
					sources: (() => {
						try {
							const parsed = JSON.parse(row.sources_json as string);
							return Array.isArray(parsed) ? (parsed as string[]) : undefined;
						} catch {
							return undefined;
						}
					})(),
				}
			: {}),
		inputKind: (row.input_kind as RunInputKind | undefined) ?? "user",
		createdAt: row.created_at as number,
		...(row.started_at !== null && row.started_at !== undefined ? { startedAt: row.started_at as number } : {}),
		updatedAt: row.updated_at as number,
		...(row.finished_at !== null && row.finished_at !== undefined ? { finishedAt: row.finished_at as number } : {}),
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

function mapPending(row: Record<string, any>): PendingRequestRecord {
	return {
		id: row.id as string,
		sessionId: row.session_id as string,
		runId: row.run_id as string,
		epoch: row.epoch as number,
		kind: row.kind as PendingRequestKind,
		status: row.status as PendingRequestStatus,
		prompt: row.prompt as string,
		...(row.options_json !== null ? { options: JSON.parse(row.options_json as string) as string[] } : {}),
		toolCallId: row.tool_call_id as string,
		toolName: row.tool_name as string,
		...(row.args_hash !== null ? { argsHash: row.args_hash as string } : {}),
		...(row.args_summary_json !== null ? { argsSummary: JSON.parse(row.args_summary_json as string) } : {}),
		...(row.resource_version !== null ? { resourceVersion: row.resource_version as string } : {}),
		...(row.response_text !== null ? { responseText: row.response_text as string } : {}),
		...(row.decision_note !== null ? { decisionNote: row.decision_note as string } : {}),
		...(row.result_message_id !== null ? { resultMessageId: row.result_message_id as number } : {}),
		...(row.expires_at !== null ? { expiresAt: row.expires_at as number } : {}),
		createdAt: row.created_at as number,
		...(row.resolved_at !== null ? { resolvedAt: row.resolved_at as number } : {}),
		...(row.consumed_at !== null ? { consumedAt: row.consumed_at as number } : {}),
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
	const message = JSON.parse(row.payload_json as string) as AgentMessage;
	const rawSource = typeof row.source_kind === "string" && row.source_kind.length > 0 ? row.source_kind : undefined;
	const sourceKind: MessageSourceKind = rawSource
		? (rawSource as MessageSourceKind)
		: resolveAuthoritativeSourceKind(message);
	return {
		id: row.id as number,
		sessionId: row.session_id as string,
		...(row.run_id !== null ? { runId: row.run_id as string } : {}),
		seq: row.seq as number,
		role: row.role as AgentMessage["role"],
		...(row.tool_call_id !== null ? { toolCallId: row.tool_call_id as string } : {}),
		sourceKind,
		message,
		createdAt: row.created_at as number,
	};
}

function mapToolExecution(row: Record<string, any>): ToolExecutionRecord {
	return {
		id: row.id as string,
		sessionId: row.session_id as string,
		runId: row.run_id as string,
		toolCallId: row.tool_call_id as string,
		toolName: row.tool_name as string,
		argsHash: row.args_hash as string,
		...(row.args_summary_json !== null ? { argsSummary: JSON.parse(row.args_summary_json as string) } : {}),
		replayPolicy: row.replay_policy as ReplayPolicy,
		status: row.status as ToolExecutionStatus,
		attempt: row.attempt as number,
		isError: Boolean(row.is_error),
		...(row.duration_ms !== null ? { durationMs: row.duration_ms as number } : {}),
		...(row.approval_id !== null ? { approvalId: row.approval_id as string } : {}),
		...(row.result_message_id !== null ? { resultMessageId: row.result_message_id as number } : {}),
		...(row.error_summary !== null ? { errorSummary: row.error_summary as string } : {}),
		...(row.recovery_note !== null ? { recoveryNote: row.recovery_note as string } : {}),
		retryAllowed: Boolean(row.retry_allowed),
		createdAt: row.created_at as number,
		updatedAt: row.updated_at as number,
	};
}

export class RuntimeStore {
	private readonly db: DatabaseSync;
	private readonly redactor: Redactor;
	private readonly now: () => number;
	private readonly readOnly: boolean;
	private closed = false;
	private txDepth = 0;
	private readonly stmtCache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

	private prepareCached(sql: string): ReturnType<DatabaseSync["prepare"]> {
		let stmt = this.stmtCache.get(sql);
		if (!stmt) {
			stmt = this.db.prepare(sql);
			this.stmtCache.set(sql, stmt);
		}
		return stmt;
	}

	constructor(dbPath: string, redactor: Redactor, now: () => number = Date.now, readOnly = false) {
		this.redactor = redactor;
		this.now = now;
		this.readOnly = readOnly;
		if (readOnly) {
			this.db = new DatabaseSync(dbPath, { readOnly: true });
			this.db.exec("PRAGMA busy_timeout = 5000;");
			return;
		}
		if (dbPath !== ":memory:") {
			fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
		}
		this.db = new DatabaseSync(dbPath);
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA synchronous = NORMAL;");
		this.db.exec("PRAGMA journal_size_limit = 67108864;");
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
				this.db.exec(POST_MIGRATE_INDEX_SQL);
				this.db
					.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)")
					.run(String(SCHEMA_VERSION));
				return;
			}
			const version = Number(row.value);
			if (version === SCHEMA_VERSION) {
				this.db.exec(POST_MIGRATE_INDEX_SQL);
				return;
			}
			throw new Error(`Unsupported schema version ${row.value} (expected: ${SCHEMA_VERSION}).`);
		});
	}

	getDatabase(): DatabaseSync {
		return this.db;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.stmtCache.clear();
		if (!this.readOnly) {
			try {
				this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
			} catch {
				// Best-effort WAL truncation on shutdown.
			}
		}
		this.db.close();
	}

	transaction<T>(fn: () => T): T {
		if (this.txDepth > 0) {
			const sp = `sp_${this.txDepth}`;
			this.db.exec(`SAVEPOINT ${sp};`);
			this.txDepth++;
			try {
				const result = fn();
				this.db.exec(`RELEASE SAVEPOINT ${sp};`);
				return result;
			} catch (error) {
				try {
					this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
				} catch {
					// Ignore rollback failure so the original SQLite error is never masked.
				}
				try {
					this.db.exec(`RELEASE SAVEPOINT ${sp};`);
				} catch {
					// Ignore release failure so the original SQLite error is never masked.
				}
				throw error;
			} finally {
				this.txDepth--;
			}
		}
		this.db.exec("BEGIN IMMEDIATE;");
		this.txDepth++;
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
		role?: string;
		parentSessionId?: string;
		originMessageId?: number;
		originRunId?: string;
		modelProvider: string;
		modelId: string;
		modelApi: string;
		modelBaseUrl?: string;
	}): { session: SessionRecord; event: RuntimeEvent } {
		return this.transaction(() => {
			const now = this.now();
			this.db
				.prepare(
					`INSERT INTO sessions (id, title, system_prompt, role, parent_session_id, origin_message_id, origin_run_id, model_provider, model_id, model_api, model_base_url, active_run_id, next_seq, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)`,
				)
				.run(
					input.id,
					input.title ? this.redactor.text(input.title, 200) : null,
					input.systemPrompt !== undefined ? this.redactor.text(input.systemPrompt, 64_000) : null,
					input.role ?? null,
					input.parentSessionId ?? null,
					input.originMessageId ?? null,
					input.originRunId ?? null,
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
				...(input.role ? { role: input.role } : {}),
				...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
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

	listSessions(filter?: ListSessionsFilter): SessionRecord[] {
		const clauses: string[] = [];
		const params: Array<string> = [];
		if (filter?.parentSessionId !== undefined) {
			clauses.push("parent_session_id = ?");
			params.push(filter.parentSessionId);
		}
		if (filter?.role !== undefined) {
			clauses.push("role = ?");
			params.push(filter.role);
		}
		const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.db
			.prepare(`SELECT * FROM sessions ${where} ORDER BY updated_at DESC, id ASC`)
			.all(...params) as Record<string, any>[];
		return rows.map(mapSession);
	}

	updateSessionTitle(sessionId: string, title: string | null): boolean {
		const sanitized = title !== null && title.trim().length > 0 ? this.redactor.text(title.trim(), 200) : null;
		const res = this.db
			.prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?")
			.run(sanitized, this.now(), sessionId);
		return res.changes > 0;
	}

	deleteSession(sessionId: string): boolean {
		return this.transaction(() => {
			// Delete child worker sessions first so cascading deletes clean up all child runs/messages/events.
			const children = this.db
				.prepare("SELECT id FROM sessions WHERE parent_session_id = ?")
				.all(sessionId) as Array<{ id: string }>;
			for (const child of children) {
				this.db.prepare("DELETE FROM sessions WHERE id = ?").run(child.id);
			}
			const res = this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
			return res.changes > 0;
		});
	}

	createRun(input: {
		id: string;
		sessionId: string;
		status: "queued" | "running";
		promptText: string;
		maxTurns: number;
		maxToolCalls: number;
		maxNestedToolCalls?: number;
		sourceEventId?: number;
		additionalSourceEventIds?: readonly number[];
		originMessageId?: number;
		originRunId?: string;
		triggerChainId?: string;
		expectedOutput?: string;
		sources?: readonly string[];
		dependsOn?: readonly { sessionId: string; runId: string; note?: string }[];
		supersedes?: readonly { sessionId: string; runId: string; note?: string }[];
		inputKind?: RunInputKind;
	}): RunRecord {
		return this.transaction(() => {
			const now = this.now();
			const epoch = this.allocateSeq(input.sessionId);
			const safePrompt = this.redactor.text(input.promptText, 64_000);
			const safeExpectedOutput = input.expectedOutput?.trim()
				? this.redactor.text(input.expectedOutput.trim(), 1_024)
				: null;
			const safeSources =
				input.sources && input.sources.length > 0
					? JSON.stringify(
							input.sources
								.map((s) => s.trim())
								.filter(Boolean)
								.slice(0, 20)
								.map((s) => this.redactor.text(s, 300)),
						)
					: null;
			this.db
				.prepare(
					`INSERT INTO runs (id, session_id, epoch, status, prompt_text, turns_used, tool_calls_used, max_turns, max_tool_calls, max_nested_tool_calls, cancel_requested, source_event_id, origin_message_id, origin_run_id, trigger_chain_id, expected_output, sources_json, input_kind, created_at, started_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					input.id,
					input.sessionId,
					epoch,
					input.status,
					safePrompt,
					input.maxTurns,
					input.maxToolCalls,
					input.maxNestedToolCalls ?? null,
					input.sourceEventId ?? null,
					input.originMessageId ?? null,
					input.originRunId ?? null,
					input.triggerChainId ?? null,
					safeExpectedOutput,
					safeSources,
					input.inputKind ?? "user",
					now,
					input.status === "running" ? now : null,
					now,
				);
			const sourceEventIds = new Set<number>();
			if (input.sourceEventId !== undefined) sourceEventIds.add(input.sourceEventId);
			for (const eid of input.additionalSourceEventIds ?? []) {
				sourceEventIds.add(eid);
			}
			if (sourceEventIds.size > 0) {
				const insertSourceEvent = this.db.prepare(
					"INSERT INTO run_source_events (session_id, event_id, run_id) VALUES (?, ?, ?)",
				);
				for (const eid of sourceEventIds) {
					insertSourceEvent.run(input.sessionId, eid, input.id);
				}
			}
			const hasEdges = (input.dependsOn?.length ?? 0) > 0 || (input.supersedes?.length ?? 0) > 0;
			if (hasEdges) {
				const existingEdges = this.listAllRunEdges();
				for (const dep of input.dependsOn ?? []) {
					if (wouldCreateEdgeCycle(existingEdges, input.id, dep.runId, "depends_on")) {
						throw new Error(`Dependency cycle detected: ${input.id} -> ${dep.runId}.`);
					}
					this.insertRunEdge({
						fromRunId: input.id,
						fromSessionId: input.sessionId,
						toRunId: dep.runId,
						toSessionId: dep.sessionId,
						kind: "depends_on",
						note: dep.note,
					});
					existingEdges.push({
						fromRunId: input.id,
						fromSessionId: input.sessionId,
						toRunId: dep.runId,
						toSessionId: dep.sessionId,
						kind: "depends_on",
						createdAt: now,
					});
				}
				for (const sup of input.supersedes ?? []) {
					if (wouldCreateEdgeCycle(existingEdges, input.id, sup.runId, "supersedes")) {
						throw new Error(`Supersedes cycle detected: ${input.id} -> ${sup.runId}.`);
					}
					this.insertRunEdge({
						fromRunId: input.id,
						fromSessionId: input.sessionId,
						toRunId: sup.runId,
						toSessionId: sup.sessionId,
						kind: "supersedes",
						note: sup.note,
					});
					existingEdges.push({
						fromRunId: input.id,
						fromSessionId: input.sessionId,
						toRunId: sup.runId,
						toSessionId: sup.sessionId,
						kind: "supersedes",
						createdAt: now,
					});
				}
			}
			if (input.status === "running") {
				this.db
					.prepare("UPDATE sessions SET active_run_id = ?, updated_at = ? WHERE id = ?")
					.run(input.id, now, input.sessionId);
			}
			return this.getRun(input.sessionId, input.id)!;
		});
	}

	getRunBySourceEvent(sessionId: string, sourceEventId: number): RunRecord | undefined {
		const row = this.db
			.prepare("SELECT * FROM runs WHERE session_id = ? AND source_event_id = ? LIMIT 1")
			.get(sessionId, sourceEventId) as Record<string, any> | undefined;
		if (row) return mapRun(row);
		const joined = this.db
			.prepare(
				`SELECT r.* FROM run_source_events rse
				 INNER JOIN runs r ON r.id = rse.run_id AND r.session_id = rse.session_id
				 WHERE rse.session_id = ? AND rse.event_id = ? LIMIT 1`,
			)
			.get(sessionId, sourceEventId) as Record<string, any> | undefined;
		return joined ? mapRun(joined) : undefined;
	}

	getLatestRunForSession(sessionId: string): RunRecord | undefined {
		const row = this.db
			.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY epoch DESC, id DESC LIMIT 1")
			.get(sessionId) as Record<string, any> | undefined;
		return row ? mapRun(row) : undefined;
	}

	countConsecutiveNoticeRuns(sessionId: string, limit = 100, triggerChainId?: string): number {
		// Exclude notice runs cancelled before they ever started (e.g. pruned stale waiting notices)
		// inside SQL WHERE before LIMIT so neither real auto-rounds nor user boundaries get masked.
		// Isolate counting by structured `trigger_chain_id` (NULL = normal user chain).
		const rows =
			triggerChainId === undefined
				? (this.db
						.prepare(
							`SELECT input_kind FROM runs
							 WHERE session_id = ?
							   AND trigger_chain_id IS NULL
							   AND NOT (COALESCE(input_kind, 'user') = 'notice' AND status = 'cancelled' AND started_at IS NULL)
							 ORDER BY rowid DESC LIMIT ?`,
						)
						.all(sessionId, limit) as Array<{ input_kind?: string }>)
				: (this.db
						.prepare(
							`SELECT input_kind FROM runs
							 WHERE session_id = ?
							   AND trigger_chain_id = ?
							   AND NOT (COALESCE(input_kind, 'user') = 'notice' AND status = 'cancelled' AND started_at IS NULL)
							 ORDER BY rowid DESC LIMIT ?`,
						)
						.all(sessionId, triggerChainId, limit) as Array<{ input_kind?: string }>);
		let count = 0;
		for (const row of rows) {
			if ((row.input_kind ?? "user") === "notice") {
				count++;
			} else {
				break;
			}
		}
		return count;
	}

	listRunsByTriggerChain(triggerChainId: string): RunRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM runs WHERE trigger_chain_id = ? ORDER BY created_at ASC, id ASC")
			.all(triggerChainId) as Record<string, any>[];
		return rows.map(mapRun);
	}

	getLatestMessageId(): number | undefined {
		const row = this.db.prepare("SELECT MAX(id) AS max_id FROM messages").get() as
			| { max_id: number | null }
			| undefined;
		return row?.max_id ?? undefined;
	}

	getLatestEventId(): number | undefined {
		const row = this.db.prepare("SELECT MAX(id) AS max_id FROM events").get() as
			| { max_id: number | null }
			| undefined;
		return row?.max_id ?? undefined;
	}

	getRunAcceptEventId(sessionId: string, runId: string): number | undefined {
		const row = this.db
			.prepare(
				"SELECT id FROM events WHERE session_id = ? AND run_id = ? AND (type = 'run.queued' OR (type = 'run.started' AND COALESCE(json_extract(payload_json, '$.kind'), 'prompt') = 'prompt')) ORDER BY id ASC LIMIT 1",
			)
			.get(sessionId, runId) as { id: number } | undefined;
		return row?.id;
	}

	getLastUserMessageId(sessionId: string, runId?: string): number | undefined {
		const row =
			runId !== undefined
				? (this.db
						.prepare(
							"SELECT id FROM messages WHERE session_id = ? AND run_id = ? AND role = 'user' ORDER BY id ASC LIMIT 1",
						)
						.get(sessionId, runId) as { id: number } | undefined)
				: (this.db
						.prepare("SELECT id FROM messages WHERE session_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1")
						.get(sessionId) as { id: number } | undefined);
		return row?.id;
	}

	getRun(sessionId: string, runId: string): RunRecord | undefined {
		const row = this.db.prepare("SELECT * FROM runs WHERE id = ? AND session_id = ?").get(runId, sessionId) as
			| Record<string, any>
			| undefined;
		return row ? mapRun(row) : undefined;
	}

	listRuns(sessionId: string): RunRecord[] {
		const rows = this.prepareCached("SELECT * FROM runs WHERE session_id = ? ORDER BY epoch ASC, id ASC").all(
			sessionId,
		) as Record<string, any>[];
		return rows.map(mapRun);
	}

	listRunsBySessionIds(sessionIds: readonly string[]): Map<string, RunRecord[]> {
		const out = new Map<string, RunRecord[]>();
		if (sessionIds.length === 0) return out;
		const unique = [...new Set(sessionIds)];
		const CHUNK = 400;
		for (let i = 0; i < unique.length; i += CHUNK) {
			const chunk = unique.slice(i, i + CHUNK);
			const placeholders = chunk.map(() => "?").join(", ");
			const rows = this.db
				.prepare(`SELECT * FROM runs WHERE session_id IN (${placeholders}) ORDER BY epoch ASC, id ASC`)
				.all(...chunk) as Record<string, any>[];
			for (const row of rows) {
				const rec = mapRun(row);
				const list = out.get(rec.sessionId);
				if (list) list.push(rec);
				else out.set(rec.sessionId, [rec]);
			}
		}
		return out;
	}

	getActiveWorkloadSummary(): {
		runningCount: number;
		queuedCount: number;
		pendingCount: number;
		interruptedCount: number;
		affectedSessionIds: string[];
		sigParts: string[];
	} {
		const runRows = this.prepareCached(
			`SELECT r.id, r.session_id, r.status, COALESCE(s.parent_session_id, s.id) AS owner_session_id
			 FROM runs r
			 JOIN sessions s ON s.id = r.session_id
			 WHERE r.status IN ('running', 'ready', 'queued', 'interrupted')`,
		).all() as Array<{ id: string; session_id: string; status: string; owner_session_id: string }>;
		const pendingRows = this.prepareCached(
			`SELECT p.id, p.session_id, p.kind, COALESCE(s.parent_session_id, s.id) AS owner_session_id
			 FROM pending_requests p
			 JOIN sessions s ON s.id = p.session_id
			 WHERE p.status = 'pending'`,
		).all() as Array<{ id: string; session_id: string; kind: string; owner_session_id: string }>;

		let runningCount = 0;
		let queuedCount = 0;
		let interruptedCount = 0;
		const affectedIds = new Set<string>();
		const sigParts: string[] = [];

		for (const r of runRows) {
			affectedIds.add(r.owner_session_id);
			if (r.status === "running" || r.status === "ready") {
				runningCount++;
				sigParts.push(`r:${r.session_id}:${r.id}:${r.status}`);
			} else if (r.status === "queued") {
				queuedCount++;
				sigParts.push(`q:${r.session_id}:${r.id}`);
			} else if (r.status === "interrupted") {
				interruptedCount++;
				sigParts.push(`i:${r.session_id}:${r.id}`);
			}
		}
		for (const p of pendingRows) {
			affectedIds.add(p.owner_session_id);
			sigParts.push(`p:${p.session_id}:${p.id}:${p.kind}`);
		}
		sigParts.sort();
		return {
			runningCount,
			queuedCount,
			pendingCount: pendingRows.length,
			interruptedCount,
			affectedSessionIds: [...affectedIds],
			sigParts,
		};
	}

	listRunsByStatus(status: RunStatus): RunRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM runs WHERE status = ? ORDER BY created_at ASC, id ASC")
			.all(status) as Record<string, any>[];
		return rows.map(mapRun);
	}

	listSessionsWithPendingWork(): string[] {
		const rows = this.db
			.prepare(
				"SELECT DISTINCT session_id FROM runs WHERE status IN ('ready', 'queued') ORDER BY created_at ASC, session_id ASC",
			)
			.all() as Array<{ session_id: string }>;
		return rows.map((r) => r.session_id);
	}

	countRunsByStatus(statuses: readonly RunStatus[]): number {
		const ph = statuses.map(() => "?").join(", ");
		const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM runs WHERE status IN (${ph})`).get(...statuses) as {
			cnt: number;
		};
		return row.cnt;
	}

	getBlockingRun(sessionId: string): RunRecord | undefined {
		const row = this.db
			.prepare(
				`SELECT * FROM runs
				 WHERE session_id = ? AND status IN ('running', 'waiting_input', 'waiting_approval', 'ready', 'interrupted')
				 ORDER BY created_at ASC LIMIT 1`,
			)
			.get(sessionId) as Record<string, any> | undefined;
		return row ? mapRun(row) : undefined;
	}

	getReadyRun(sessionId: string): RunRecord | undefined {
		const row = this.db
			.prepare("SELECT * FROM runs WHERE session_id = ? AND status = 'ready' ORDER BY created_at ASC LIMIT 1")
			.get(sessionId) as Record<string, any> | undefined;
		return row ? mapRun(row) : undefined;
	}

	getNextQueuedRun(sessionId: string): RunRecord | undefined {
		const row = this.db
			.prepare("SELECT * FROM runs WHERE session_id = ? AND status = 'queued' ORDER BY epoch ASC, id ASC LIMIT 1")
			.get(sessionId) as Record<string, any> | undefined;
		return row ? mapRun(row) : undefined;
	}

	listQueuedRuns(sessionId: string): RunRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM runs WHERE session_id = ? AND status = 'queued' ORDER BY epoch ASC, id ASC")
			.all(sessionId) as Record<string, any>[];
		return rows.map(mapRun);
	}

	insertRunEdge(input: {
		fromRunId: string;
		fromSessionId: string;
		toRunId: string;
		toSessionId: string;
		kind: RunEdgeKind;
		note?: string;
	}): void {
		const safeNote = input.note?.trim() ? this.redactor.text(input.note.trim(), 240) : null;
		this.db
			.prepare(
				`INSERT OR IGNORE INTO run_edges (from_run_id, from_session_id, to_run_id, to_session_id, kind, note, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(input.fromRunId, input.fromSessionId, input.toRunId, input.toSessionId, input.kind, safeNote, this.now());
	}

	listRunEdgesForRuns(runIds: readonly string[]): RunEdgeRecord[] {
		if (runIds.length === 0) return [];
		const unique = Array.from(new Set(runIds));
		const ph = unique.map(() => "?").join(", ");
		const rows = this.db
			.prepare(
				`SELECT * FROM run_edges
				 WHERE from_run_id IN (${ph}) OR to_run_id IN (${ph})
				 ORDER BY created_at ASC, from_run_id ASC, to_run_id ASC`,
			)
			.all(...unique, ...unique) as Record<string, any>[];
		return rows.map((row) => ({
			fromRunId: String(row.from_run_id),
			fromSessionId: String(row.from_session_id),
			toRunId: String(row.to_run_id),
			toSessionId: String(row.to_session_id),
			kind: row.kind as RunEdgeKind,
			...(row.note !== null && row.note !== undefined ? { note: String(row.note) } : {}),
			createdAt: Number(row.created_at),
		}));
	}

	listAllRunEdges(): RunEdgeRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM run_edges ORDER BY created_at ASC, from_run_id ASC, to_run_id ASC")
			.all() as Record<string, any>[];
		return rows.map((row) => ({
			fromRunId: String(row.from_run_id),
			fromSessionId: String(row.from_session_id),
			toRunId: String(row.to_run_id),
			toSessionId: String(row.to_session_id),
			kind: row.kind as RunEdgeKind,
			...(row.note !== null && row.note !== undefined ? { note: String(row.note) } : {}),
			createdAt: Number(row.created_at),
		}));
	}

	listRunsByIds(runIds: readonly string[]): RunRecord[] {
		if (runIds.length === 0) return [];
		const unique = Array.from(new Set(runIds));
		const ph = unique.map(() => "?").join(", ");
		const rows = this.db.prepare(`SELECT * FROM runs WHERE id IN (${ph})`).all(...unique) as Record<string, any>[];
		return rows.map(mapRun);
	}

	incrementRunBudget(
		sessionId: string,
		runId: string,
		expectedEpoch: number,
		field: "turns_used" | "tool_calls_used" | "provider_requests_used",
	): boolean {
		const info = this.db
			.prepare(
				`UPDATE runs SET ${field} = ${field} + 1, updated_at = ?
				 WHERE id = ? AND session_id = ? AND epoch = ? AND status = 'running'`,
			)
			.run(this.now(), runId, sessionId, expectedEpoch);
		return info.changes > 0;
	}

	transitionRunStatus(
		sessionId: string,
		runId: string,
		allowedFrom: readonly RunStatus[],
		to: RunStatus,
		patch?: {
			expectedEpoch?: number;
			bumpEpoch?: boolean;
			resultText?: string;
			errorSummary?: string;
			clearErrorSummary?: boolean;
			outcome?: RunOutcome;
			executionFacts?: RunExecutionFacts;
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

			if (patch?.bumpEpoch) {
				sets.push("epoch = ?");
				params.push(this.allocateSeq(sessionId));
			}
			if (patch?.resultText !== undefined) {
				sets.push("result_text = ?");
				params.push(this.redactor.text(patch.resultText, 64_000));
			}
			if (patch?.clearErrorSummary) {
				sets.push("error_summary = NULL");
			} else if (patch?.errorSummary !== undefined) {
				sets.push("error_summary = ?");
				params.push(this.redactor.text(patch.errorSummary, 1_024));
			}
			if (patch?.outcome !== undefined) {
				sets.push("outcome = ?");
				params.push(patch.outcome);
			}
			if (patch?.executionFacts !== undefined) {
				sets.push("facts_json = ?");
				params.push(JSON.stringify(this.redactor.value(patch.executionFacts, 1_024, 6)));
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

	appendMessage(
		sessionId: string,
		message: AgentMessage,
		runId: string,
		authSource?: string,
		explicitSourceKind?: MessageSourceKind,
	): StoredMessageRecord {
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
			const sourceKind: MessageSourceKind = explicitSourceKind ?? resolveAuthoritativeSourceKind(sanitized);
			const seq = this.allocateSeq(sessionId);
			const createdAt = this.now();
			const info = this.db
				.prepare(
					"INSERT INTO messages (session_id, run_id, seq, role, tool_call_id, source_kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(sessionId, runId, seq, sanitized.role, toolCallId, sourceKind, JSON.stringify(sanitized), createdAt);
			return {
				id: Number(info.lastInsertRowid),
				sessionId,
				runId,
				seq,
				role: sanitized.role,
				...(toolCallId !== null ? { toolCallId } : {}),
				sourceKind,
				message: sanitized,
				createdAt,
			};
		});
	}

	listMessages(sessionId: string): StoredMessageRecord[] {
		const rows = this.prepareCached("SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC, id ASC").all(
			sessionId,
		) as Record<string, any>[];
		return rows.map(mapMessage);
	}

	listRecentMessages(sessionId: string, limit: number): StoredMessageRecord[] {
		const safeLimit = Math.max(1, Math.trunc(limit));
		const rows = this.prepareCached(
			`SELECT * FROM (
				SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC, id DESC LIMIT ?
			) ORDER BY seq ASC, id ASC`,
		).all(sessionId, safeLimit) as Record<string, any>[];
		return rows.map(mapMessage);
	}

	countMessages(sessionId: string): number {
		const row = this.prepareCached("SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ?").get(sessionId) as
			| { cnt: number }
			| undefined;
		return row?.cnt ?? 0;
	}

	getMessagesByIds(ids: readonly number[]): Map<number, StoredMessageRecord> {
		const out = new Map<number, StoredMessageRecord>();
		if (ids.length === 0) return out;
		const unique = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
		const CHUNK = 400;
		for (let i = 0; i < unique.length; i += CHUNK) {
			const chunk = unique.slice(i, i + CHUNK);
			const placeholders = chunk.map(() => "?").join(", ");
			const rows = this.db.prepare(`SELECT * FROM messages WHERE id IN (${placeholders})`).all(...chunk) as Record<
				string,
				any
			>[];
			for (const row of rows) {
				const rec = mapMessage(row);
				out.set(rec.id, rec);
			}
		}
		return out;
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

	rebindAcceptedInputsEpoch(sessionId: string, runId: string, newEpoch: number): RunInputRecord[] {
		return this.transaction(() => {
			this.db
				.prepare("UPDATE run_inputs SET epoch = ? WHERE session_id = ? AND run_id = ? AND status = 'accepted'")
				.run(newEpoch, sessionId, runId);
			const rows = this.db
				.prepare(
					"SELECT * FROM run_inputs WHERE session_id = ? AND run_id = ? AND status = 'accepted' ORDER BY created_at ASC, id ASC",
				)
				.all(sessionId, runId) as Record<string, any>[];
			return rows.map(mapInput);
		});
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

	discardUnconsumedInputs(sessionId: string, runId: string, epoch?: number): string[] {
		return this.transaction(() => {
			const rows =
				epoch !== undefined
					? (this.db
							.prepare(
								"SELECT id FROM run_inputs WHERE session_id = ? AND run_id = ? AND epoch = ? AND status IN ('accepted', 'consumed')",
							)
							.all(sessionId, runId, epoch) as Array<{ id: string }>)
					: (this.db
							.prepare(
								"SELECT id FROM run_inputs WHERE session_id = ? AND run_id = ? AND status IN ('accepted', 'consumed')",
							)
							.all(sessionId, runId) as Array<{ id: string }>);
			if (rows.length === 0) return [];
			if (epoch !== undefined) {
				this.db
					.prepare(
						`UPDATE run_inputs SET status = 'discarded', discarded_at = ?
						 WHERE session_id = ? AND run_id = ? AND epoch = ? AND status IN ('accepted', 'consumed')`,
					)
					.run(this.now(), sessionId, runId, epoch);
			} else {
				this.db
					.prepare(
						`UPDATE run_inputs SET status = 'discarded', discarded_at = ?
						 WHERE session_id = ? AND run_id = ? AND status IN ('accepted', 'consumed')`,
					)
					.run(this.now(), sessionId, runId);
			}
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

	createPendingRequest(input: {
		id: string;
		sessionId: string;
		runId: string;
		epoch: number;
		kind: PendingRequestKind;
		prompt: string;
		options?: readonly string[];
		toolCallId: string;
		toolName: string;
		argsHash?: string;
		argsSummary?: unknown;
		resourceVersion?: string;
		expiresAt?: number;
	}): PendingRequestRecord {
		const now = this.now();
		this.db
			.prepare(
				`INSERT INTO pending_requests
				 (id, session_id, run_id, epoch, kind, status, prompt, options_json, tool_call_id, tool_name, args_hash, args_summary_json, resource_version, expires_at, created_at)
				 VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.id,
				input.sessionId,
				input.runId,
				input.epoch,
				input.kind,
				this.redactor.text(input.prompt, 4_096),
				input.options?.length ? JSON.stringify(input.options.map((o) => this.redactor.text(o, 512))) : null,
				input.toolCallId,
				input.toolName,
				input.argsHash ?? null,
				input.argsSummary !== undefined ? JSON.stringify(this.redactor.value(input.argsSummary, 1_024, 6)) : null,
				input.resourceVersion ?? null,
				input.expiresAt ?? null,
				now,
			);
		return this.getPendingRequest(input.id)!;
	}

	getPendingRequest(askId: string): PendingRequestRecord | undefined {
		const row = this.db.prepare("SELECT * FROM pending_requests WHERE id = ?").get(askId) as
			| Record<string, any>
			| undefined;
		return row ? mapPending(row) : undefined;
	}

	listPendingRequests(sessionId?: string, includeResolved = false): PendingRequestRecord[] {
		const clauses: string[] = [];
		const params: string[] = [];
		if (sessionId !== undefined) {
			clauses.push("session_id = ?");
			params.push(sessionId);
		}
		if (!includeResolved) {
			clauses.push("status = 'pending'");
		}
		const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.prepareCached(`SELECT * FROM pending_requests ${where} ORDER BY created_at ASC, id ASC`).all(
			...params,
		) as Record<string, any>[];
		return rows.map(mapPending);
	}

	listPendingRequestsBySessionIds(
		sessionIds: readonly string[],
		includeResolved = false,
	): Map<string, PendingRequestRecord[]> {
		const out = new Map<string, PendingRequestRecord[]>();
		if (sessionIds.length === 0) return out;
		const unique = [...new Set(sessionIds)];
		const CHUNK = 400;
		const statusClause = includeResolved ? "" : " AND status = 'pending'";
		for (let i = 0; i < unique.length; i += CHUNK) {
			const chunk = unique.slice(i, i + CHUNK);
			const placeholders = chunk.map(() => "?").join(", ");
			const rows = this.db
				.prepare(
					`SELECT * FROM pending_requests WHERE session_id IN (${placeholders})${statusClause} ORDER BY created_at ASC, id ASC`,
				)
				.all(...chunk) as Record<string, any>[];
			for (const row of rows) {
				const rec = mapPending(row);
				const list = out.get(rec.sessionId);
				if (list) list.push(rec);
				else out.set(rec.sessionId, [rec]);
			}
		}
		return out;
	}

	listUnconsumedApprovedForRun(sessionId: string, runId: string): PendingRequestRecord[] {
		const rows = this.db
			.prepare(
				`SELECT * FROM pending_requests
				 WHERE session_id = ? AND run_id = ? AND kind = 'approval' AND status = 'approved' AND consumed_at IS NULL
				 ORDER BY resolved_at DESC, rowid DESC`,
			)
			.all(sessionId, runId) as Record<string, any>[];
		return rows.map(mapPending);
	}

	resolvePendingRequest(input: {
		askId: string;
		sessionId: string;
		kind: PendingRequestKind;
		allowedStatuses?: readonly PendingRequestStatus[];
		status: PendingRequestStatus;
		responseText?: string;
		decisionNote?: string;
		resultMessageId?: number;
	}): PendingRequestRecord | undefined {
		const allowed = input.allowedStatuses ?? ["pending"];
		const ph = allowed.map(() => "?").join(", ");
		const info = this.db
			.prepare(
				`UPDATE pending_requests
				 SET status = ?, response_text = COALESCE(?, response_text), decision_note = COALESCE(?, decision_note),
				     result_message_id = COALESCE(?, result_message_id), resolved_at = ?
				 WHERE id = ? AND session_id = ? AND kind = ? AND status IN (${ph})`,
			)
			.run(
				input.status,
				input.responseText !== undefined ? this.redactor.text(input.responseText, 16_384) : null,
				input.decisionNote !== undefined ? this.redactor.text(input.decisionNote, 2_048) : null,
				input.resultMessageId ?? null,
				this.now(),
				input.askId,
				input.sessionId,
				input.kind,
				...allowed,
			);
		if (info.changes === 0) return undefined;
		return this.getPendingRequest(input.askId);
	}

	setPendingResultMessageId(askId: string, messageId: number): void {
		this.db.prepare("UPDATE pending_requests SET result_message_id = ? WHERE id = ?").run(messageId, askId);
	}

	consumeApproval(askId: string, sessionId: string, runId: string, toolCallId: string, argsHash: string): boolean {
		const info = this.db
			.prepare(
				`UPDATE pending_requests SET consumed_at = ?
				 WHERE id = ? AND session_id = ? AND run_id = ? AND tool_call_id = ? AND args_hash = ?
				   AND kind = 'approval' AND status = 'approved' AND consumed_at IS NULL`,
			)
			.run(this.now(), askId, sessionId, runId, toolCallId, argsHash);
		return info.changes > 0;
	}

	/** Permanently retire an approved request that was blocked before execution so it can never be reused. */
	consumeBlockedApproval(askId: string, sessionId: string, runId: string): boolean {
		const info = this.db
			.prepare(
				`UPDATE pending_requests SET consumed_at = ?
				 WHERE id = ? AND session_id = ? AND run_id = ?
				   AND kind = 'approval' AND status = 'approved' AND consumed_at IS NULL`,
			)
			.run(this.now(), askId, sessionId, runId);
		return info.changes > 0;
	}

	cancelPendingRequestsForRun(sessionId: string, runId: string, note: string): PendingRequestRecord[] {
		return this.transaction(() => {
			const rows = this.db
				.prepare(
					"SELECT * FROM pending_requests WHERE session_id = ? AND run_id = ? AND (status = 'pending' OR (status = 'approved' AND consumed_at IS NULL))",
				)
				.all(sessionId, runId) as Record<string, any>[];
			if (rows.length === 0) return [];
			const now = this.now();
			const safeNote = this.redactor.text(note, 512);
			this.db
				.prepare(
					`UPDATE pending_requests SET status = 'cancelled', decision_note = ?, resolved_at = ?
					 WHERE session_id = ? AND run_id = ? AND (status = 'pending' OR (status = 'approved' AND consumed_at IS NULL))`,
				)
				.run(safeNote, now, sessionId, runId);
			return rows.map((r) => mapPending({ ...r, status: "cancelled", decision_note: safeNote, resolved_at: now }));
		});
	}

	expireDuePendingRequests(nowTs = this.now()): PendingRequestRecord[] {
		return this.transaction(() => {
			const due = this.db
				.prepare(
					`SELECT * FROM pending_requests
					 WHERE expires_at IS NOT NULL AND expires_at <= ?
					   AND (status = 'pending' OR (status = 'approved' AND consumed_at IS NULL))`,
				)
				.all(nowTs) as Record<string, any>[];
			if (due.length === 0) return [];
			this.db
				.prepare(
					`UPDATE pending_requests SET status = 'expired', resolved_at = ?
					 WHERE expires_at IS NOT NULL AND expires_at <= ?
					   AND (status = 'pending' OR (status = 'approved' AND consumed_at IS NULL))`,
				)
				.run(nowTs, nowTs);
			return due.map((r) => mapPending({ ...r, status: "expired", resolved_at: nowTs }));
		});
	}

	getMessageById(id: number): StoredMessageRecord | undefined {
		const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Record<string, any> | undefined;
		return row ? mapMessage(row) : undefined;
	}

	/**
	 * Strictly session-scoped lookup for a persisted recallable message (`user`, `assistant`, or `toolResult`).
	 * Never crosses sessions, never exposes `system` messages, and never accepts a bare `toolCallId` without `runId`.
	 */
	getToolResultMessage(
		sessionId: string,
		query: { messageId?: number; runId?: string; toolCallId?: string },
	): StoredMessageRecord | undefined {
		if (query.messageId !== undefined) {
			const row = this.db
				.prepare(
					"SELECT * FROM messages WHERE session_id = ? AND id = ? AND role IN ('user', 'assistant', 'toolResult') LIMIT 1",
				)
				.get(sessionId, query.messageId) as Record<string, any> | undefined;
			return row ? mapMessage(row) : undefined;
		}
		if (query.runId && query.toolCallId) {
			const row = this.db
				.prepare(
					"SELECT * FROM messages WHERE session_id = ? AND run_id = ? AND tool_call_id = ? AND role = 'toolResult' LIMIT 1",
				)
				.get(sessionId, query.runId, query.toolCallId) as Record<string, any> | undefined;
			return row ? mapMessage(row) : undefined;
		}
		return undefined;
	}

	getSessionSummary(sessionId: string): SessionSummaryState | undefined {
		const row = this.db.prepare("SELECT * FROM session_summaries WHERE session_id = ? LIMIT 1").get(sessionId) as
			| Record<string, any>
			| undefined;
		if (!row) return undefined;
		let inputAnchors: InputAnchorEntry[] = [];
		let evidenceRefs: EvidenceRefEntry[] = [];
		let meta: SummaryMeta = {};
		try {
			const parsed = JSON.parse(String(row.input_anchors_json ?? "[]"));
			if (Array.isArray(parsed)) inputAnchors = parsed as InputAnchorEntry[];
		} catch {
			inputAnchors = [];
		}
		try {
			const parsed = JSON.parse(String(row.evidence_refs_json ?? "[]"));
			if (Array.isArray(parsed)) evidenceRefs = parsed as EvidenceRefEntry[];
		} catch {
			evidenceRefs = [];
		}
		try {
			const parsed = JSON.parse(String(row.summary_meta_json ?? "{}"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed as SummaryMeta;
		} catch {
			meta = {};
		}
		return {
			summaryText: String(row.summary_text),
			coveredUpToMessageId: Number(row.covered_up_to_message_id),
			sourceModel: String(row.source_model),
			inputAnchors,
			evidenceRefs,
			meta,
			revision: Number(row.revision),
			updatedAt: Number(row.updated_at),
		};
	}

	upsertSessionSummary(sessionId: string, summary: SessionSummaryState): boolean {
		return this.transaction(() => {
			const existing = this.db
				.prepare("SELECT covered_up_to_message_id FROM session_summaries WHERE session_id = ?")
				.get(sessionId) as { covered_up_to_message_id: number } | undefined;
			// Monotonic guard: never regress the summary boundary backward!
			if (existing && summary.coveredUpToMessageId < Number(existing.covered_up_to_message_id)) {
				return false;
			}
			const safeText = this.redactor.text(summary.summaryText, 4_000);
			const safeAnchors = JSON.stringify(
				summary.inputAnchors.slice(0, MAX_USER_ANCHORS).map((a) => ({
					ref: String(a.ref).slice(0, 32),
					messageId: Number(a.messageId),
					kind: a.kind === "steer" || a.kind === "unknown" ? a.kind : "user",
					tag: this.redactor.text(String(a.tag), 64),
				})),
			);
			const safeEvidence = JSON.stringify(
				summary.evidenceRefs.slice(0, MAX_EVIDENCE_REFS).map((r) => ({
					ref: String(r.ref).slice(0, 32),
					role: String(r.role).slice(0, 64),
					tag: this.redactor.text(String(r.tag), 64),
				})),
			);
			const safeMeta = JSON.stringify({
				...(summary.meta.omittedUserCount ? { omittedUserCount: Number(summary.meta.omittedUserCount) } : {}),
				...(summary.meta.noticeCount ? { noticeCount: Number(summary.meta.noticeCount) } : {}),
				...(summary.meta.scheduledCount ? { scheduledCount: Number(summary.meta.scheduledCount) } : {}),
				...(summary.meta.excerptedMessageCount
					? { excerptedMessageCount: Number(summary.meta.excerptedMessageCount) }
					: {}),
			});
			this.db
				.prepare(
					`INSERT INTO session_summaries (session_id, summary_text, covered_up_to_message_id, source_model, input_anchors_json, evidence_refs_json, summary_meta_json, revision, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(session_id) DO UPDATE SET
					   summary_text = excluded.summary_text,
					   covered_up_to_message_id = excluded.covered_up_to_message_id,
					   source_model = excluded.source_model,
					   input_anchors_json = excluded.input_anchors_json,
					   evidence_refs_json = excluded.evidence_refs_json,
					   summary_meta_json = excluded.summary_meta_json,
					   revision = excluded.revision,
					   updated_at = excluded.updated_at`,
				)
				.run(
					sessionId,
					safeText,
					summary.coveredUpToMessageId,
					String(summary.sourceModel).slice(0, 120),
					safeAnchors,
					safeEvidence,
					safeMeta,
					summary.revision,
					summary.updatedAt,
				);
			return true;
		});
	}

	/**
	 * Atomically consume an approval grant (if `expectedApprovalArgsHash` is set) AND write
	 * the durable `tool_executions` intent row in ONE short transaction (no crash gap!).
	 */
	recordToolIntentAtomic(input: {
		id: string;
		sessionId: string;
		runId: string;
		toolCallId: string;
		toolName: string;
		argsHash: string;
		argsSummary?: unknown;
		replayPolicy: ReplayPolicy;
		approvalId?: string;
		expectedApprovalArgsHash?: string;
	}): ToolExecutionRecord | undefined {
		return this.transaction(() => {
			if (input.approvalId && input.expectedApprovalArgsHash) {
				const consumed = this.consumeApproval(
					input.approvalId,
					input.sessionId,
					input.runId,
					input.toolCallId,
					input.expectedApprovalArgsHash,
				);
				if (!consumed) return undefined;
			}
			const now = this.now();
			const existing = this.getToolExecution(input.runId, input.toolCallId);
			const argsSummaryJson =
				input.argsSummary !== undefined ? JSON.stringify(this.redactor.value(input.argsSummary, 1_024, 6)) : null;
			if (!existing) {
				this.db
					.prepare(
						`INSERT INTO tool_executions
						 (id, session_id, run_id, tool_call_id, tool_name, args_hash, args_summary_json, replay_policy, status, attempt, is_error, approval_id, retry_allowed, created_at, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'intent', 1, 0, ?, 0, ?, ?)`,
					)
					.run(
						input.id,
						input.sessionId,
						input.runId,
						input.toolCallId,
						input.toolName,
						input.argsHash,
						argsSummaryJson,
						input.replayPolicy,
						input.approvalId ?? null,
						now,
						now,
					);
				return this.getToolExecution(input.runId, input.toolCallId);
			}
			this.db
				.prepare(
					`UPDATE tool_executions
					 SET status = 'intent', attempt = attempt + 1, approval_id = COALESCE(?, approval_id), retry_allowed = 0, updated_at = ?
					 WHERE run_id = ? AND tool_call_id = ?`,
				)
				.run(input.approvalId ?? null, now, input.runId, input.toolCallId);
			return this.getToolExecution(input.runId, input.toolCallId);
		});
	}

	/**
	 * Record an audit row for a nested programmatic tool call (e.g. `run_code` child call)
	 * directly in `tool_executions` with `result_message_id = NULL` so LLM `messages` stay compact.
	 */
	upsertNestedToolAudit(input: {
		id: string;
		sessionId: string;
		runId: string;
		toolCallId: string;
		toolName: string;
		argsHash: string;
		argsSummary?: unknown;
		replayPolicy: ReplayPolicy;
		status: ToolExecutionStatus;
		isError: boolean;
		durationMs?: number;
		errorSummary?: string;
	}): void {
		const now = this.now();
		const argsSummaryJson =
			input.argsSummary !== undefined ? JSON.stringify(this.redactor.value(input.argsSummary, 1_024, 6)) : null;
		const safeErr = input.errorSummary !== undefined ? this.redactor.text(input.errorSummary, 1_024) : null;
		const existing = this.getToolExecution(input.runId, input.toolCallId);
		if (!existing) {
			this.db
				.prepare(
					`INSERT INTO tool_executions
					 (id, session_id, run_id, tool_call_id, tool_name, args_hash, args_summary_json, replay_policy, status, attempt, is_error, duration_ms, error_summary, retry_allowed, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0, ?, ?)`,
				)
				.run(
					input.id,
					input.sessionId,
					input.runId,
					input.toolCallId,
					input.toolName,
					input.argsHash,
					argsSummaryJson,
					input.replayPolicy,
					input.status,
					input.isError ? 1 : 0,
					input.durationMs ?? null,
					safeErr,
					now,
					now,
				);
			return;
		}
		this.db
			.prepare(
				`UPDATE tool_executions
				 SET status = ?, is_error = ?, duration_ms = COALESCE(?, duration_ms), error_summary = ?, updated_at = ?
				 WHERE run_id = ? AND tool_call_id = ?`,
			)
			.run(
				input.status,
				input.isError ? 1 : 0,
				input.durationMs ?? null,
				safeErr,
				now,
				input.runId,
				input.toolCallId,
			);
	}

	/**
	 * Atomically append the canonical `toolResult` message, update `tool_executions` receipt,
	 * and link `pending_requests.result_message_id` (if approval-backed) in ONE short transaction.
	 */
	recordToolOutcomeAtomic(input: {
		id: string;
		sessionId: string;
		runId: string;
		toolCallId: string;
		toolName: string;
		argsHash: string;
		argsSummary?: unknown;
		replayPolicy: ReplayPolicy;
		status: ToolExecutionStatus;
		approvalId?: string;
		consumeApprovalOnBlock?: boolean;
		message: AgentMessage;
		authSource?: string;
		isError: boolean;
		durationMs?: number;
		errorSummary?: string;
		recoveryNote?: string;
	}): ToolExecutionRecord {
		return this.transaction(() => {
			const storedMsg = this.appendMessage(input.sessionId, input.message, input.runId, input.authSource);
			const now = this.now();
			const existing = this.getToolExecution(input.runId, input.toolCallId);
			const argsSummaryJson =
				input.argsSummary !== undefined ? JSON.stringify(this.redactor.value(input.argsSummary, 1_024, 6)) : null;
			const safeErr = input.errorSummary !== undefined ? this.redactor.text(input.errorSummary, 1_024) : null;
			const safeNote = input.recoveryNote !== undefined ? this.redactor.text(input.recoveryNote, 1_024) : null;
			if (!existing) {
				this.db
					.prepare(
						`INSERT INTO tool_executions
						 (id, session_id, run_id, tool_call_id, tool_name, args_hash, args_summary_json, replay_policy, status, attempt, is_error, duration_ms, approval_id, result_message_id, error_summary, recovery_note, retry_allowed, created_at, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
					)
					.run(
						input.id,
						input.sessionId,
						input.runId,
						input.toolCallId,
						input.toolName,
						input.argsHash,
						argsSummaryJson,
						input.replayPolicy,
						input.status,
						input.isError ? 1 : 0,
						input.durationMs ?? null,
						input.approvalId ?? null,
						storedMsg.id,
						safeErr,
						safeNote,
						now,
						now,
					);
			} else {
				this.db
					.prepare(
						`UPDATE tool_executions
						 SET status = ?, is_error = ?, duration_ms = COALESCE(?, duration_ms), approval_id = COALESCE(?, approval_id),
						     result_message_id = ?, error_summary = ?, recovery_note = COALESCE(?, recovery_note), retry_allowed = 0, updated_at = ?
						 WHERE run_id = ? AND tool_call_id = ?`,
					)
					.run(
						input.status,
						input.isError ? 1 : 0,
						input.durationMs ?? null,
						input.approvalId ?? null,
						storedMsg.id,
						safeErr,
						safeNote,
						now,
						input.runId,
						input.toolCallId,
					);
			}
			if (input.approvalId) {
				if (input.consumeApprovalOnBlock) {
					this.consumeBlockedApproval(input.approvalId, input.sessionId, input.runId);
				}
				this.setPendingResultMessageId(input.approvalId, storedMsg.id);
			}
			return this.getToolExecution(input.runId, input.toolCallId)!;
		});
	}

	markToolUnknown(runId: string, toolCallId: string, note: string): boolean {
		const info = this.db
			.prepare(
				"UPDATE tool_executions SET status = 'unknown', recovery_note = ?, retry_allowed = 0, updated_at = ? WHERE run_id = ? AND tool_call_id = ? AND status = 'intent'",
			)
			.run(this.redactor.text(note, 1_024), this.now(), runId, toolCallId);
		return info.changes > 0;
	}

	allowToolRetry(runId: string, toolCallId: string, note: string): boolean {
		const info = this.db
			.prepare(
				"UPDATE tool_executions SET status = 'intent', retry_allowed = 1, recovery_note = ?, updated_at = ? WHERE run_id = ? AND tool_call_id = ? AND status IN ('unknown', 'intent')",
			)
			.run(this.redactor.text(note, 1_024), this.now(), runId, toolCallId);
		return info.changes > 0;
	}

	getToolExecution(runId: string, toolCallId: string): ToolExecutionRecord | undefined {
		const row = this.db
			.prepare("SELECT * FROM tool_executions WHERE run_id = ? AND tool_call_id = ?")
			.get(runId, toolCallId) as Record<string, any> | undefined;
		return row ? mapToolExecution(row) : undefined;
	}

	listToolExecutions(sessionId: string, runId?: string): ToolExecutionRecord[] {
		const rows =
			runId !== undefined
				? (this.db
						.prepare(
							"SELECT * FROM tool_executions WHERE session_id = ? AND run_id = ? ORDER BY created_at ASC, id ASC",
						)
						.all(sessionId, runId) as Record<string, any>[])
				: (this.db
						.prepare("SELECT * FROM tool_executions WHERE session_id = ? ORDER BY created_at ASC, id ASC")
						.all(sessionId) as Record<string, any>[]);
		return rows.map(mapToolExecution);
	}

	listUnfinishedToolExecutions(sessionId: string, runId: string): ToolExecutionRecord[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM tool_executions WHERE session_id = ? AND run_id = ? AND status IN ('intent', 'unknown') ORDER BY created_at ASC, id ASC",
			)
			.all(sessionId, runId) as Record<string, any>[];
		return rows.map(mapToolExecution);
	}

	isReadOnly(): boolean {
		return this.readOnly;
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

	getEventById(eventId: number): RuntimeEvent | undefined {
		const row = this.db.prepare("SELECT * FROM events WHERE id = ? LIMIT 1").get(eventId) as
			| Record<string, any>
			| undefined;
		return row ? mapEvent(row) : undefined;
	}

	getRunPlan(sessionId: string, runId: string): ExecutionPlan | undefined {
		const row = this.db
			.prepare("SELECT * FROM run_plans WHERE session_id = ? AND run_id = ? LIMIT 1")
			.get(sessionId, runId) as Record<string, any> | undefined;
		if (!row) return undefined;
		const safeParseArray = <T>(raw: unknown): T[] => {
			try {
				const parsed = JSON.parse(String(raw ?? "[]"));
				return Array.isArray(parsed) ? (parsed as T[]) : [];
			} catch {
				return [];
			}
		};
		return {
			goal: String(row.goal),
			facts: safeParseArray<string>(row.facts_json),
			steps: safeParseArray<ExecutionPlanStep>(row.steps_json),
			openGaps: safeParseArray<string>(row.open_gaps_json),
			revision: Number(row.revision),
			updatedAt: Number(row.updated_at),
		};
	}

	upsertRunPlan(sessionId: string, runId: string, plan: ExecutionPlan): void {
		this.db
			.prepare(
				`INSERT INTO run_plans (run_id, session_id, goal, facts_json, steps_json, open_gaps_json, revision, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(run_id) DO UPDATE SET
				   goal = excluded.goal,
				   facts_json = excluded.facts_json,
				   steps_json = excluded.steps_json,
				   open_gaps_json = excluded.open_gaps_json,
				   revision = excluded.revision,
				   updated_at = excluded.updated_at`,
			)
			.run(
				runId,
				sessionId,
				this.redactor.text(plan.goal, 240),
				JSON.stringify(plan.facts.map((f) => this.redactor.text(f, 240))),
				JSON.stringify(
					plan.steps.map((s) => ({
						id: this.redactor.text(s.id, 32),
						title: this.redactor.text(s.title, 160),
						status: s.status,
						...(s.note !== undefined ? { note: this.redactor.text(s.note, 240) } : {}),
					})),
				),
				JSON.stringify(plan.openGaps.map((g) => this.redactor.text(g, 240))),
				plan.revision,
				plan.updatedAt,
			);
	}

	listUndeliveredChildEvents(filter: UndeliveredChildEventFilter = {}): RuntimeEvent[] {
		const clauses = ["s.parent_session_id IS NOT NULL"];
		const params: Array<string | number> = [];
		if (filter.parentSessionId !== undefined) {
			clauses.push("s.parent_session_id = ?");
			params.push(filter.parentSessionId);
		}
		if (filter.afterEventId !== undefined) {
			clauses.push("e.id > ?");
			params.push(filter.afterEventId);
		}
		if (filter.types && filter.types.length > 0) {
			const ph = filter.types.map(() => "?").join(", ");
			clauses.push(`e.type IN (${ph})`);
			params.push(...filter.types);
		}
		clauses.push(
			"NOT EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.parent_session_id AND r.source_event_id = e.id)",
		);
		clauses.push(
			"NOT EXISTS (SELECT 1 FROM run_source_events rse WHERE rse.session_id = s.parent_session_id AND rse.event_id = e.id)",
		);
		const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
		params.push(limit);
		const rows = this.db
			.prepare(
				`SELECT e.* FROM events e
				 INNER JOIN sessions s ON s.id = e.session_id
				 WHERE ${clauses.join(" AND ")}
				 ORDER BY e.id ASC
				 LIMIT ?`,
			)
			.all(...params) as Record<string, any>[];
		return rows.map(mapEvent);
	}
}
