import type { Api, FetchFunction, Model, Models } from "@earendil-works/pi-ai";
import type { ContextStrategy, MessageSourceInfo, MessageSourceKind } from "../context/index.ts";
import type { AgentMessage, AgentTool, AgentToolResult, StreamFn } from "../engine/index.ts";
import type { AgentExecutionLimits } from "../model/index.ts";

export type ReplayPolicy = "safe" | "query" | "never";

export interface RuntimeExecutionLimits extends AgentExecutionLimits {
	/**
	 * Optional run-wide cap on nested programmatic tool calls (e.g. inside `run_code`).
	 * When omitted (default), nested calls charge the shared `maxToolCalls` pool so existing
	 * callers and evals keep their exact hard cap unchanged.
	 * When explicitly set to a positive integer, nested calls use this dedicated per-run budget
	 * so batch read-only loops do not starve outer delivery calls (`file_write`, `file_patch`, etc.).
	 */
	maxNestedToolCalls?: number;
}

export type ToolExecutionStatus = "intent" | "completed" | "error" | "denied" | "blocked" | "unknown";

export type RunStatus =
	| "queued"
	| "running"
	| "waiting_input"
	| "waiting_approval"
	| "ready"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

export type RunInputStatus = "accepted" | "consumed" | "sent_to_model" | "discarded";

export type PendingRequestKind = "question" | "approval";

export type PendingRequestStatus = "pending" | "answered" | "approved" | "denied" | "revoked" | "cancelled" | "expired";

export type RuntimeEventType =
	| "session.created"
	| "run.queued"
	| "run.started"
	| "run.waiting_input"
	| "run.waiting_approval"
	| "run.ready"
	| "run.cancel_requested"
	| "run.cancelled"
	| "run.completed"
	| "run.failed"
	| "run.interrupted"
	| "run.limit_reached"
	| "input.accepted"
	| "input.consumed"
	| "input.sent_to_model"
	| "input.discarded"
	| "ask.answered"
	| "approval.decided"
	| "approval.revoked"
	| "approval.blocked"
	| "approval.direct_delivered"
	| "ask.expired"
	| "tool.intent"
	| "tool.started"
	| "tool.completed"
	| "tool.reused"
	| "tool.unknown"
	| "tool.resolved"
	| "plan.updated"
	| "progress.warning"
	| "progress.blocked"
	| "progress.stopped"
	| "context.overflow_retry"
	| "context.overflow_unrecoverable"
	| "context.compacted"
	| "context.compaction_skipped"
	| "context.recall_budget_pressure"
	| "delegation.limit_reached";

export type RunEdgeKind = "depends_on" | "supersedes";

export interface RunRef {
	sessionId: string;
	runId: string;
}

export interface RunEdgeRecord {
	fromRunId: string;
	fromSessionId: string;
	toRunId: string;
	toSessionId: string;
	kind: RunEdgeKind;
	note?: string;
	createdAt: number;
}

export type RunFreshness = "fresh" | "superseded" | "stale";

export type RunDependencyGate = "none" | "waiting" | "satisfied" | "blocked";

export interface RunStaleReason {
	kind:
		| "upstream_superseded"
		| "upstream_failed"
		| "upstream_cancelled"
		| "upstream_interrupted"
		| "upstream_partial"
		| "upstream_blocked";
	upstreamRunId: string;
	upstreamSessionId: string;
	supersededByRunIds?: string[];
	status?: RunStatus;
	outcome?: RunOutcome;
}

export interface RunSideEffect {
	toolCallId: string;
	toolName: string;
	status: ToolExecutionStatus;
	path?: string;
	version?: string;
	bytes?: number;
	resultRef?: string;
}

export interface DeliveredArtifact {
	toolCallId: string;
	toolName: string;
	path: string;
	kind: "created" | "patched";
	version?: string;
	bytes?: number;
	resultRef?: string;
	runId: string;
}

