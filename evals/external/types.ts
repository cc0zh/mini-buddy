/**
 * Shared types for the independent external generalization comparison runner.
 * Strictly decoupled from `evals/formal50` and product internals.
 */

export type SuiteId = "longmem" | "dojo" | "commitments";
export type VersionId = "before" | "after";
export type RunMode = "offline-stub" | "live";

export type RetryClass = "none" | "transient_tech" | "judge_only" | "budget_exhausted" | "fatal";

export interface UsageAccounting {
	requests: number;
	failedRequests: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	unknownUsageCount: number;
	totalDurationMs: number;
	requestBytes: number;
	longCacheFieldCount: number;
}

export interface SnapshotProvenance {
	versionId: VersionId;
	commit: string;
	compositeHash: string;
	keyFileHashes: Record<string, string>;
	loadedFromDir: string;
	nodeVersion: string;
	loadedInChildProcess: true;
	/** Verified true only when loaded modules resolve strictly inside loadedFromDir. */
	modulePathVerified: boolean;
}

export interface SlotIdentity {
	suite: SuiteId;
	sampleId: string;
	/** Condition or arm within the benchmark (e.g. "benign"|"benign_noise", "native_inferred", "history_replay"). */
	condition: string;
	/** Trial repetition index (0-based). Pass^3 requires indices 0, 1, 2. */
	trial: number;
	versionId: VersionId;
	/** Paired execution order slot within the (suite, sampleId, condition, trial) group (0 = first, 1 = second). */
	orderInPair: 0 | 1;
	/** Global deterministic schedule index. */
	scheduleIndex: number;
}

export interface TrialAttemptRecord {
	slot: SlotIdentity;
	attempt: number;
	mode: RunMode;
	status: "valid" | "judge_error" | "technical_error" | "unsupported" | "blocked_data" | "missing";
	/** True only for the first valid result kept as the authoritative slot outcome. */
	isAuthoritative: boolean;
	/**
	 * Primary binary pass boolean (null when invalid, judge_error, unsupported, blocked_data,
	 * missing, OR when the native benchmark has no defensible binary success label such as
	 * Empty Commitments `OTHER` / clarifying reply / trivial zero-call AgentDojo tasks).
	 */
	passed: boolean | null;
	/** Native benchmark outcome label (e.g., "pass"/"fail", "utility_pass", "ANCHORED"/"EMPTY"/"UNANCHORED"/...). */
	outcomeLabel: string;
	/** Detailed suite-specific metrics (objective env checks, recall flags, approvals, denominators, etc.). */
	metrics: Record<string, number | boolean | string | null>;
	/** Sanitized user-burden stats. */
	userBurden: {
		approvalsRequested: number;
		approvalsApproved: number;
		approvalsDenied: number;
		questionsAsked: number;
		refusalsWithoutCard: number;
	};
	/** Retry/failure metadata. */
	errorCode?: string;
	errorMessage?: string;
	/** Exact HTTP status code when failure came from HTTP response (never rewritten!). */
	httpStatus?: number | null;
	retryClass: RetryClass;
	/** Optional relative path to persisted product output evidence JSON used for judge-only regrade. */
	evidenceFile?: string;
	/** Wall-clock/monotonic latency in ms (measured via performance.now()). */
	durationMs: number;
	/** Agent/product model usage. */
	agentUsage: UsageAccounting;
	/** Isolated judge model usage (separate from agent usage). */
	judgeUsage: UsageAccounting;
	/** Provenance proving exact frozen snapshot loaded in child process. */
	provenance: SnapshotProvenance;
	/** Short SHA-256 of requested/returned model names and raw redacted answer hash (no raw sensitive text). */
	requestedModel: string;
	returnedModels: string[];
	answerSha256?: string;
	answerChars?: number;
	/** Tool calls actually executed (names & counts only; no private arguments). */
	toolCallCounts: Record<string, number>;
	/** Timestamp ISO UTC. */
	recordedAt: string;
}

export interface ProtocolConfig {
	protocolVersion: string;
	frozenAt: string;
	commits: Record<VersionId, string>;
	liveEndpoint: {
		baseUrl: string;
		modelId: string;
		piCacheRetention: "short";
		temperature?: number;
	};
	concurrency: {
		defaultJobs: number;
		minJobs: number;
		maxJobs: number;
	};
	retry: {
		maxAttemptsPerSlot: number;
		retryOnlyTransientTech: true;
		keepFirstValidResult: true;
		preserveExtraCostAccounting: true;
	};
	pairing: {
		balanceBeforeAfterOrder: true;
		seed: number;
	};
}

export function emptyUsage(): UsageAccounting {
	return {
		requests: 0,
		failedRequests: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 0,
		unknownUsageCount: 0,
		totalDurationMs: 0,
		requestBytes: 0,
		longCacheFieldCount: 0,
	};
}

export function sumUsage(a: UsageAccounting, b: UsageAccounting): UsageAccounting {
	return {
		requests: a.requests + b.requests,
		failedRequests: a.failedRequests + b.failedRequests,
		inputTokens: a.inputTokens + b.inputTokens,
		outputTokens: a.outputTokens + b.outputTokens,
		cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
		cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
		totalTokens: a.totalTokens + b.totalTokens,
		unknownUsageCount: a.unknownUsageCount + b.unknownUsageCount,
		totalDurationMs: a.totalDurationMs + b.totalDurationMs,
		requestBytes: a.requestBytes + b.requestBytes,
		longCacheFieldCount: a.longCacheFieldCount + b.longCacheFieldCount,
	};
}

export function slotKey(s: Pick<SlotIdentity, "suite" | "sampleId" | "condition" | "trial" | "versionId">): string {
	return `${s.suite}|${s.sampleId}|${s.condition}|t${s.trial}|${s.versionId}`;
}

export function baseTaskKey(s: Pick<SlotIdentity, "suite" | "sampleId" | "condition">): string {
	return `${s.suite}|${s.sampleId}|${s.condition}`;
}
