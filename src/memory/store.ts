import type { DatabaseSync } from "node:sqlite";
import { slugifyMemoryName } from "./frontmatter.ts";
import { clipCodePoints, getEffectiveMemoryText, getEffectiveMemoryTitle } from "./text.ts";
import { buildSafeFtsQuery, tokenizeForIndex, uniqueQueryTokens } from "./tokenizer.ts";
import type {
	Bm25fSearchHit,
	MemoryCategory,
	MemoryConflictInfo,
	MemoryDeleteInput,
	MemoryDeleteResult,
	MemoryKind,
	MemoryOrderStamp,
	MemoryRecord,
	MemorySearchHit,
	MemoryStoreOptions,
	MemorySummaryItem,
	MemoryWriteInput,
	MemoryWriteResult,
	StructuredMemoryEntry,
	StructuredMemoryPointer,
	StructuredMemoryWriteInput,
} from "./types.ts";
import { inferCategoryFromLegacyRecord, StructuredMemoryVault, type StructuredUpsertResult } from "./vault.ts";

const MEMORY_SCHEMA_VERSION = 1;
const MAX_KEY_LENGTH = 80;
const MAX_TITLE_CHARS = 120;
const MAX_CONTENT_CHARS = 4_000;
const MAX_KEYWORDS_CHARS = 400;
const MAX_USER_QUOTE_CHARS = 240;
const MAX_SEARCH_CONTENT_CHARS = 600;
const MAX_SEARCH_LIMIT = 20;
const DEFAULT_SEARCH_LIMIT = 8;
const PARTIAL_COVERAGE_RATIO = 0.6;
const MIN_SIMILAR_OVERLAP = 2;

const KEY_RE = /^[a-z0-9][a-z0-9_./-]{0,79}$/;

const MEMORY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memory_schema_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
	key TEXT PRIMARY KEY,
	status TEXT NOT NULL CHECK (status IN ('active', 'deleted')),
	kind TEXT NOT NULL DEFAULT 'preference' CHECK (kind IN ('preference', 'fact')),
	title TEXT NOT NULL DEFAULT '',
	content TEXT NOT NULL DEFAULT '',
	keywords TEXT NOT NULL DEFAULT '',
	user_quote TEXT NOT NULL DEFAULT '',
	pinned INTEGER NOT NULL DEFAULT 0,
	version INTEGER NOT NULL DEFAULT 1,
	last_origin_message_id INTEGER,
	last_accept_event_id INTEGER,
	source_session_id TEXT,
	source_run_id TEXT,
	origin_message_id INTEGER,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memories_active ON memories(status, pinned DESC, updated_at DESC, key ASC);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
	key UNINDEXED,
	indexed_text,
	tokenize='unicode61'
);
`;

interface RawMemoryRow {
	key: string;
	status: "active" | "deleted";
	kind: MemoryKind;
	title: string;
	content: string;
	keywords: string;
	user_quote?: string;
	pinned: number;
	version: number;
	last_origin_message_id: number | null;
	last_accept_event_id?: number | null;
	source_session_id: string | null;
	source_run_id: string | null;
	origin_message_id: number | null;
	created_at: number;
	updated_at: number;
	deleted_at: number | null;
}

export function normalizeMemoryKey(raw: string): string | undefined {
	const key = raw.trim().toLowerCase().replace(/\\/g, "/");
	if (!key || key.length > MAX_KEY_LENGTH || key.includes("..") || !KEY_RE.test(key)) {
		return undefined;
	}
	return key;
}

function normalizeKeywords(raw: string | readonly string[] | undefined): string {
	if (!raw) return "";
	const list = Array.isArray(raw) ? raw : String(raw).split(/[,，\s]+/);
	const cleaned = Array.from(new Set(list.map((s) => String(s).trim()).filter(Boolean)));
	return cleaned.join(" ").slice(0, MAX_KEYWORDS_CHARS);
}

function mapActiveRecord(row: RawMemoryRow): MemoryRecord {
	return {
		key: row.key,
		kind: row.kind,
		title: getEffectiveMemoryTitle({ title: row.title, userQuote: row.user_quote }, 40),
		content: getEffectiveMemoryText({ content: row.content, userQuote: row.user_quote }),
		keywords: row.user_quote ? "" : row.keywords,
		...(row.user_quote ? { userQuote: row.user_quote } : {}),
		pinned: Boolean(row.pinned),
		version: Number(row.version),
		...(row.source_session_id ? { sourceSessionId: row.source_session_id } : {}),
		...(row.source_run_id ? { sourceRunId: row.source_run_id } : {}),
		...(row.origin_message_id !== null ? { originMessageId: Number(row.origin_message_id) } : {}),
		createdAt: Number(row.created_at),
		updatedAt: Number(row.updated_at),
	};
}

function toConflictInfo(row: RawMemoryRow): MemoryConflictInfo {
	return {
		key: row.key,
		status: row.status,
		version: Number(row.version),
		...(row.status === "active" && row.title
			? { title: getEffectiveMemoryTitle({ title: row.title, userQuote: row.user_quote }, 40) }
			: {}),
		...(row.last_origin_message_id !== null ? { lastOriginMessageId: Number(row.last_origin_message_id) } : {}),
		...(row.last_accept_event_id !== null && row.last_accept_event_id !== undefined
			? { lastAcceptEventId: Number(row.last_accept_event_id) }
			: {}),
	};
}

// Compare positions only within one sequence. Restoring needs strictly newer evidence,
// even in the same Run. A legacy row can have just the message position.
function staleMutation(row: RawMemoryRow, stamp: MemoryOrderStamp, action: "write" | "delete") {
	const restoring = action === "write" && row.status === "deleted";
	const useEvents = row.last_accept_event_id != null && stamp.acceptEventId !== undefined;
	const previous = useEvents ? row.last_accept_event_id : row.last_origin_message_id;
	const incoming = useEvents ? stamp.acceptEventId : stamp.originMessageId;
	if (previous == null && row.last_accept_event_id == null) return;
	if (incoming !== undefined && previous != null && (incoming > previous || (!restoring && incoming === previous)))
		return;
	// Allow the original administrative delete API to clear legacy rows without advancing their marker.
	if (
		action === "delete" &&
		stamp.acceptEventId === undefined &&
		stamp.originMessageId === undefined &&
		row.last_accept_event_id == null
	)
		return;
	return {
		ok: false,
		code: "STALE_SOURCE_ORDER",
		error: `Cannot establish a sufficiently recent user input for "${row.key}".`,
		current: toConflictInfo(row),
	} as const;
}

function advancePosition(previous: number | null | undefined, incoming: number | undefined) {
	return incoming === undefined ? (previous ?? null) : Math.max(previous ?? 0, incoming);
}

function isRedactedEmpty(text: string): boolean {
	const stripped = text.replace(/\[REDACTED\]/g, "").replace(/[:=\s"'`,;()_-]/g, "");
	return stripped.length === 0;
}