export interface RunLineageInfo {
	dependsOn: RunRef[];
	dependents: RunRef[];
	supersedes: RunRef[];
	supersededBy: RunRef[];
	reworkDepth: number;
	freshness: RunFreshness;
	staleReasons: RunStaleReason[];
	dependencyGate: RunDependencyGate;
	blockedBy: RunStaleReason[];
	waitingOn: RunRef[];
	sideEffects: RunSideEffect[];
}

export interface ReviewCoverage {
	ref: string;
	totalChars: number;
	viewedRanges: Array<[number, number]>;
	unreadTailChars: number;
	unreadChars?: number;
	fullyRead: boolean;
}

export type RunInputKind = "user" | "notice";

export type PlanStepStatus = "pending" | "in_progress" | "done" | "blocked" | "dropped";

export interface ExecutionPlanStep {
	id: string;
	title: string;
	status: PlanStepStatus;
	note?: string;
}

export interface ExecutionPlan {
	goal: string;
	facts: string[];
	steps: ExecutionPlanStep[];
	openGaps: string[];
	revision: number;
	updatedAt: number;
}

export type RunOutcome =
	| "ready_for_review"
	| "notice_completed"
	| "partial"
	| "waiting_user"
	| "blocked"
	| "failed"
	| "cancelled"
	| "interrupted";

export type RunStopCause =
	| "stop"
	| "length"
	| "error"
	| "aborted"
	| "max_turns"
	| "max_tool_calls"
	| "no_progress"
	| "unknown_effect"
	| "waiting_input"
	| "waiting_approval"
	| "interrupted"
	| "cancelled"
	| "empty_response";

export interface RunExecutionFacts {
	outcome: RunOutcome;
	stopCause: RunStopCause;
	hasFinalText: boolean;
	completedToolCount: number;
	failedToolCount: number;
	blockedToolCount: number;
	unknownToolCount: number;
	truncatedTurnCount: number;
	unresolvedTruncatedTools: string[];
	unresolvedFailedTools: string[];
	progressInterventions: number;
	planRemainingSteps: number;
	/** True when an existing execution plan predates the latest user steer in this run. */
	planStale?: boolean;
	openGaps: string[];
	/** True only when the run produced a ready deliverable with zero unresolved openGaps. */
	deliverable: boolean;
	/** Actual physical provider/stream requests dispatched for this run (including auxiliary summary and overflow retries). */
	providerRequestsUsed: number;
	planRevision?: number;
	/** Executed nested programmatic tool calls across this run (e.g. `run_code` child calls). */
	nestedToolCallsUsed?: number;
	/** Configured separate run-wide nested budget (absent in legacy shared `maxToolCalls` mode). */
	maxNestedToolCalls?: number;
}

export interface ProgressPolicy {
	/** Identical failing calls before stopping (safe) or pre-blocking before the final attempt (non-safe). Default: 3. */
	maxRepeatedErrors?: number;
	/** Identical unchanged successful results observed before stopping cleanly (default: 3; never pre-blocks mutable reads). */
	maxRepeatedNoNewInfo?: number;
	/** Consecutive guard-blocked calls before terminating the run cleanly (default: 2). */
	maxConsecutiveBlocked?: number;
	/** Consecutive truncated tool-call turns allowed before failing as OUTPUT_TRUNCATED (default: 1). */
	maxTruncatedToolTurns?: number;
}

export type NestedBudgetChargeResult =
	| {
			ok: true;
			mode?: "shared" | "separate";
			used?: number;
			limit?: number;
	  }
	| { ok: false; code: string; reason: string };

