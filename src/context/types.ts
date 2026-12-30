import type { AgentMessage } from "../engine/index.ts";

/**
 * Distinct measurement units for context sizing.
 * Never conflate UTF-8 bytes, UTF-16 code units (`string.length`),
 * `pi-ai` heuristic token estimates (`chars / 3.5`), and real provider usage.
 */
export interface TextMetrics {
	utf8Bytes: number;
	chars: number;
	piAiEstTokens: number;
}

export interface ToolResultRefInfo {
	/** Stable canonical reference string: `msg:<sqlite_messages_id>`. */
	ref: string;
	messageId: number;
	runId?: string;
	toolCallId?: string;
}

export interface ToolResultSourceMeta {
	contentTrust: "untrusted_external_web" | "tool_output";
	originalTruncated?: boolean;
	persistedTruncated?: boolean;
	legacyTruncatedJson?: boolean;
	fields: Record<string, string | number | boolean>;
}

export interface ContextFoldPolicy {
	/** Enable or disable folding while keeping the strategy wired. Defaults to `true`. */
	enabled?: boolean;
	/** Number of most recent tool-result groups kept verbatim. Defaults to `2`. */
	keepRecentToolTurns?: number;
	/**
	 * Number of most recent `history_read` tool results kept verbatim
	 * (in addition to `keepRecentToolTurns`) so recalled content is never
	 * folded before the model finishes using it. Defaults to `4`.
	 */
	keepRecentHistoryReads?: number;
	/** Only fold read-only tool results strictly longer than this character count. Defaults to `4_000`. */
	foldThresholdChars?: number;
	/**
	 * Under low-pressure `normal` turns only, keep recent non-truncated Worker `file_read`
	 * results verbatim inside strict per-item/total/window bounds to avoid premature
	 * `history_read` thrashing. Defaults to `true` only when `foldThresholdChars` and
	 * `keepRecentToolTurns` are omitted. Set `false` to use pure `4_000 / 2` folding.
	 */
	workerFileRetention?: boolean;
	/**
	 * Allowlist of read-only, recallable tool names eligible for folding.
	 * Write/patch/approval/ask/delegation tools are never folded by default.
	 */
	eligibleTools?: readonly string[];
}

export type ContextPressureLevel = "normal" | "pressure" | "tight" | "over_budget_irreducible";

export interface ContextBudgetBreakdown {
	systemAndToolsChars: number;
	userChars: number;
	assistantChars: number;
	toolResultChars: number;
	nonFoldableToolResults: number;
}

export interface ContextBudgetReport {
	level: ContextPressureLevel;
	contextWindow: number;
	windowSource: "model" | "fallback";
	outputReserveTokens: number;
	safetyMarginTokens: number;
	maxInputTokens: number;
	estimatedInputTokens: number;
	estimateSource: "usage_anchored" | "local_estimate";
	/** Real non-error assistant prefix usage (input + cacheRead + cacheWrite), ONLY when prefix is unmodified. */
	anchoredUsageTokens?: number;
	totalChars: number;
	totalUtf8Bytes: number;
	overBudget: boolean;
	breakdown: ContextBudgetBreakdown;
}

export interface ContextTransformInput {
	sessionId: string;
	role?: string;
	messages: readonly AgentMessage[];
	/** Actual model sizing metadata for request-level budget calculation. */
	model?: { contextWindow?: number; maxTokens?: number };
	/** Force a tighter deterministic folding tier (used for one controlled overflow retry). */
	pressureOverride?: "pressure" | "tight";
	/**
	 * Resolve a persisted canonical reference for a `toolResult` message.
	 * Fail-safe: when `undefined` is returned, the result MUST NOT be folded.
	 */
	resolveToolResultRef: (message: AgentMessage) => ToolResultRefInfo | undefined;
	/**
	 * Optional check indicating whether the current session actually has a tool
	 * capable of recalling folded results (e.g. `history_read` for Worker or
	 * `session_read` for Secretary). When false, folding is skipped so the model
	 * is never stranded without recall.
	 */
	canRecall?: boolean;
}

export interface ContextTransformStats {
	foldedCount: number;
	protectedCount: number;
	missingRefCount: number;
	legacyTruncatedJsonCount: number;
	originalChars: number;
	transformedChars: number;
	originalUtf8Bytes: number;
	transformedUtf8Bytes: number;
}

export interface ContextTransformResult {
	messages: AgentMessage[];
	stats: ContextTransformStats;
	budget?: ContextBudgetReport;
}

/**
 * Replaceable Context module contract consumed by `Runtime`.
 * Implementations transform ONLY the outbound model view for the current turn
 * and MUST NOT mutate the input messages or persisted Runtime history.
 */
export interface ContextStrategy {
	readonly name: string;
	transform(input: ContextTransformInput): ContextTransformResult;
}
