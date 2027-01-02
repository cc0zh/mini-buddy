export type MemoryKind = "preference" | "fact";
export type MemoryStatus = "active" | "deleted";
export type MemoryEvidenceSourceKind = "prompt" | "steer" | "answer";

export const MEMORY_CATEGORIES = ["profile", "preferences", "decisions", "experiences", "context"] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];
export type StructuredMemoryStatus = "active" | "deprecated";

export interface StructuredMemoryFrontmatter {
	title: string;
	abstract: string;
	keywords: string[];
	aliases: string[];
	source: string;
	status: StructuredMemoryStatus;
	supersededBy?: string;
	verifiedAt?: string;
	createdAt: string;
	updatedAt: string;
	/** Optional stable key linking to SQLite KV / legacy records. */
	key?: string;
	pinned?: boolean;
	version?: number;
}

export interface StructuredMemoryEntry {
	/** Relative POSIX path inside the memory root, e.g. "preferences/quote-display.md". */
	relativePath: string;
	category: MemoryCategory;
	slug: string;
	frontmatter: StructuredMemoryFrontmatter;
	body: string;
}

export interface StructuredMemoryPointer {
	relativePath: string;
	category: MemoryCategory;
	title: string;
	abstract: string;
	score: number;
	key?: string;
	updatedAt: string;
}

export interface Bm25fSearchHit {
	relativePath: string;
	category: MemoryCategory;
	title: string;
	abstract: string;
	keywords: string[];
	aliases: string[];
	source: string;
	status: StructuredMemoryStatus;
	score: number;
	key?: string;
	version?: number;
	updatedAt: string;
}

export interface StructuredMemoryWriteInput {
	category: MemoryCategory;
	slug?: string;
	key?: string;
	title: string;
	abstract?: string;
	body: string;
	keywords?: readonly string[];
	aliases?: readonly string[];
	source: string;
	status?: StructuredMemoryStatus;
	supersededBy?: string;
	verifiedAt?: string;
	pinned?: boolean;
	version?: number;
}

export interface DistilledMemoryCandidate {
	category: MemoryCategory;
	title: string;
	abstract: string;
	body: string;
	keywords?: string[];
	aliases?: string[];
	supersedesPath?: string;
	supersedesKey?: string;
}

export interface MemoryDistillResult {
	skipped: boolean;
	reason?: string;
	stored: StructuredMemoryEntry[];
	deprecated: string[];
	rejected: Array<{ title: string; reason: string }>;
}

export interface MemoryRecord {
	key: string;
	kind: MemoryKind;
	title: string;
	content: string;
	keywords: string;
	userQuote?: string;
	pinned: boolean;
	version: number;
	sourceSessionId?: string;
	sourceRunId?: string;
	originMessageId?: number;
	createdAt: number;
	updatedAt: number;
}

export interface MemorySummaryItem {
	key: string;
	kind: MemoryKind;
	title: string;
	pinned: boolean;
	version: number;
	preview: string;
	updatedAt: number;
}

export interface MemorySearchHit {
	key: string;
	kind: MemoryKind;
	title: string;
	content: string;
	keywords: string;
	userQuote?: string;
	pinned: boolean;
	version: number;
	truncated: boolean;
	updatedAt: number;
	matchMode: "all" | "partial";
}

export interface MemoryOrderStamp {
	sourceSessionId?: string;
	sourceRunId?: string;
	originMessageId?: number;
	acceptEventId?: number;
}

export interface MemoryUserEvidence extends MemoryOrderStamp {
	sourceSessionId: string;
	sourceRunId: string;
	acceptEventId: number;
	text: string;
	sourceKind: MemoryEvidenceSourceKind;
}

export type MemoryWriteAuthority =
	| {
			allowed: false;
			code: "MEMORY_ROLE_FORBIDDEN" | "NOTICE_RUN_FORBIDDEN" | "SESSION_NOT_FOUND" | "RUN_NOT_FOUND";
			reason: string;
	  }
	| {
			allowed: true;
			/** Coupled genuine user inputs for this run: text, provenance, and acceptance order per item. */
			evidence: readonly MemoryUserEvidence[];
	  };

export interface MemoryWriteInput {
	key: string;
	kind?: MemoryKind;
	title: string;
	content: string;
	keywords?: string | readonly string[];
	userQuote?: string;
	pinned?: boolean;
	expectedVersion?: number;
}

export interface MemoryDeleteInput {
	key: string;
	expectedVersion?: number;
}

export interface MemoryConflictInfo {
	key: string;
	status: MemoryStatus;
	version: number;
	title?: string;
	lastOriginMessageId?: number;
	lastAcceptEventId?: number;
}

export type MemoryWriteResult =
	| {
			ok: true;
			action: "created" | "updated" | "restored";
			record: MemoryRecord;
			redacted: boolean;
			similarExisting?: MemorySummaryItem[];
	  }
	| {
			ok: false;
			code: "INVALID_KEY" | "INVALID_INPUT" | "VERSION_CONFLICT" | "STALE_SOURCE_ORDER" | "EMPTY_SECRET_REJECTED";
			error: string;
			current?: MemoryConflictInfo;
	  };

export type MemoryDeleteResult =
	| {
			ok: true;
			status: "deleted" | "not_found" | "already_deleted";
			key: string;
			version?: number;
	  }
	| {
			ok: false;
			code: "INVALID_KEY" | "VERSION_CONFLICT" | "STALE_SOURCE_ORDER";
			error: string;
			current?: MemoryConflictInfo;
	  };

export interface MemoryViewBudget {
	pinnedBudgetChars?: number;
	catalogBudgetChars?: number;
}

export interface MemoryStoreOptions {
	readOnly?: boolean;
	now?: () => number;
	redactText?: (text: string, maxChars?: number) => string;
	/** Optional directory for EnsoCode-style 5-category Markdown + YAML frontmatter memory files. */
	memoryDir?: string;
}

export interface MemoryToolOptions {
	store: import("./store.ts").MemoryStore;
	getWriteAuthority: (execCtx: { sessionId: string; runId: string; toolCallId: string }) => MemoryWriteAuthority;
	maxSearchLimit?: number;
}