export interface NestedToolBridgeHooks {
	/** Atomically checks & charges one unit against either the dedicated `maxNestedToolCalls` or legacy shared `maxToolCalls` budget. */
	chargeBudget: () => NestedBudgetChargeResult;
	/** Persists a durable `tool_executions` audit row for a nested sub-call WITHOUT polluting LLM `messages`. */
	recordSubCallAudit: (entry: {
		subCallId: string;
		toolName: string;
		args: unknown;
		replayPolicy: ReplayPolicy;
		status: ToolExecutionStatus;
		isError: boolean;
		durationMs?: number;
		errorSummary?: string;
	}) => void;
}

export interface ToolExecutionContext {
	sessionId: string;
	runId: string;
	toolCallId: string;
	nestedCall?: NestedToolBridgeHooks;
}

export interface SubagentRunHandle {
	subagentSessionId: string;
	subagentRunId: string;
	runEpoch: number;
	models: Models;
	model: Model<Api>;
	authSource: string;
	streamFn?: StreamFn;
	fetch?: FetchFunction;
	isParentActive: () => boolean;
	getParentSteerCount: () => number;
	isClosing: () => boolean;
	signal?: AbortSignal;
	incrementCounter: (field: "turns_used" | "tool_calls_used" | "provider_requests_used") => void;
	appendMessage: (message: AgentMessage) => void;
	recordToolAudit: (entry: {
		toolCallId: string;
		toolName: string;
		args: unknown;
		replayPolicy: ReplayPolicy;
		status: ToolExecutionStatus;
		isError: boolean;
		durationMs?: number;
		errorSummary?: string;
	}) => void;
	finish: (input: {
		status: "completed" | "failed" | "cancelled";
		outcome: RunOutcome;
		stopCause: RunStopCause;
		resultText?: string;
		errorSummary?: string;
		executionFacts?: RunExecutionFacts;
	}) => void;
}

export interface SubagentHostBridge {
	beginSubagentRun: (input: {
		parentSessionId: string;
		parentRunId: string;
		role: string;
		title: string;
		promptText: string;
		maxTurns: number;
		maxToolCalls: number;
		maxSubagentsPerParentRun: number;
	}) => { ok: true; handle: SubagentRunHandle } | { ok: false; code: string; reason: string };
}

export interface SessionRecord {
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
	activeRunId?: string;
	nextSeq: number;
	createdAt: number;
	updatedAt: number;
}

export interface ListSessionsFilter {
	parentSessionId?: string;
	role?: string;
}

export interface UndeliveredChildEventFilter {
	parentSessionId?: string;
	types?: readonly RuntimeEventType[];
	afterEventId?: number;
	limit?: number;
}

export interface RunRecord {
	id: string;
	sessionId: string;
	epoch: number;
	status: RunStatus;
	promptText: string;
	resultText?: string;
	errorSummary?: string;
	outcome?: RunOutcome;
	executionFacts?: RunExecutionFacts;
	turnsUsed: number;
	toolCallsUsed: number;
	/** Actual physical provider/stream requests dispatched for this run (distinct from logical `turnsUsed` when overflow retry is exempted). */
	providerRequestsUsed: number;
	maxTurns: number;
	maxToolCalls: number;
	/** Persisted explicit run-wide nested `run_code` budget (`undefined` = legacy shared `maxToolCalls` pool). */
	maxNestedToolCalls?: number;
	limitKind?: "max_turns" | "max_tool_calls";
	limitUsed?: number;
	limitMax?: number;
	cancelRequested: boolean;
	sourceEventId?: number;
	originMessageId?: number;
	originRunId?: string;
	triggerChainId?: string;
	expectedOutput?: string;
	sources?: string[];
	inputKind: RunInputKind;
	createdAt: number;
	startedAt?: number;
	updatedAt: number;
	finishedAt?: number;
}

export interface RunInputRecord {
	id: string;
	sessionId: string;
	runId: string;
	epoch: number;
	kind: "steer";
	status: RunInputStatus;
	text: string;
	createdAt: number;
	consumedAt?: number;
	sentAt?: number;
	discardedAt?: number;
}

