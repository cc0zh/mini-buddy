import type { AgentMessage } from "../engine/index.ts";

/**
 * Distinct measurement units for context sizing.
 * Never conflate UTF-8 bytes, UTF-16 code units (`string.length`),
 * Unicode code points, `pi-ai` heuristic estimates, conservative local estimates,
 * and real provider usage.
 */
export interface TextMetrics {
	utf8Bytes: number;
	chars: number;
	piAiEstTokens: number;
}

export type MessageProvenanceKind =
	| "system_prompt"
	| "user_input"
	| "system_notice"
	| "ephemeral_view"
	| "context_summary"
	| "assistant"
	| "tool_result"
	| "tool_result_untrusted";

/**
 * Optional explicit message source metadata that callers (such as Runtime)
 * can provide so provenance classification never relies solely on framing headers.
 */
export interface MessageSourceInfo {
	kind?: "user" | "notice";
	ref?: ToolResultRefInfo;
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
	 * Allowlist of read-only, recallable tool names eligible for folding.
	 * Write/patch/approval/ask/delegation tools are never folded by default.
	 */
	eligibleTools?: readonly string[];
}

export type ContextPressureLevel = "normal" | "pressure" | "tight" | "over_budget_irreducible";

export type ContextStage = "initial" | "exploring" | "recalling" | "pressure" | "tight";

export type SelectionAction = "keep_verbatim" | "fold_excerpt" | "fold_stub";

export type SelectionReason =
	| "recent_turn"
	| "recent_recall"
	| "sticky_reused"
	| "protected_error_or_signal"
	| "protected_write_or_non_eligible"
	| "unpaired"
	| "missing_ref"
	| "small_result"
	| "retained_worker_file"
	| "budget_pressure"
	| "budget_tight"
	| "superseded_snapshot"
	| "aged_out"
	| "secretary_live_snapshot";

export interface SelectionDecision {
	messageId?: number;
	toolCallId: string;
	toolName: string;
	action: SelectionAction;
	reason: SelectionReason;
	score: number;
	supersededBy?: string;
	recallCount: number;
}

export type UsageAnchorInvalidationReason =
	| "none"
	| "disabled"
	| "no_anchor"
	| "folded"
	| "unfolded_restoration"
	| "summary_applied"
	| "summary_changed"
	| "view_changed"
	| "tools_changed"
	| "projected";

export interface ContextBudgetOverhead {
	/** System prompt sent outside `messages` (e.g. first turn when `history.length === 0`). */
	systemPromptChars?: number;
	systemPromptUtf8Bytes?: number;
	systemPromptTokens?: number;
	/** Serialized tool schema definitions sent on every turn. */
	toolsChars?: number;
	toolsUtf8Bytes?: number;
	toolsTokens?: number;
	toolCount?: number;
}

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
	/** Why provider usage anchor was skipped/invalidated, when `estimateSource === "local_estimate"`. */
	usageAnchorInvalidatedReason?: UsageAnchorInvalidationReason;
	/** Conservative local token estimate (accounts for CJK, dense JSON punctuation, overhead). */
	conservativeEstimateTokens?: number;
	/** Request overhead tokens outside `messages` (tool schemas + out-of-band system prompt). */
	systemAndToolsTokens?: number;
	cjkChars?: number;
	densePunctChars?: number;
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
	 * Optional explicit source metadata (e.g. `inputKind: "user" | "notice"` from Runtime).
	 * When omitted, structural envelope detection is used as fallback.
	 */
	resolveMessageSource?: (message: AgentMessage) => MessageSourceInfo | undefined;
	/** Out-of-band request overhead (tool schemas and system prompt not inside `messages`). */
	overhead?: ContextBudgetOverhead;
	/** Explicit invalidation signal from the hook layer (summary/view/tools/projection changed). */
	prefixInvalidationReason?: UsageAnchorInvalidationReason;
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
	excerptedCount?: number;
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
	stage?: ContextStage;
	decisions?: SelectionDecision[];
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