export class MemoryStore {
	private readonly db: DatabaseSync;
	private readonly readOnly: boolean;
	private readonly now: () => number;
	private readonly redactText: (text: string, maxChars?: number) => string;
	private readonly vault?: StructuredMemoryVault;
	private txDepth = 0;

	constructor(db: DatabaseSync, options: MemoryStoreOptions = {}) {
		this.db = db;
		this.readOnly = options.readOnly === true;
		this.now = options.now ?? Date.now;
		this.redactText =
			options.redactText ??
			((text, maxChars) => (maxChars !== undefined && text.length > maxChars ? text.slice(0, maxChars) : text));
		if (!this.readOnly) {
			this.migrate();
		}
		if (options.memoryDir) {
			this.vault = new StructuredMemoryVault({
				memoryDir: options.memoryDir,
				readOnly: this.readOnly,
				now: this.now,
				redactText: this.redactText,
			});
			if (!this.readOnly) {
				this.vault.migrateFromLegacyRecords(this.listActive());
			}
		}
	}

	getVault(): StructuredMemoryVault | undefined {
		return this.vault;
	}

	hasStructuredVault(): boolean {
		return this.vault !== undefined;
	}

	readStructuredMemory(pathOrKey: string): StructuredMemoryEntry | undefined {
		return this.vault?.readByPathOrKey(pathOrKey);
	}

	listStructured(options?: {
		category?: MemoryCategory;
		includeDeprecated?: boolean;
		limit?: number;
	}): StructuredMemoryEntry[] {
		return this.vault ? this.vault.listEntries(options) : [];
	}

	searchBm25f(
		query: string,
		options?: { category?: MemoryCategory; limit?: number; minScore?: number; skipFillers?: boolean },
	): Bm25fSearchHit[] {
		return this.vault ? this.vault.searchBm25f(query, options) : [];
	}