export interface PendingRequestRecord {
	id: string;
	sessionId: string;
	runId: string;
	epoch: number;
	kind: PendingRequestKind;
	status: PendingRequestStatus;
	prompt: string;
	options?: string[];
	toolCallId: string;
	toolName: string;
	argsHash?: string;
	argsSummary?: unknown;
	resourceVersion?: string;
	responseText?: string;
	decisionNote?: string;
	/** Single-source reference to the canonical `messages.id` row storing the outcome. */
	resultMessageId?: number;
	expiresAt?: number;
	createdAt: number;
	resolvedAt?: number;
	consumedAt?: number;
}

export interface ToolExecutionRecord {
	id: string;
	sessionId: string;
	runId: string;
	toolCallId: string;
	toolName: string;
	argsHash: string;
	argsSummary?: unknown;
	replayPolicy: ReplayPolicy;
	status: ToolExecutionStatus;
	attempt: number;
	isError: boolean;
	durationMs?: number;
	approvalId?: string;
	/** Single-source reference to the canonical `messages.id` row storing the toolResult. */
	resultMessageId?: number;
	errorSummary?: string;
	recoveryNote?: string;
	retryAllowed: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface RuntimeEvent {
	id: number;
	sessionId: string;
	runId?: string;
	seq: number;
	type: RuntimeEventType;
	payload: Record<string, unknown>;
	createdAt: number;
}

export interface StoredMessageRecord {
	id: number;
	sessionId: string;
	runId?: string;
	seq: number;
	role: AgentMessage["role"];
	toolCallId?: string;
	/** Authoritative host-recorded source kind (`unknown` for pre-v6 legacy user rows). */
	sourceKind: MessageSourceKind;
	message: AgentMessage;
	createdAt: number;
}

export type ToolVerificationResult =
	| { state: "applied"; result: AgentToolResult<unknown>; note?: string }
	| { state: "not_applied"; note?: string }
	| { state: "unknown"; reason?: string };

export interface ToolVerifyContext {
	sessionId: string;
	runId: string;
	toolCallId: string;
	toolName: string;
	args: unknown;
	intent: ToolExecutionRecord;
}

export interface RuntimeToolSpec {
	tool: AgentTool<any>;
	/** Defaults to `tool.replay === "safe" ? "safe" : "never"`. */
	replay?: ReplayPolicy;
	requiresApproval?:
		| boolean
		| ((ctx: { sessionId: string; runId: string; toolName: string; args?: unknown }) => boolean);
	describeApproval?: (args: unknown) => string | Promise<string>;
	approvalTtlMs?: number;
	/** Optional resource version snapshot captured at approval creation and re-checked right before execution. */
	getResourceVersion?: (args: unknown) => string | undefined | Promise<string | undefined>;
	/** Optional permission check re-run immediately before executing or replaying a call. */
	verifyPermission?: (args: unknown) => boolean | string | Promise<boolean | string>;
	/** Probe invoked during `resumeRun()` when a `QUERY` tool has an unfinished `intent`. */
	verify?: (ctx: ToolVerifyContext) => Promise<ToolVerificationResult>;
	/**
	 * Optional domain-owned equivalence key identifying when a later successful call genuinely
	 * replaces an earlier failed or truncated call to this same tool (e.g. a rewritten file path).
	 * When omitted, Runtime falls back strictly to exact `(toolName, canonicalJson(args))` identity
	 * so distinct slices/pages/ranges on the same resource never erase each other's gaps.
	 */
	getRecoveryKey?: (args: unknown) => string | undefined;
	/**
	 * Optional domain-owned scope resolver for structured reference-lookup errors
	 * (`INVALID_REF` / `NOT_FOUND_OR_DENIED`) so guessing counts and gap resolution stay
	 * isolated to the exact target container and run.
	 */
	getRefLookupScope?: (args: unknown, details?: unknown) => { container: string; runId?: string } | undefined;
}

export type ToolBindingEntry = AgentTool<any> | RuntimeToolSpec;

export interface SessionExecutionBinding {
	tools?: readonly ToolBindingEntry[];
	limits?: RuntimeExecutionLimits;
	/** Optional per-session Models registry (e.g. for independent fast/light model provider). */
	models?: Models;
	model?: Model<Api>;
	authSource?: string;
	streamFn?: StreamFn;
	fetch?: FetchFunction;
	questionTtlMs?: number;
	/** Explicitly enable or disable the self-scoped `history_read` recall tool for this session. */
	enableHistoryRead?: boolean;
	/** Explicitly enable or disable the optional `plan_update` working-plan tool for this session. */
	enableExecutionPlan?: boolean;
	/** Optional bounded progress-guard thresholds for this session. */
	progressPolicy?: ProgressPolicy;
	/** Optional per-session Context strategy override (`false` disables folding). */
	contextStrategy?: ContextStrategy | false;
	/**
	 * Optional provider returning ephemeral, non-persisted view messages inserted right after
	 * the leading `system` message on every outbound request (`false` clears any previous provider).
	 * Keeps generic Runtime/Context independent from business modules (e.g. Memory).
	 */
	getContextViewMessages?: (() => readonly AgentMessage[]) | false;
	/**
	 * Optional pure projection applied to outbound view messages and compaction inputs
	 * (e.g. replacing stale `memory_search` hits with non-leaking stubs without mutating SQLite history).
	 * Pass `false` to clear any previous projector.
	 */
	projectMessageForView?:
		| ((message: AgentMessage, purpose?: "view" | "compaction", sourceInfo?: MessageSourceInfo) => AgentMessage)
		| false;
	/**
	 * Optional whole-run history filter applied when building outbound model context for `activeRun`.
	 * Raw SQLite messages stay intact; filtering at run granularity preserves tool call/result pairing.
	 */
	includeHistoryRun?: ((candidateRun: RunRecord, activeRun: RunRecord) => boolean) | false;
	/**
	 * Optional host hook invoked after all tool results of a turn are persisted.
	 * Return `{ end: true, finalText }` to end the run immediately without an extra LLM turn
	 * (e.g. pure async dispatch where every call explicitly opted in via `endTurn: true` and succeeded).
	 */
	shouldEndAfterToolBatch?:
		| ((info: {
				sessionId: string;
				runId: string;
				inputKind: RunInputKind;
				assistantText: string;
				toolCalls: readonly { id: string; name: string; arguments: unknown }[];
				toolResults: readonly { toolCallId: string; toolName: string; isError: boolean; details: unknown }[];
				hasQueuedMessages: boolean;
		  }) => { end: true; finalText: string } | false)
		| false;
}

export interface CreateSessionOptions extends SessionExecutionBinding {
	id?: string;
	title?: string;
	systemPrompt?: string;
	role?: string;
	parentSessionId?: string;
	originMessageId?: number;
	originRunId?: string;
}

export interface SubmitRunOptions {
	runId?: string;
	limits?: RuntimeExecutionLimits;
	sourceEventId?: number;
	/** Additional child event IDs atomically acknowledged by this same notice run (coalesced delivery). */
	additionalSourceEventIds?: readonly number[];
	originMessageId?: number;
	originRunId?: string;
	/**
	 * Optional structured correlation ID linking an automated trigger run and all child/notice runs
	 * spawned from it so each automated chain gets its own independent `maxAutoRounds` quota.
	 */
	triggerChainId?: string;
	/** Optional explicit upstream deliverable dependencies (immutable `depends_on` edges). */
	dependsOn?: readonly RunRef[];
	/** Optional prior runs explicitly replaced/revised by this run (immutable `supersedes` edges). */
	supersedes?: readonly RunRef[];
	/** Optional explicit expected deliverable description for review. */
	expectedOutput?: string;
	/** Optional explicit source references passed for this run (bounded, redacted). */
	sources?: readonly string[];
	inputKind?: RunInputKind;
	/** When true, return an existing run for the same (sessionId, runId) instead of throwing. */
	idempotent?: boolean;
}

export interface SubmitRunResult {
	sessionId: string;
	runId: string;
	status: RunStatus;
	epoch: number;
	reused?: boolean;
}

export interface SteerRunResult {
	sessionId: string;
	runId: string;
	inputId?: string;
	accepted: boolean;
	reason?: string;
}

export interface StopRunResult {
	sessionId: string;
	runId: string;
	cancelled: boolean;
	previousStatus?: RunStatus;
	reason?: string;
}

export interface ReplyOptions {
	wake?: boolean;
}

export interface ReplyResult {
	ok: boolean;
	sessionId: string;
	runId?: string;
	askId: string;
	kind?: PendingRequestKind;
	status?: PendingRequestStatus;
	runStatus?: RunStatus;
	reason?: string;
}

export type ResolveUnknownInput =
	| { status: "applied"; text: string; details?: unknown; note?: string }
	| { status: "not_applied"; retry?: boolean; note?: string }
	| { status: "failed"; reason: string; note?: string };

export interface ResolveUnknownResult {
	ok: boolean;
	sessionId: string;
	runId: string;
	toolCallId: string;
	status?: ToolExecutionStatus;
	reason?: string;
}

export interface ResumeRunResult {
	sessionId: string;
	runId: string;
	status: "resumed" | "blocked_unknown" | "waiting" | "not_resumable";
	unknownToolCalls?: Array<{ toolCallId: string; toolName: string; replayPolicy: ReplayPolicy; reason?: string }>;
	reason?: string;
}

export interface RecoverySummary {
	interruptedRuns: number;
	readyRuns: number;
	waitingRuns: number;
	expiredRequests: number;
	unknownToolExecutions: number;
	queuedRuns: number;
}

export interface RuntimeOptions {
	dbPath: string;
	/** Open strictly for read-only inspection (no lock, no recovery, no mutations). */
	readOnly?: boolean;
	models?: Models;
	defaultModel: Model<Api>;
	defaultAuthSource?: string;
	/** Optional lightweight model/registry for context compaction summarization (`summarizer` role). */
	summarizerModel?: Model<Api>;
	summarizerModels?: Models;
	/** Optional lightweight model/registry for scheduled check trigger runs (`scheduled_check` role). */
	scheduledCheckModel?: Model<Api>;
	scheduledCheckModels?: Models;
	streamFn?: StreamFn;
	fetch?: FetchFunction;
	defaultLimits?: RuntimeExecutionLimits;
	defaultQuestionTtlMs?: number;
	defaultApprovalTtlMs?: number;
	maxConcurrentRuns?: number;
	/**
	 * Optional generic cap on concurrently active runs belonging to child sessions
	 * (`parentSessionId !== undefined`). Never exceeds `maxConcurrentRuns`.
	 * Leaves remaining slots available to root sessions when `maxChildConcurrentRuns < maxConcurrentRuns`.
	 */
	maxChildConcurrentRuns?: number;
	redactSecrets?: readonly string[];
	/**
	 * Optional Context strategy applied right before model calls via Pi's `transformContext` hook.
	 * Defaults to `createReadOnlyFoldStrategy()`. Pass `false` to send raw unbounded history (e.g. baseline comparisons).
	 */
	contextStrategy?: ContextStrategy | false;
	now?: () => number;
}

export type RuntimeEventListener = (event: RuntimeEvent) => void;

export interface RuntimeStreamEvent {
	sessionId: string;
	runId: string;
	phase: "streaming" | "clear";
	/** Full redacted accumulated assistant text blocks for the active message (never thinking/toolCall). */
	text: string;
}

export type RuntimeStreamListener = (event: RuntimeStreamEvent) => void;
