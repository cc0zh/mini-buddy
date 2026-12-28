export type MemoryKind = "preference" | "fact";
export type MemoryStatus = "active" | "deleted";
export type MemoryEvidenceSourceKind = "prompt" | "steer" | "answer";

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
}

export interface MemoryToolOptions {
	store: import("./store.ts").MemoryStore;
	getWriteAuthority: (execCtx: { sessionId: string; runId: string; toolCallId: string }) => MemoryWriteAuthority;
	maxSearchLimit?: number;
}