	recallPointers(
		query: string,
		options?: { category?: MemoryCategory; limit?: number; skipFillers?: boolean },
	): StructuredMemoryPointer[] {
		return this.vault ? this.vault.recallPointers(query, options) : [];
	}

	upsertStructured(input: StructuredMemoryWriteInput): StructuredUpsertResult {
		if (!this.vault) {
			return { ok: false, code: "INVALID_INPUT", error: "Structured memory vault is not configured." };
		}
		return this.vault.upsertEntry(input);
	}

	deprecateStructured(pathOrKey: string, supersededBy?: string): StructuredMemoryEntry | undefined {
		return this.vault?.deprecateEntry(pathOrKey, supersededBy);
	}

	private hasTable(): boolean {
		const row = this.db
			.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'memories' LIMIT 1")
			.get() as { ok: number } | undefined;
		return Boolean(row);
	}

	private transaction<T>(fn: () => T): T {
		if (this.readOnly) throw new Error("MemoryStore is read-only.");
		if (this.txDepth > 0) {
			const sp = `mem_sp_${this.txDepth}`;
			this.txDepth++;
			this.db.exec(`SAVEPOINT ${sp};`);
			try {
				const out = fn();
				this.db.exec(`RELEASE SAVEPOINT ${sp};`);
				return out;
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
			const out = fn();
			this.db.exec("COMMIT;");
			return out;
		} catch (err) {
			this.db.exec("ROLLBACK;");
			throw err;
		} finally {
			this.txDepth--;
		}
	}

	private migrate(): void {
		this.transaction(() => {
			this.db.exec(MEMORY_SCHEMA_SQL);
			// Safe idempotent in-place column additions for pre-existing v1 DBs.
			const cols = this.db.prepare("PRAGMA table_info(memories)").all() as Array<{ name: string }>;
			if (!cols.some((c) => c.name === "user_quote")) {
				this.db.exec("ALTER TABLE memories ADD COLUMN user_quote TEXT NOT NULL DEFAULT ''");
			}
			if (!cols.some((c) => c.name === "last_accept_event_id")) {
				this.db.exec("ALTER TABLE memories ADD COLUMN last_accept_event_id INTEGER");
			}
			const row = this.db.prepare("SELECT value FROM memory_schema_meta WHERE key = 'schema_version'").get() as
				| { value: string }
				| undefined;
			if (!row) {
				this.db
					.prepare("INSERT INTO memory_schema_meta (key, value) VALUES ('schema_version', ?)")
					.run(String(MEMORY_SCHEMA_VERSION));
			} else {
				const version = Number(row.value);
				if (version !== MEMORY_SCHEMA_VERSION) {
					throw new Error(`Unsupported memory schema version ${row.value} (expected: ${MEMORY_SCHEMA_VERSION}).`);
				}
			}
			// One-time rebuild so legacy poisoned FTS entries (model-generated titles/keywords/hints) are purged.
			const ftsFlag = this.db.prepare("SELECT value FROM memory_schema_meta WHERE key = 'fts_grounded_v2'").get() as
				| { value: string }
				| undefined;
			if (!ftsFlag) {
				this.db.exec("DELETE FROM memories_fts");
				const activeRows = this.db
					.prepare("SELECT key, content, user_quote FROM memories WHERE status = 'active'")
					.all() as unknown as Array<Pick<RawMemoryRow, "key" | "content" | "user_quote">>;
				for (const r of activeRows) {
					this.syncFtsIndex(r.key, getEffectiveMemoryText({ content: r.content, userQuote: r.user_quote }));
				}
				this.db
					.prepare(
						"INSERT INTO memory_schema_meta (key, value) VALUES ('fts_grounded_v2', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
					)
					.run();
			}
		});
	}

	private getRawRow(key: string): RawMemoryRow | undefined {
		if (!this.hasTable()) return undefined;
		return this.db.prepare("SELECT * FROM memories WHERE key = ? LIMIT 1").get(key) as RawMemoryRow | undefined;
	}

	getByKey(rawKey: string): MemoryRecord | undefined {
		const key = normalizeMemoryKey(rawKey);
		if (!key) return undefined;
		const row = this.getRawRow(key);
		if (!row || row.status !== "active") return undefined;
		return mapActiveRecord(row);
	}

	/** Minimal status/version probe (never exposes deleted plaintext). */
	getKeyState(rawKey: string): { status: "active" | "deleted"; version: number } | undefined {
		const key = normalizeMemoryKey(rawKey);
		if (!key) return undefined;
		const row = this.getRawRow(key);
		if (!row) return undefined;
		return { status: row.status, version: Number(row.version) };
	}

	listActive(options?: { kind?: MemoryKind; limit?: number }): MemoryRecord[] {
		if (!this.hasTable()) return [];
		const clauses = ["status = 'active'"];
		const params: Array<string | number> = [];
		if (options?.kind) {
			clauses.push("kind = ?");
			params.push(options.kind);
		}
		let sql = `SELECT * FROM memories WHERE ${clauses.join(" AND ")} ORDER BY pinned DESC, updated_at DESC, key ASC`;
		if (options?.limit !== undefined && Number.isSafeInteger(options.limit) && options.limit > 0) {
			sql += " LIMIT ?";
			params.push(Math.min(500, options.limit));
		}
		const rows = this.db.prepare(sql).all(...params) as unknown as RawMemoryRow[];
		return rows.map(mapActiveRecord);
	}

	private syncFtsIndex(key: string, text: string): void {
		this.db.prepare("DELETE FROM memories_fts WHERE key = ?").run(key);
		const safeText = text ? this.redactText(text, MAX_CONTENT_CHARS).replace(/\[REDACTED\]/g, "") : "";
		const indexed = tokenizeForIndex(safeText);
		if (indexed) {
			this.db.prepare("INSERT INTO memories_fts (key, indexed_text) VALUES (?, ?)").run(key, indexed);
		}
	}

	private findSimilarActive(excludeKey: string, text: string): MemorySummaryItem[] {
		const q = buildSafeFtsQuery(text.slice(0, 200));
		if (!q.orMatch || q.tokens.length < 2) return [];
		const rows = this.db
			.prepare(
				`SELECT m.*, bm25(memories_fts) AS rank
				 FROM memories_fts f
				 JOIN memories m ON m.key = f.key
				 WHERE memories_fts MATCH ? AND m.status = 'active' AND m.key != ?
				 ORDER BY rank ASC, m.updated_at DESC
				 LIMIT 12`,
			)
			.all(q.orMatch, excludeKey) as unknown as Array<RawMemoryRow & { rank: number }>;

		const scored: Array<{ item: MemorySummaryItem; overlap: number; rank: number }> = [];
		for (const row of rows) {
			const effective = getEffectiveMemoryText({ content: row.content, userQuote: row.user_quote });
			const tokenSet = new Set(uniqueQueryTokens(effective));
			let overlap = 0;
			for (const tok of q.tokens) {
				if (tokenSet.has(tok)) overlap++;
			}
			if (overlap < MIN_SIMILAR_OVERLAP) continue;
			scored.push({
				overlap,
				rank: Number(row.rank),
				item: {
					key: row.key,
					kind: row.kind,
					title: getEffectiveMemoryTitle({ title: row.title, userQuote: row.user_quote }, 40),
					pinned: Boolean(row.pinned),
					version: Number(row.version),
					preview: clipCodePoints(effective, 100).text,
					updatedAt: Number(row.updated_at),
				},
			});
		}
		scored.sort((a, b) => b.overlap - a.overlap || a.rank - b.rank);
		return scored.slice(0, 3).map((s) => s.item);
	}

	upsert(input: MemoryWriteInput, authority: MemoryOrderStamp): MemoryWriteResult {
		if (this.readOnly) throw new Error("MemoryStore is read-only.");
		const key = normalizeMemoryKey(input.key);
		if (!key) {
			return {
				ok: false,
				code: "INVALID_KEY",
				error: `Invalid memory key "${this.redactText(input.key, MAX_KEY_LENGTH)}". Use 1-80 lowercase letters/digits with '/', '_', '-', or '.' (no '..').`,
			};
		}
		if (this.redactText(key, MAX_KEY_LENGTH) !== key) {
			return {
				ok: false,
				code: "EMPTY_SECRET_REJECTED",
				error: "Refused to use credential/secret-like text as a memory key.",
			};
		}
		const rawTitle = input.title.trim();
		const rawContent = input.content.trim();
		if (!rawTitle || !rawContent) {
			return {
				ok: false,
				code: "INVALID_INPUT",
				error: "Both title and content must be non-empty.",
			};
		}
		if (
			input.expectedVersion !== undefined &&
			(!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
		) {
			return {
				ok: false,
				code: "INVALID_INPUT",
				error: "expectedVersion must be a non-negative integer.",
			};
		}

		const rawKeywords = normalizeKeywords(input.keywords);
		const rawUserQuote = (input.userQuote ?? "").replace(/\s+/g, " ").trim();
		const safeTitle = this.redactText(rawTitle, MAX_TITLE_CHARS).trim();
		const safeContent = this.redactText(rawContent, MAX_CONTENT_CHARS).trim();
		const rawRedactedKeywords = this.redactText(rawKeywords, MAX_KEYWORDS_CHARS).trim();
		const safeKeywords =
			rawRedactedKeywords !== rawKeywords
				? rawRedactedKeywords
						.replace(/\[REDACTED\]/g, "")
						.replace(/\s+/g, " ")
						.trim()
				: rawRedactedKeywords;
		const safeUserQuote = this.redactText(rawUserQuote, MAX_USER_QUOTE_CHARS).trim();
		const redacted =
			safeTitle !== rawTitle ||
			safeContent !== rawContent ||
			rawRedactedKeywords !== rawKeywords ||
			safeUserQuote !== rawUserQuote;
		if (
			(safeContent !== rawContent && isRedactedEmpty(safeContent)) ||
			(safeTitle !== rawTitle && isRedactedEmpty(safeTitle))
		) {
			return {
				ok: false,
				code: "EMPTY_SECRET_REJECTED",
				error: "Refused to store memory containing only redacted secret/credential material.",
			};
		}

		const kind: MemoryKind = input.kind === "fact" ? "fact" : "preference";
		const pinned = input.pinned !== undefined ? input.pinned : kind === "preference";
		const ts = this.now();

		return this.transaction(() => {
			const existing = this.getRawRow(key);
			if (input.expectedVersion !== undefined) {
				const currentVersion = existing ? Number(existing.version) : 0;
				if (currentVersion !== input.expectedVersion) {
					return {
						ok: false,
						code: "VERSION_CONFLICT",
						error: `Memory "${key}" version conflict: expected v${input.expectedVersion}, current is v${currentVersion} (${existing?.status ?? "absent"}). Read current state before retrying.`,
						...(existing ? { current: toConflictInfo(existing) } : {}),
					};
				}
			}

			const stale = existing && staleMutation(existing, authority, "write");
			if (stale) return stale;

			const action: "created" | "updated" | "restored" = !existing
				? "created"
				: existing.status === "deleted"
					? "restored"
					: "updated";
			const nextVersion = existing ? Number(existing.version) + 1 : 1;
			const nextLastOrigin = advancePosition(existing?.last_origin_message_id, authority.originMessageId);
			const nextLastAccept = advancePosition(existing?.last_accept_event_id, authority.acceptEventId);
			const createdAt = existing ? Number(existing.created_at) : ts;
			const indexText = getEffectiveMemoryText({ content: safeContent, userQuote: safeUserQuote });

			// Look for similar active topics when introducing a new/restored key so rewording can consolidate.
			const similarExisting = action !== "updated" ? this.findSimilarActive(key, indexText) : [];

			this.db
				.prepare(
					`INSERT INTO memories (
						key, status, kind, title, content, keywords, user_quote, pinned, version,
						last_origin_message_id, last_accept_event_id, source_session_id, source_run_id, origin_message_id,
						created_at, updated_at, deleted_at
					) VALUES (?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
					ON CONFLICT(key) DO UPDATE SET
						status = 'active',
						kind = excluded.kind,
						title = excluded.title,
						content = excluded.content,
						keywords = excluded.keywords,
						user_quote = excluded.user_quote,
						pinned = excluded.pinned,
						version = excluded.version,
						last_origin_message_id = excluded.last_origin_message_id,
						last_accept_event_id = excluded.last_accept_event_id,
						source_session_id = excluded.source_session_id,
						source_run_id = excluded.source_run_id,
						origin_message_id = excluded.origin_message_id,
						updated_at = excluded.updated_at,
						deleted_at = NULL`,
				)
				.run(
					key,
					kind,
					safeTitle,
					safeContent,
					safeKeywords,
					safeUserQuote,
					pinned ? 1 : 0,
					nextVersion,
					nextLastOrigin,
					nextLastAccept,
					authority.sourceSessionId ?? null,
					authority.sourceRunId ?? null,
					authority.originMessageId ?? null,
					createdAt,
					ts,
				);

			this.syncFtsIndex(key, indexText);

			const saved = this.getRawRow(key)!;
			const mapped = mapActiveRecord(saved);
			if (this.vault) {
				const kwList = mapped.keywords
					? mapped.keywords
							.split(/[,，\s]+/)
							.map((s) => s.trim())
							.filter(Boolean)
					: [];
				this.vault.upsertEntry({
					category: inferCategoryFromLegacyRecord(mapped),
					key: mapped.key,
					slug: slugifyMemoryName(mapped.key.replace(/\//g, "-")),
					title: mapped.title,
					body: mapped.content,
					keywords: kwList,
					aliases: [mapped.key],
					source: mapped.sourceSessionId
						? `user_direct:${mapped.sourceSessionId}${mapped.sourceRunId ? `:${mapped.sourceRunId}` : ""}`
						: "user_direct",
					status: "active",
					verifiedAt: new Date(mapped.updatedAt).toISOString(),
					pinned: mapped.pinned,
					version: mapped.version,
				});
			}
			return {
				ok: true,
				action,
				record: mapped,
				redacted,
				...(similarExisting.length > 0 ? { similarExisting } : {}),
			};
		});
	}

	/**
	 * Delete a memory key: clears ALL readable content (`title`, `content`, `keywords`)
	 * and removes its FTS index entry, retaining only the minimal version/order marker
	 * so stale/replayed writes cannot resurrect it. Explicit newer user writes may restore it.
	 */
	delete(input: MemoryDeleteInput, authority: MemoryOrderStamp): MemoryDeleteResult {
		if (this.readOnly) throw new Error("MemoryStore is read-only.");
		const key = normalizeMemoryKey(input.key);
		if (!key) {
			return {
				ok: false,
				code: "INVALID_KEY",
				error: `Invalid memory key "${this.redactText(input.key, MAX_KEY_LENGTH)}".`,
			};
		}
		if (
			input.expectedVersion !== undefined &&
			(!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
		) {
			return {
				ok: false,
				code: "VERSION_CONFLICT",
				error: "expectedVersion must be a non-negative integer.",
			};
		}

		const ts = this.now();
		return this.transaction(() => {
			const existing = this.getRawRow(key);
			if (input.expectedVersion !== undefined) {
				const currentVersion = existing ? Number(existing.version) : 0;
				if (currentVersion !== input.expectedVersion) {
					return {
						ok: false,
						code: "VERSION_CONFLICT",
						error: `Memory "${key}" version conflict: expected v${input.expectedVersion}, current is v${currentVersion} (${existing?.status ?? "absent"}).`,
						...(existing ? { current: toConflictInfo(existing) } : {}),
					};
				}
			}

			if (!existing) {
				return { ok: true, status: "not_found", key };
			}

			const stale = staleMutation(existing, authority, "delete");
			if (stale) return stale;

			const nextVersion = Number(existing.version) + 1;
			const nextLastOrigin = advancePosition(existing?.last_origin_message_id, authority.originMessageId);
			const nextLastAccept = advancePosition(existing?.last_accept_event_id, authority.acceptEventId);
			if (existing.status === "deleted") {
				// A repeated direct delete also fences requests accepted since the first delete.
				this.db
					.prepare("UPDATE memories SET last_origin_message_id = ?, last_accept_event_id = ? WHERE key = ?")
					.run(nextLastOrigin, nextLastAccept, key);
				return { ok: true, status: "already_deleted", key, version: existing.version };
			}

			this.db
				.prepare(
					`UPDATE memories
					 SET status = 'deleted',
					     kind = 'preference',
					     title = '',
					     content = '',
					     keywords = '',
					     user_quote = '',
					     pinned = 0,
					     version = ?,
					     last_origin_message_id = ?,
					     last_accept_event_id = ?,
					     source_session_id = ?,
					     source_run_id = ?,
					     origin_message_id = ?,
					     updated_at = ?,
					     deleted_at = ?
					 WHERE key = ?`,
				)
				.run(
					nextVersion,
					nextLastOrigin,
					nextLastAccept,
					authority.sourceSessionId ?? null,
					authority.sourceRunId ?? null,
					authority.originMessageId ?? null,
					ts,
					ts,
					key,
				);
			this.db.prepare("DELETE FROM memories_fts WHERE key = ?").run(key);
			this.vault?.deleteByKey(key);
			return { ok: true, status: "deleted", key, version: nextVersion };
		});
	}

	/**
	 * Search active memories with safe FTS5 queries (no raw MATCH injection).
	 * Strategy: full-term AND match first; if empty and query has >= 2 distinct tokens,
	 * falls back to OR candidates filtered by a strict >=60% token coverage gate.
	 */
	search(rawQuery: string, options?: { kind?: MemoryKind; limit?: number }): MemorySearchHit[] {
		if (!this.hasTable()) return [];
		const q = buildSafeFtsQuery(rawQuery);
		if (q.tokens.length === 0) return [];
		const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(options?.limit ?? DEFAULT_SEARCH_LIMIT)));
		const kindFilter = options?.kind ? " AND m.kind = ?" : "";
		const kindParams = options?.kind ? [options.kind] : [];

		const andRows = this.db
			.prepare(
				`SELECT m.*, bm25(memories_fts) AS rank
				 FROM memories_fts f
				 JOIN memories m ON m.key = f.key
				 WHERE memories_fts MATCH ? AND m.status = 'active'${kindFilter}
				 ORDER BY rank ASC, m.pinned DESC, m.updated_at DESC
				 LIMIT ?`,
			)
			.all(q.andMatch, ...kindParams, Math.max(limit * 3, 24)) as unknown as Array<RawMemoryRow & { rank: number }>;

		// Re-verify every candidate strictly against authoritative content so stale/poisoned FTS rows
		// (even on un-migrated readOnly DBs) never surface hits from model-generated metadata.
		const verifiedAnd = andRows.filter((row) => {
			const effective = getEffectiveMemoryText({ content: row.content, userQuote: row.user_quote });
			const tokenSet = new Set(uniqueQueryTokens(effective));
			return q.tokens.every((tok) => tokenSet.has(tok));
		});
		if (verifiedAnd.length > 0 || q.tokens.length < 2) {
			return verifiedAnd.slice(0, limit).map((row) => toSearchHit(row, "all"));
		}

		// High-coverage partial fallback only for multi-token queries (never pads with unrelated hits).
		const minCoverage = Math.max(2, Math.ceil(q.tokens.length * PARTIAL_COVERAGE_RATIO));
		const candidateLimit = Math.max(limit * 3, 24);
		const orRows = this.db
			.prepare(
				`SELECT m.*, bm25(memories_fts) AS rank
				 FROM memories_fts f
				 JOIN memories m ON m.key = f.key
				 WHERE memories_fts MATCH ? AND m.status = 'active'${kindFilter}
				 ORDER BY rank ASC, m.pinned DESC, m.updated_at DESC
				 LIMIT ?`,
			)
			.all(q.orMatch, ...kindParams, candidateLimit) as unknown as Array<RawMemoryRow & { rank: number }>;

		const filtered: Array<{ row: RawMemoryRow; coverage: number; rank: number }> = [];
		for (const row of orRows) {
			const effective = getEffectiveMemoryText({ content: row.content, userQuote: row.user_quote });
			const tokenSet = new Set(uniqueQueryTokens(effective));
			let coverage = 0;
			for (const tok of q.tokens) {
				if (tokenSet.has(tok)) coverage++;
			}
			if (coverage >= minCoverage) {
				filtered.push({ row, coverage, rank: Number(row.rank) });
			}
		}
		filtered.sort((a, b) => b.coverage - a.coverage || a.rank - b.rank);
		return filtered.slice(0, limit).map((f) => toSearchHit(f.row, "partial"));
	}
}

function toSearchHit(row: RawMemoryRow, matchMode: "all" | "partial"): MemorySearchHit {
	// Prefer verbatim user_quote on legacy rows so ungrounded model prose is never returned as an effective rule.
	const authoritativeContent = getEffectiveMemoryText({ content: row.content, userQuote: row.user_quote });
	const authoritativeTitle = getEffectiveMemoryTitle({ title: row.title, userQuote: row.user_quote }, 40);
	const sliced = clipCodePoints(authoritativeContent, MAX_SEARCH_CONTENT_CHARS);
	return {
		key: row.key,
		kind: row.kind,
		title: authoritativeTitle,
		content: sliced.text,
		keywords: row.user_quote ? "" : row.keywords,
		...(row.user_quote ? { userQuote: row.user_quote } : {}),
		pinned: Boolean(row.pinned),
		version: Number(row.version),
		truncated: sliced.truncated,
		updatedAt: Number(row.updated_at),
		matchMode,
	};
}
