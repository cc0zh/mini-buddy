import { randomUUID } from "node:crypto";
import {
	type Api,
	type AssistantMessage,
	type FetchFunction,
	type Model,
	type Models,
	normalizeContext,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import {
	type ContextStrategy,
	createReadOnlyFoldStrategy,
	DEFAULT_KEEP_RECENT_MESSAGES,
	DEFAULT_MAX_CHUNK_INPUT_CHARS,
	DEFAULT_MAX_SUMMARY_CHARS,
	DEFAULT_MIN_COMPACTION_SLICE_CHARS,
	extractMessageText,
	extractToolResultText,
	formatToolResultRef,
	type MessageSourceInfo,
	type MessageSourceKind,
	planIncrementalCompaction,
	type SessionSummaryState,
	type ToolResultRefInfo,
	validateCompactionResult,
} from "../context/index.ts";
import type { Agent, AgentEvent, AgentMessage, AgentTool, AgentToolCall, StreamFn } from "../engine/index.ts";
import {
	type AgentLimitReached,
	createConversationAgent,
	createModelRegistry,
	DEFAULT_MAX_TOOL_CALLS,
	DEFAULT_MAX_TURNS,
} from "../model/index.ts";
import { ASK_USER_TOOL_NAME, canonicalJson, createAskUserTool, evaluateBatchGate, sha256Hex } from "./ask-gate.ts";
import { attachContextHooks, attachViewOnlyContextHook, markTrailingTurnView } from "./context-hook.ts";
import { createPlanUpdateTool, formatExecutionPlanView, PLAN_UPDATE_TOOL_NAME } from "./execution-plan.ts";
import {
	buildToolResultRecallView,
	createHistoryReadTool,
	DEFAULT_RECALL_AVAILABLE_REFS_LIMIT,
	HISTORY_READ_TOOL_NAME,
	normalizeRecallQuery,
	type RecallAvailableRefSummary,
	type ToolResultRecallPaging,
	type ToolResultRecallQuery,
	type ToolResultRecallResponse,
} from "./history-read.ts";
import {
	APPROVAL_LINEAGE_INVALIDATED_CODE,
	computeReviewCoverage,
	deriveRunLineageMap,
	describeApprovalLineageInvalidation,
	extractDeliveredArtifacts,
	findRunOutputMessageRef,
	findUnresolvedExecution,
	formatUpstreamContextView,
	isRunSatisfiedAsDependency,
	type UpstreamDeliverableSnapshot,
} from "./lineage.ts";
import { acquireOwnerLock, type OwnerLockHandle } from "./owner-lock.ts";
import {
	buildEphemeralViewMessage,
	EMPTY_RESPONSE_ERROR,
	NO_PROGRESS_ERROR,
	RunProgressGuard,
} from "./progress-guard.ts";
import { createRedactor, type Redactor } from "./redact.ts";
import { RuntimeStore } from "./store.ts";
import {
	executeTrackedTool,
	makeErrorToolResult,
	reconcileInterruptedTools,
	resolveReplayPolicy,
	type ToolRunnerDeps,
} from "./tool-runner.ts";
import type {
	CreateSessionOptions,
	DeliveredArtifact,
	ExecutionPlan,
	ListSessionsFilter,
	PendingRequestRecord,
	ProgressPolicy,
	RecoverySummary,
	ReplayPolicy,
	ReplyOptions,
	ReplyResult,
	ResolveUnknownInput,
	ResolveUnknownResult,
	ResumeRunResult,
	ReviewCoverage,
	RunEdgeRecord,
	RunExecutionFacts,
	RunInputKind,
	RunInputRecord,
	RunLineageInfo,
	RunRecord,
	RunRef,
	RuntimeEvent,
	RuntimeEventListener,
	RuntimeEventType,
	RuntimeExecutionLimits,
	RuntimeOptions,
	RuntimeStreamEvent,
	RuntimeStreamListener,
	RuntimeToolSpec,
	SessionExecutionBinding,
	SessionRecord,
	SteerRunResult,
	StopRunResult,
	StoredMessageRecord,
	SubagentHostBridge,
	SubmitRunOptions,
	SubmitRunResult,
	ToolBindingEntry,
	ToolExecutionRecord,
	UndeliveredChildEventFilter,
} from "./types.ts";

export const OUTPUT_TRUNCATED_ERROR =
	"OUTPUT_TRUNCATED: Model output was cut off by the output length limit before finishing.";

interface ResolvedBinding {
	tools: RuntimeToolSpec[];
	limits?: RuntimeExecutionLimits;
	models?: Models;
	model: Model<Api>;
	authSource: string;
	streamFn?: StreamFn;
	fetch?: FetchFunction;
	questionTtlMs?: number;
	enableHistoryRead?: boolean;
	enableExecutionPlan?: boolean;
	progressPolicy?: ProgressPolicy;
	contextStrategy?: ContextStrategy | false;
	getContextViewMessages?: (() => readonly AgentMessage[]) | false;
	projectMessageForView?:
		| ((message: AgentMessage, purpose?: "view" | "compaction", sourceInfo?: MessageSourceInfo) => AgentMessage)
		| false;
	includeHistoryRun?: ((candidateRun: RunRecord, activeRun: RunRecord) => boolean) | false;
	shouldEndAfterToolBatch?: Exclude<SessionExecutionBinding["shouldEndAfterToolBatch"], false>;
}

interface PendingSteer {
	inputId: string;
	text: string;
}

interface ActiveRunContext {
	sessionId: string;
	runId: string;
	epoch: number;
	isChild: boolean;
	kind: "prompt" | "continue";
	inputKind: RunInputKind;
	agent: Agent;
	abortController: AbortController;
	authSource: string;
	cancelled: boolean;
	closing: boolean;
	progress: RunProgressGuard;
	callArgsById: Map<string, unknown>;
	replayByToolName: Map<string, ReplayPolicy>;
	resumedAfterUserInput: boolean;
	suspend?: {
		kind: "waiting_input" | "waiting_approval";
		askId: string;
		toolCallId: string;
		eventPayload?: Record<string, unknown>;
	};
	sawInitialPromptUser: boolean;
	turnsUsed: number;
	toolCallsUsed: number;
	providerRequestsUsed: number;
	maxTurns: number;
	maxToolCalls: number;
	nestedToolCallsUsed: number;
	maxNestedToolCalls?: number;
	inFlightSteerByMessage: WeakMap<AgentMessage, PendingSteer>;
	consumedAwaitingRequest: PendingSteer[];
	limitHit?: AgentLimitReached;
	lastStopReason?: string;
	lastErrorMessage?: string;
	lastAssistantText?: string;
	forceBlockedOutcome?: boolean;
	promise: Promise<void>;
	resolvePromise: () => void;
}

function isRuntimeToolSpec(entry: ToolBindingEntry): entry is RuntimeToolSpec {
	return typeof entry === "object" && entry !== null && "tool" in entry && typeof entry.tool?.execute === "function";
}

function normalizeTools(input: readonly ToolBindingEntry[] | undefined): RuntimeToolSpec[] {
	if (!input) return [];
	const seen = new Set<string>();
	const specs: RuntimeToolSpec[] = [];
	for (const entry of input) {
		const spec = isRuntimeToolSpec(entry) ? entry : { tool: entry };
		if (seen.has(spec.tool.name)) {
			throw new Error(`Duplicate tool name "${spec.tool.name}" in session binding.`);
		}
		seen.add(spec.tool.name);
		specs.push(spec);
	}
	return specs;
}

export function extractAssistantText(message: AssistantMessage): string {
	return message.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("");
}

function extractToolCalls(message: AgentMessage | undefined): AgentToolCall[] {
	if (!message || message.role !== "assistant") return [];
	return message.content.filter((b): b is AgentToolCall => b.type === "toolCall");
}

function isTerminalRunStatus(status: RunRecord["status"]): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

function resolveLimit(val: number | undefined, fallback: number, name: string): number {
	const resolved = val ?? fallback;
	if (!Number.isSafeInteger(resolved) || resolved <= 0) {
		throw new Error(`Invalid execution limit ${name}: expected positive integer.`);
	}
	return resolved;
}

function resolveOptionalLimit(val: number | undefined, name: string): number | undefined {
	if (val === undefined) return undefined;
	return resolveLimit(val, 1, name);
}

function countExecutedNestedCalls(executions: readonly ToolExecutionRecord[]): number {
	return executions.filter((e) => e.toolCallId.includes(":sub:") && e.status !== "blocked" && e.status !== "denied")
		.length;
}

/**
 * M2 Runtime coordinator:
 * - Single-owner advisory lock + `readOnly: true` inspection mode
 * - Single SQLite store with short atomic transactions (WAL + synchronous=FULL)
 * - Isolated sessions, FIFO queued runs vs mid-run steering (3-stage tracking)
 * - Batch-preflight `ask_user` & single-operation `approval` suspension (ordinary batches stay parallel)
 * - Shared `tool-runner.ts` pipeline for normal, approved, and recovery tool calls (`SAFE`/`QUERY`/`NEVER`/`UNKNOWN`)
 * - Persistent remaining `maxTurns` / `maxToolCalls` across fresh Agent rebuilds
 */
export class Runtime {
	private readonly store: RuntimeStore;
	private readonly redactor: Redactor;
	private readonly ownerLock: OwnerLockHandle | undefined;
	private readonly readOnly: boolean;
	private readonly now: () => number;
	private readonly models?: Models;
	private readonly defaultModel: Model<Api>;
	private readonly defaultAuthSource: string;
	private readonly summarizerModel?: Model<Api>;
	private readonly summarizerModels?: Models;
	private readonly scheduledCheckModel?: Model<Api>;
	private readonly scheduledCheckModels?: Models;
	private readonly defaultStreamFn?: StreamFn;
	private readonly defaultFetch?: FetchFunction;
	private readonly defaultLimits?: RuntimeExecutionLimits;
	private readonly defaultQuestionTtlMs?: number;
	private readonly defaultApprovalTtlMs?: number;
	private readonly maxConcurrentRuns: number;
	private readonly maxChildConcurrentRuns?: number;
	private readonly defaultContextStrategy: ContextStrategy | undefined;

	private readonly bindings = new Map<string, ResolvedBinding>();
	private readonly activatedSessions = new Set<string>();
	private readonly activeBySession = new Map<string, ActiveRunContext>();
	private readonly activeByRun = new Map<string, ActiveRunContext>();
	private readonly foldedRefsBySession = new Map<string, Set<string>>();
	private readonly maxTrackedFoldedSessions = 256;
	private readonly activeOperations = new Set<Promise<unknown>>();
	private readonly compactingSessions = new Map<string, AbortController>();
	private readonly compactingPromises = new Map<string, Promise<unknown>>();
	private readonly recoveryControllers = new Map<string, AbortController>();
	private readonly recoveringRuns = new Set<string>();
	private readonly recoveringSessions = new Set<string>();
	private readonly recoveringPromises = new Map<string, Promise<unknown>>();
	private readonly activeSubagentControllers = new Set<AbortController>();
	private readonly listeners = new Set<RuntimeEventListener>();
	private readonly streamListeners = new Set<RuntimeStreamListener>();
	private readonly streamStates = new Map<
		string,
		{
			sessionId: string;
			runId: string;
			lastEmitAt: number;
			latestText: string;
			emitted: boolean;
			timer?: NodeJS.Timeout;
		}
	>();
	private closing = false;
	private closed = false;
	private closePromise?: Promise<void>;

	constructor(options: RuntimeOptions) {
		this.now = options.now ?? Date.now;
		this.readOnly = options.readOnly === true;
		this.models = options.models;
		this.defaultModel = options.defaultModel;
		this.defaultAuthSource = options.defaultAuthSource ?? "local";
		this.summarizerModel = options.summarizerModel;
		this.summarizerModels = options.summarizerModels;
		this.scheduledCheckModel = options.scheduledCheckModel;
		this.scheduledCheckModels = options.scheduledCheckModels;
		this.defaultStreamFn = options.streamFn;
		this.defaultFetch = options.fetch;
		this.defaultLimits = options.defaultLimits;
		this.defaultQuestionTtlMs = options.defaultQuestionTtlMs;
		this.defaultApprovalTtlMs = options.defaultApprovalTtlMs;
		this.defaultContextStrategy =
			options.contextStrategy === false ? undefined : (options.contextStrategy ?? createReadOnlyFoldStrategy());
		const cap = options.maxConcurrentRuns ?? 4;
		if (!Number.isSafeInteger(cap) || cap <= 0) {
			throw new Error(`Invalid maxConcurrentRuns: expected positive integer, got ${cap}.`);
		}
		this.maxConcurrentRuns = cap;
		if (options.maxChildConcurrentRuns !== undefined) {
			if (!Number.isSafeInteger(options.maxChildConcurrentRuns) || options.maxChildConcurrentRuns <= 0) {
				throw new Error(
					`Invalid maxChildConcurrentRuns: expected positive integer, got ${options.maxChildConcurrentRuns}.`,
				);
			}
			this.maxChildConcurrentRuns = options.maxChildConcurrentRuns;
		}
		this.redactor = createRedactor(options.redactSecrets);
		if (!this.readOnly) {
			this.ownerLock = acquireOwnerLock(options.dbPath);
		}
		try {
			this.store = new RuntimeStore(options.dbPath, this.redactor, this.now, this.readOnly);
		} catch (error) {
			this.ownerLock?.release();
			throw error;
		}
	}

	private assertOpen(): void {
		if (this.closed) throw new Error("Runtime is closed.");
	}

	private assertWritable(): void {
		this.assertOpen();
		if (this.closing) {
			throw new Error("Runtime is closing and no longer accepts new work.");
		}
		if (this.readOnly) {
			throw new Error("Runtime is opened in readOnly inspection mode and cannot mutate state.");
		}
	}

	private toolRunnerDeps(): ToolRunnerDeps {
		return {
			store: this.store,
			redactor: this.redactor,
			now: this.now,
			emit: (sessionId, type, payload, runId) => {
				this.emit(sessionId, type, payload, runId);
			},
			verifyApprovalLineage: (sessionId, runId) => this.checkRunApprovalLineage(sessionId, runId),
		};
	}

	private checkRunApprovalLineage(
		sessionId: string,
		runId: string,
	): { ok: true } | { ok: false; code: string; reason: string } {
		const lineage = this.getRunLineage(sessionId, runId);
		const reason = describeApprovalLineageInvalidation(lineage);
		if (!reason) return { ok: true };
		return { ok: false, code: APPROVAL_LINEAGE_INVALIDATED_CODE, reason };
	}

	/**
	 * Unified invalidation pass over a lineage component:
	 * - Revokes any `pending` or unconsumed `approved` request whose run is `superseded`, `stale`,
	 *   or dependency-`blocked` — provided NO durable `intent`, `completed`, or `unknown` execution
	 *   exists yet for that toolCallId (already-executing/executed/unknown operations preserve facts).
	 * - Transitions affected `waiting_approval`/`ready` runs (and `interrupted` runs with no unfinished
	 *   tool executions) to `failed` with `outcome: "blocked"` and `deliverable: false` so the Worker
	 *   is never left stuck waiting forever and revisions can proceed immediately.
	 */
	private invalidateStaleApprovals(seedRunIds: readonly string[], options?: { pump?: boolean }): number {
		if (seedRunIds.length === 0) return 0;
		const { runs, edges } = this.collectLineageComponent(seedRunIds);
		if (runs.length === 0) return 0;
		const execMap = new Map<string, ToolExecutionRecord[]>();
		for (const r of runs) {
			execMap.set(r.id, this.store.listToolExecutions(r.sessionId, r.id));
		}
		const lineageMap = deriveRunLineageMap({ runs, edges, toolExecutionsByRun: execMap });

		const pendingEvents: Array<{
			sessionId: string;
			type: RuntimeEventType;
			payload: Record<string, unknown>;
			runId: string;
		}> = [];
		let revokedCount = 0;
		let freedRun = false;

		for (const run of runs) {
			const lineage = lineageMap.get(run.id);
			const reason = describeApprovalLineageInvalidation(lineage);
			if (!reason) continue;

			const candidates = this.store
				.listPendingRequests(run.sessionId, true)
				.filter(
					(p) =>
						p.runId === run.id &&
						p.kind === "approval" &&
						(p.status === "pending" || (p.status === "approved" && p.consumedAt === undefined)),
				);
			if (candidates.length === 0) continue;

			const binding = this.getBinding(run.sessionId);
			for (const req of candidates) {
				const existingExec = this.store.getToolExecution(run.id, req.toolCallId);
				if (
					existingExec &&
					(existingExec.status === "intent" ||
						existingExec.status === "completed" ||
						existingExec.status === "unknown")
				) {
					continue;
				}
				const outcome = this.store.transaction(() => {
					const updatedReq = this.store.resolvePendingRequest({
						askId: req.id,
						sessionId: run.sessionId,
						kind: "approval",
						allowedStatuses: ["pending", "approved"],
						status: "revoked",
						decisionNote: reason,
					});
					if (!updatedReq) return undefined;
					const storedMsg = this.store.appendMessage(
						run.sessionId,
						makeErrorToolResult(
							req.toolCallId,
							req.toolName,
							reason,
							APPROVAL_LINEAGE_INVALIDATED_CODE,
							this.now(),
						),
						run.id,
						binding.authSource,
					);
					this.store.setPendingResultMessageId(req.id, storedMsg.id);

					const freshRun = this.store.getRun(run.sessionId, run.id);
					let failedRun = false;
					let failedFacts: ReturnType<RunProgressGuard["buildFacts"]> | undefined;
					let discardedInputIds: string[] = [];
					if (
						freshRun &&
						(freshRun.status === "waiting_approval" ||
							freshRun.status === "ready" ||
							(freshRun.status === "interrupted" &&
								this.store.listUnfinishedToolExecutions(freshRun.sessionId, freshRun.id).length === 0))
					) {
						this.fillMissingToolResults(freshRun.sessionId, freshRun.id, reason);
						const guard = this.createProgressGuard(binding);
						const runMsgs = this.store.listMessages(freshRun.sessionId).filter((m) => m.runId === freshRun.id);
						guard.hydrateFromRunHistory(
							runMsgs,
							this.store.listToolExecutions(freshRun.sessionId, freshRun.id),
							false,
						);
						failedFacts = guard.buildFacts({
							stopCause: "error",
							inputKind: freshRun.inputKind,
							finalText: freshRun.resultText ?? "",
							providerRequestsUsed: freshRun.providerRequestsUsed,
							plan: this.store.getRunPlan(freshRun.sessionId, freshRun.id),
							overrideOutcome: "blocked",
						});
						const moved = this.store.transitionRunStatus(
							freshRun.sessionId,
							freshRun.id,
							["waiting_approval", "ready", "interrupted"],
							"failed",
							{
								expectedEpoch: freshRun.epoch,
								errorSummary: reason,
								outcome: failedFacts.outcome,
								executionFacts: failedFacts,
								setFinishedAt: true,
							},
						);
						if (moved) {
							discardedInputIds = this.store.discardUnconsumedInputs(freshRun.sessionId, freshRun.id);
							failedRun = true;
						}
					}
					return { failedRun, failedFacts, discardedInputIds };
				});
				if (!outcome) continue;
				revokedCount++;
				for (const inputId of outcome.discardedInputIds) {
					pendingEvents.push({
						sessionId: run.sessionId,
						type: "input.discarded",
						payload: { inputId },
						runId: run.id,
					});
				}
				pendingEvents.push({
					sessionId: run.sessionId,
					type: "approval.revoked",
					payload: {
						askId: req.id,
						toolCallId: req.toolCallId,
						toolName: req.toolName,
						code: APPROVAL_LINEAGE_INVALIDATED_CODE,
						reason,
						freshness: lineage!.freshness,
					},
					runId: run.id,
				});
				if (outcome.failedRun && outcome.failedFacts) {
					freedRun = true;
					pendingEvents.push({
						sessionId: run.sessionId,
						type: "run.failed",
						payload: {
							errorSummary: reason,
							code: APPROVAL_LINEAGE_INVALIDATED_CODE,
							outcome: outcome.failedFacts.outcome,
							stopCause: outcome.failedFacts.stopCause,
							deliverable: outcome.failedFacts.deliverable,
							freshness: lineage!.freshness,
							...(lineage!.staleReasons.length > 0 ? { staleReasons: lineage!.staleReasons } : {}),
						},
						runId: run.id,
					});
				}
			}
		}

		for (const ev of pendingEvents) {
			this.emit(ev.sessionId, ev.type, ev.payload, ev.runId);
		}
		if (freedRun && options?.pump !== false && !this.closed && !this.closing) {
			this.pumpQueues();
		}
		return revokedCount;
	}

	private invalidateAllStaleApprovals(): number {
		const activeApprovalRunIds = Array.from(
			new Set(
				this.store
					.listPendingRequests(undefined, true)
					.filter(
						(p) =>
							p.kind === "approval" &&
							(p.status === "pending" || (p.status === "approved" && p.consumedAt === undefined)),
					)
					.map((p) => p.runId),
			),
		);
		if (activeApprovalRunIds.length === 0) return 0;
		return this.invalidateStaleApprovals(activeApprovalRunIds, { pump: false });
	}

	private emit(
		sessionId: string,
		type: RuntimeEventType,
		payload: Record<string, unknown>,
		runId?: string,
	): RuntimeEvent {
		const event = this.store.appendEvent(sessionId, type, payload, runId);
		this.notifyListeners(event);
		return event;
	}

	/**
	 * Host-enforced bridge allowing strictly `role="worker"` runs to execute bounded,
	 * one-level read-only `role="subagent"` sessions persisted in this Runtime's SQLite store
	 * without occupying `maxConcurrentRuns` / `maxChildConcurrentRuns` queue slots.
	 */
	createSubagentBridge(): SubagentHostBridge {
		return {
			beginSubagentRun: (input) => {
				if (this.closed || this.closing || this.readOnly) {
					return { ok: false, code: "RUNTIME_UNAVAILABLE", reason: "Runtime is closing or read-only." };
				}
				const parentSession = this.store.getSession(input.parentSessionId);
				if (!parentSession || parentSession.role !== "worker" || parentSession.parentSessionId === undefined) {
					return {
						ok: false,
						code: "SUBAGENT_NESTING_FORBIDDEN",
						reason: "Only Worker sessions delegated by a secretary may spawn internal subagents (max depth = 1).",
					};
				}
				const parentRun = this.store.getRun(input.parentSessionId, input.parentRunId);
				if (!parentRun || parentRun.status !== "running" || parentRun.cancelRequested) {
					return {
						ok: false,
						code: "PARENT_RUN_INACTIVE",
						reason: "Parent Worker run is no longer active.",
					};
				}
				const parentLineage = this.getRunLineage(input.parentSessionId, input.parentRunId);
				if (parentLineage?.freshness === "superseded") {
					return {
						ok: false,
						code: "PARENT_RUN_SUPERSEDED",
						reason: "Parent Worker run has been superseded and cannot spawn new subagents.",
					};
				}
				const liveParent = this.activeByRun.get(input.parentRunId);
				if (!liveParent || liveParent.cancelled || liveParent.closing || liveParent.epoch !== parentRun.epoch) {
					return {
						ok: false,
						code: "PARENT_RUN_INACTIVE",
						reason: "Parent Worker run is cancelling or inactive.",
					};
				}
				// Enforce per-parent-run spawn cap from durable SQLite facts (survives rebuilds).
				const existingSubagents = this.store.listSessions({
					parentSessionId: input.parentSessionId,
					role: "subagent",
				});
				let spawnedCount = 0;
				for (const s of existingSubagents) {
					if (s.originRunId === input.parentRunId) {
						spawnedCount++;
					}
				}
				if (spawnedCount >= input.maxSubagentsPerParentRun) {
					return {
						ok: false,
						code: "SUBAGENT_RUN_QUOTA_EXCEEDED",
						reason: `Worker run already spawned ${spawnedCount}/${input.maxSubagentsPerParentRun} subagents.`,
					};
				}

				const parentEpoch = parentRun.epoch;
				const binding = this.getBinding(input.parentSessionId);
				const subagentSessionId = `sub_${randomUUID().slice(0, 12)}`;
				const subagentRunId = `srun_${randomUUID().slice(0, 12)}`;
				const safeTitle = this.redactor.text(input.title, 120);

				this.store.createSession({
					id: subagentSessionId,
					title: safeTitle,
					role: "subagent",
					parentSessionId: input.parentSessionId,
					originRunId: input.parentRunId,
					modelProvider: binding.model.provider,
					modelId: binding.model.id,
					modelApi: binding.model.api,
					modelBaseUrl: binding.model.baseUrl || undefined,
				});
				const createdRun = this.store.createRun({
					id: subagentRunId,
					sessionId: subagentSessionId,
					status: "running",
					promptText: input.promptText,
					maxTurns: input.maxTurns,
					maxToolCalls: input.maxToolCalls,
					originRunId: input.parentRunId,
					inputKind: "notice",
				});
				this.emit(
					subagentSessionId,
					"run.started",
					{
						runId: subagentRunId,
						epoch: createdRun.epoch,
						kind: "subagent",
						role: input.role,
						parentSessionId: input.parentSessionId,
						parentRunId: input.parentRunId,
					},
					subagentRunId,
				);

				let finished = false;
				const subagentController = new AbortController();
				let finishOp!: () => void;
				const opPromise = new Promise<void>((resolve) => {
					finishOp = resolve;
				});
				this.activeOperations.add(opPromise);
				this.activeSubagentControllers.add(subagentController);
				const isParentActive = (): boolean => {
					if (this.closed || this.closing || subagentController.signal.aborted) return false;
					const cur = this.store.getRun(input.parentSessionId, input.parentRunId);
					if (!cur || cur.status !== "running" || cur.cancelRequested || cur.epoch !== parentEpoch) {
						return false;
					}
					const live = this.activeByRun.get(input.parentRunId);
					if (!live || live.cancelled || live.closing || live.epoch !== parentEpoch) return false;
					const lin = this.getRunLineage(input.parentSessionId, input.parentRunId);
					return lin?.freshness !== "superseded";
				};
				const getParentSteerCount = (): number => {
					if (this.closed) return 0;
					return this.store
						.listInputs(input.parentSessionId, input.parentRunId)
						.filter((inp) => inp.kind === "steer" && inp.status !== "discarded").length;
				};

				return {
					ok: true,
					handle: {
						subagentSessionId,
						subagentRunId,
						runEpoch: createdRun.epoch,
						models: this.models ?? createModelRegistry({ env: {} }),
						model: binding.model,
						authSource: binding.authSource,
						streamFn: binding.streamFn,
						fetch: binding.fetch,
						signal: subagentController.signal,
						isParentActive,
						getParentSteerCount,
						isClosing: () => this.closing || this.closed || subagentController.signal.aborted,
						incrementCounter: (field) => {
							if (this.closing || this.closed) return;
							this.store.incrementRunBudget(subagentSessionId, subagentRunId, createdRun.epoch, field);
						},
						appendMessage: (message) => {
							if (this.closing || this.closed) return;
							this.store.appendMessage(subagentSessionId, message, subagentRunId, binding.authSource);
						},
						recordToolAudit: (entry) => {
							if (this.closing || this.closed) return;
							const argsHash = sha256Hex(canonicalJson(entry.args));
							this.store.upsertNestedToolAudit({
								id: `tex_${randomUUID()}`,
								sessionId: subagentSessionId,
								runId: subagentRunId,
								toolCallId: entry.toolCallId,
								toolName: entry.toolName,
								argsHash,
								argsSummary: entry.args,
								replayPolicy: entry.replayPolicy,
								status: entry.status,
								isError: entry.isError,
								durationMs: entry.durationMs,
								errorSummary: entry.errorSummary,
							});
						},
						finish: (fin) => {
							if (finished) return;
							finished = true;
							try {
								if (this.closed) return;
								const moved = this.store.transitionRunStatus(
									subagentSessionId,
									subagentRunId,
									["running"],
									fin.status,
									{
										expectedEpoch: createdRun.epoch,
										resultText: fin.resultText,
										errorSummary: fin.errorSummary,
										outcome: fin.outcome,
										executionFacts: fin.executionFacts,
										setFinishedAt: true,
									},
								);
								if (!moved) return;
								const evType: RuntimeEventType =
									fin.status === "completed"
										? "run.completed"
										: fin.status === "cancelled"
											? "run.cancelled"
											: "run.failed";
								this.emit(
									subagentSessionId,
									evType,
									{
										runId: subagentRunId,
										role: input.role,
										outcome: fin.outcome,
										stopCause: fin.stopCause,
										...(fin.errorSummary ? { errorSummary: this.redactor.text(fin.errorSummary, 400) } : {}),
									},
									subagentRunId,
								);
							} finally {
								this.activeSubagentControllers.delete(subagentController);
								this.activeOperations.delete(opPromise);
								finishOp();
							}
						},
					},
				};
			},
		};
	}

	private notifyListeners(event: RuntimeEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// Observer errors must not break runtime state transitions.
			}
		}
	}

	private getBinding(sessionId: string): ResolvedBinding {
		const existing = this.bindings.get(sessionId);
		if (existing) return existing;
		return {
			tools: [],
			limits: this.defaultLimits,
			model: this.defaultModel,
			authSource: this.defaultAuthSource,
			streamFn: this.defaultStreamFn,
			fetch: this.defaultFetch,
			questionTtlMs: this.defaultQuestionTtlMs,
		};
	}

	subscribe(listener: RuntimeEventListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Subscribe to coalesced, whole-buffer redacted ephemeral text previews for user-initiated
	 * root secretary runs only. Never persists per-token chunks to SQLite and never emits thinking,
	 * tool calls, system notices, or quiet scheduled-run text.
	 */
	subscribeStream(listener: RuntimeStreamListener): () => void {
		this.streamListeners.add(listener);
		return () => this.streamListeners.delete(listener);
	}

	private isStreamEligible(sessionId: string, runId: string): boolean {
		if (this.streamListeners.size === 0) return false;
		const session = this.store.getSession(sessionId);
		if (!session || session.role !== "secretary" || session.parentSessionId !== undefined) return false;
		const run = this.store.getRun(sessionId, runId);
		return run !== undefined && run.inputKind === "user" && run.triggerChainId === undefined;
	}

	private dispatchStream(event: RuntimeStreamEvent): void {
		for (const listener of this.streamListeners) {
			try {
				listener(event);
			} catch {
				// Keep runtime execution isolated from UI listener errors.
			}
		}
	}

	private emitStreamPreview(sessionId: string, runId: string, rawText: string): void {
		if (!this.isStreamEligible(sessionId, runId)) return;
		const redacted = this.redactor.text(rawText, 64_000);
		if (!redacted) return;
		const STREAM_INTERVAL_MS = 50;
		const now = Date.now();
		let state = this.streamStates.get(runId);
		if (!state) {
			state = { sessionId, runId, lastEmitAt: 0, latestText: redacted, emitted: false };
			this.streamStates.set(runId, state);
		}
		state.latestText = redacted;
		const elapsed = now - state.lastEmitAt;
		if (elapsed >= STREAM_INTERVAL_MS) {
			if (state.timer) {
				clearTimeout(state.timer);
				state.timer = undefined;
			}
			state.lastEmitAt = now;
			state.emitted = true;
			this.dispatchStream({ sessionId, runId, phase: "streaming", text: redacted });
			return;
		}
		if (!state.timer) {
			const delay = Math.max(1, STREAM_INTERVAL_MS - elapsed);
			state.timer = setTimeout(() => {
				const cur = this.streamStates.get(runId);
				if (!cur) return;
				cur.timer = undefined;
				cur.lastEmitAt = Date.now();
				cur.emitted = true;
				this.dispatchStream({
					sessionId: cur.sessionId,
					runId: cur.runId,
					phase: "streaming",
					text: cur.latestText,
				});
			}, delay);
		}
	}

	private clearStreamPreview(sessionId: string, runId: string): void {
		const state = this.streamStates.get(runId);
		if (!state) return;
		if (state.timer) clearTimeout(state.timer);
		this.streamStates.delete(runId);
		if (state.emitted) {
			this.dispatchStream({ sessionId, runId, phase: "clear", text: "" });
		}
	}

	/**
	 * Side-effect-free recovery:
	 * - Expires overdue pending/unconsumed approval requests cleanly.
	 * - Transitions orphaned `running` runs to `interrupted`.
	 * - Preserves `waiting_input`, `waiting_approval`, `ready`, and `queued` untouched.
	 */
	recover(): RecoverySummary {
		this.assertWritable();
		const expiredRequests = this.expireDueRequests();
		this.invalidateAllStaleApprovals();
		let interruptedRuns = 0;
		let unknownToolExecutions = 0;
		for (const run of this.store.listRunsByStatus("running")) {
			if (this.activeByRun.has(run.id)) continue;
			const updated = this.store.transitionRunStatus(run.sessionId, run.id, ["running"], "interrupted", {
				expectedEpoch: run.epoch,
				errorSummary: "Process exited while run was active.",
			});
			if (!updated) continue;
			interruptedRuns++;
			this.emit(run.sessionId, "run.interrupted", { runId: run.id, epoch: run.epoch }, run.id);
		}
		// Mark unfinished `intent` rows with `replay_policy='never'` on interrupted runs as `unknown` (pure local check).
		for (const run of this.store.listRunsByStatus("interrupted")) {
			for (const exec of this.store.listUnfinishedToolExecutions(run.sessionId, run.id)) {
				if (exec.status === "intent" && exec.replayPolicy === "never" && !exec.retryAllowed) {
					const note =
						"Interrupted after durable intent write; replay policy is NEVER. Explicit verification required.";
					if (this.store.markToolUnknown(run.id, exec.toolCallId, note)) {
						unknownToolExecutions++;
						this.emit(
							run.sessionId,
							"tool.unknown",
							{ toolCallId: exec.toolCallId, toolName: exec.toolName, replayPolicy: "never" },
							run.id,
						);
					}
				}
			}
		}
		return {
			interruptedRuns,
			readyRuns: this.store.countRunsByStatus(["ready"]),
			waitingRuns: this.store.countRunsByStatus(["waiting_input", "waiting_approval"]),
			expiredRequests,
			unknownToolExecutions,
			queuedRuns: this.store.countRunsByStatus(["queued"]),
		};
	}

	private createProgressGuard(binding: ResolvedBinding): RunProgressGuard {
		const recoveryKeyByToolName = new Map<string, (args: unknown) => string | undefined>();
		const refScopeByToolName = new Map<
			string,
			(args: unknown, details?: unknown) => { container: string; runId?: string } | undefined
		>();
		for (const spec of binding.tools) {
			if (spec.getRecoveryKey) {
				recoveryKeyByToolName.set(spec.tool.name, spec.getRecoveryKey);
			}
			if (spec.getRefLookupScope) {
				refScopeByToolName.set(spec.tool.name, spec.getRefLookupScope);
			}
		}
		// `history_read` is attached dynamically in buildWrappedTools (not always present in binding.tools).
		if (!refScopeByToolName.has(HISTORY_READ_TOOL_NAME)) {
			refScopeByToolName.set(HISTORY_READ_TOOL_NAME, () => ({ container: "self" }));
		}
		return new RunProgressGuard(binding.progressPolicy, {
			resolveRecoveryKey:
				recoveryKeyByToolName.size > 0
					? (toolName, args) => recoveryKeyByToolName.get(toolName)?.(args)
					: undefined,
			resolveRefScope: (toolName, args, details) => refScopeByToolName.get(toolName)?.(args, details),
			formatText: (raw, maxChars) => this.redactor.text(raw, maxChars),
		});
	}

	private expireDueRequests(): number {
		const expired = this.store.expireDuePendingRequests(this.now());
		for (const req of expired) {
			this.emit(
				req.sessionId,
				"ask.expired",
				{ askId: req.id, kind: req.kind, toolCallId: req.toolCallId },
				req.runId,
			);
			const run = this.store.getRun(req.sessionId, req.runId);
			if (!run) continue;
			if (run.status === "waiting_input" || run.status === "waiting_approval") {
				if (run.epoch !== req.epoch) continue;
				const reason =
					req.kind === "question"
						? "Question expired before user replied."
						: "Approval request expired before user decided.";
				const stored = this.store.appendMessage(
					req.sessionId,
					makeErrorToolResult(req.toolCallId, req.toolName, reason, "REQUEST_EXPIRED", this.now()),
					req.runId,
					this.getBinding(req.sessionId).authSource,
				);
				this.store.setPendingResultMessageId(req.id, stored.id);
				this.fillMissingToolResults(req.sessionId, req.runId, reason);
				const expGuard = this.createProgressGuard(this.getBinding(req.sessionId));
				const expMsgs = this.store.listMessages(req.sessionId).filter((m) => m.runId === req.runId);
				expGuard.hydrateFromRunHistory(expMsgs, this.store.listToolExecutions(req.sessionId, req.runId), false);
				const expFacts = expGuard.buildFacts({
					stopCause: "error",
					inputKind: run.inputKind,
					finalText: run.resultText ?? "",
					providerRequestsUsed: run.providerRequestsUsed,
					plan: this.store.getRunPlan(req.sessionId, req.runId),
					overrideOutcome: "blocked",
				});
				this.store.transitionRunStatus(req.sessionId, req.runId, ["waiting_input", "waiting_approval"], "failed", {
					expectedEpoch: req.epoch,
					errorSummary: reason,
					outcome: expFacts.outcome,
					executionFacts: expFacts,
					setFinishedAt: true,
				});
				this.discardRemainingInputs(req.sessionId, req.runId);
				this.emit(
					req.sessionId,
					"run.failed",
					{
						errorSummary: reason,
						code: "REQUEST_EXPIRED",
						outcome: expFacts.outcome,
						stopCause: expFacts.stopCause,
						deliverable: expFacts.deliverable,
					},
					req.runId,
				);
			}
		}
		return expired.length;
	}

	createSession(options: CreateSessionOptions = {}): SessionRecord {
		this.assertWritable();
		if (options.parentSessionId !== undefined && !this.store.getSession(options.parentSessionId)) {
			throw new Error(`Parent session "${options.parentSessionId}" not found.`);
		}
		const id = options.id?.trim() || `sess_${randomUUID()}`;
		const model = options.model ?? this.defaultModel;
		const tools = normalizeTools(options.tools);
		const { session, event } = this.store.createSession({
			id,
			title: options.title,
			systemPrompt: options.systemPrompt,
			role: options.role,
			parentSessionId: options.parentSessionId,
			originMessageId: options.originMessageId,
			originRunId: options.originRunId,
			modelProvider: model.provider,
			modelId: model.id,
			modelApi: model.api,
			modelBaseUrl: model.baseUrl || undefined,
		});
		this.bindings.set(session.id, {
			tools,
			limits: options.limits ?? this.defaultLimits,
			models: options.models,
			model,
			authSource: options.authSource ?? this.defaultAuthSource,
			streamFn: options.streamFn ?? this.defaultStreamFn,
			fetch: options.fetch ?? this.defaultFetch,
			questionTtlMs: options.questionTtlMs ?? this.defaultQuestionTtlMs,
			enableHistoryRead: options.enableHistoryRead,
			enableExecutionPlan: options.enableExecutionPlan,
			progressPolicy: options.progressPolicy,
			contextStrategy: options.contextStrategy,
			getContextViewMessages: options.getContextViewMessages,
			projectMessageForView: options.projectMessageForView,
			includeHistoryRun: options.includeHistoryRun,
			shouldEndAfterToolBatch: options.shouldEndAfterToolBatch || undefined,
		});
		this.notifyListeners(event);
		return session;
	}

	configureSession(sessionId: string, binding: SessionExecutionBinding): void {
		this.assertWritable();
		if (!this.store.getSession(sessionId)) {
			throw new Error(`Session "${sessionId}" not found.`);
		}
		const prev = this.getBinding(sessionId);
		this.bindings.set(sessionId, {
			tools: binding.tools !== undefined ? normalizeTools(binding.tools) : prev.tools,
			limits: binding.limits ?? prev.limits,
			models: binding.models ?? prev.models,
			model: binding.model ?? prev.model,
			authSource: binding.authSource ?? prev.authSource,
			streamFn: binding.streamFn ?? prev.streamFn,
			fetch: binding.fetch ?? prev.fetch,
			questionTtlMs: binding.questionTtlMs ?? prev.questionTtlMs,
			enableHistoryRead: binding.enableHistoryRead ?? prev.enableHistoryRead,
			enableExecutionPlan: binding.enableExecutionPlan ?? prev.enableExecutionPlan,
			progressPolicy: binding.progressPolicy ?? prev.progressPolicy,
			contextStrategy: binding.contextStrategy !== undefined ? binding.contextStrategy : prev.contextStrategy,
			getContextViewMessages:
				binding.getContextViewMessages !== undefined ? binding.getContextViewMessages : prev.getContextViewMessages,
			projectMessageForView:
				binding.projectMessageForView !== undefined ? binding.projectMessageForView : prev.projectMessageForView,
			includeHistoryRun:
				binding.includeHistoryRun !== undefined ? binding.includeHistoryRun : prev.includeHistoryRun,
			shouldEndAfterToolBatch:
				binding.shouldEndAfterToolBatch === false
					? undefined
					: binding.shouldEndAfterToolBatch !== undefined
						? binding.shouldEndAfterToolBatch
						: prev.shouldEndAfterToolBatch,
		});
	}

	getSession(sessionId: string): SessionRecord | undefined {
		this.assertOpen();
		return this.store.getSession(sessionId);
	}

	listSessions(filter?: ListSessionsFilter): SessionRecord[] {
		this.assertOpen();
		return this.store.listSessions(filter);
	}

	renameSession(sessionId: string, title: string): boolean {
		this.assertOpen();
		return this.store.updateSessionTitle(sessionId, title);
	}

	async deleteSession(sessionId: string): Promise<boolean> {
		this.assertWritable();
		const session = this.store.getSession(sessionId);
		if (!session) return false;
		const children = this.store.listSessions({ parentSessionId: sessionId });
		const targetIds = [...children.map((c) => c.id), sessionId];
		const targetSet = new Set(targetIds);

		const settlePromises: Promise<unknown>[] = [];
		for (const sid of targetIds) {
			const compactCtrl = this.compactingSessions.get(sid);
			if (compactCtrl) compactCtrl.abort("session_deleted");
			const compactPromise = this.compactingPromises.get(sid);
			if (compactPromise) settlePromises.push(compactPromise);
			const recoverPromise = this.recoveringPromises.get(sid);
			if (recoverPromise) settlePromises.push(recoverPromise);

			const runs = this.store.listRuns(sid);
			for (const r of runs) {
				if (
					r.status === "running" ||
					r.status === "queued" ||
					r.status === "ready" ||
					r.status === "waiting_input" ||
					r.status === "waiting_approval" ||
					r.status === "interrupted"
				) {
					this.stopRun(sid, r.id);
				}
			}
		}
		for (const ctx of this.activeByRun.values()) {
			if (!targetSet.has(ctx.sessionId)) continue;
			ctx.cancelled = true;
			ctx.abortController.abort("session_deleted");
			if (ctx.agent.hasQueuedMessages()) ctx.agent.clearAllQueues();
			ctx.agent.abort();
			settlePromises.push(ctx.promise);
		}
		if (settlePromises.length > 0) {
			await Promise.allSettled(settlePromises);
		}

		for (const [runId, state] of Array.from(this.streamStates.entries())) {
			if (targetSet.has(state.sessionId)) {
				if (state.timer) clearTimeout(state.timer);
				this.streamStates.delete(runId);
			}
		}
		for (const sid of targetIds) {
			this.foldedRefsBySession.delete(sid);
			this.bindings.delete(sid);
			this.activatedSessions.delete(sid);
		}
		return this.store.deleteSession(sessionId);
	}

	getLatestRun(sessionId: string): RunRecord | undefined {
		this.assertOpen();
		return this.store.getLatestRunForSession(sessionId);
	}

	getRunBySourceEvent(sessionId: string, sourceEventId: number): RunRecord | undefined {
		this.assertOpen();
		return this.store.getRunBySourceEvent(sessionId, sourceEventId);
	}

	getLatestMessageId(): number | undefined {
		this.assertOpen();
		return this.store.getLatestMessageId();
	}

	getLatestEventId(): number | undefined {
		this.assertOpen();
		return this.store.getLatestEventId();
	}

	getRunAcceptEventId(sessionId: string, runId: string): number | undefined {
		this.assertOpen();
		return this.store.getRunAcceptEventId(sessionId, runId);
	}

	getLastUserMessageId(sessionId: string, runId?: string): number | undefined {
		this.assertOpen();
		return this.store.getLastUserMessageId(sessionId, runId);
	}

	countConsecutiveNoticeRuns(sessionId: string, limit = 100, triggerChainId?: string): number {
		this.assertOpen();
		return this.store.countConsecutiveNoticeRuns(sessionId, limit, triggerChainId);
	}

	listRunsByTriggerChain(triggerChainId: string): RunRecord[] {
		this.assertOpen();
		return this.store.listRunsByTriggerChain(triggerChainId);
	}

	listUndeliveredChildEvents(filter?: UndeliveredChildEventFilter): RuntimeEvent[] {
		this.assertOpen();
		return this.store.listUndeliveredChildEvents(filter);
	}

	getHistory(sessionId: string): StoredMessageRecord[] {
		this.assertOpen();
		return this.store.listMessages(sessionId);
	}

	getRecentHistory(sessionId: string, limit: number): StoredMessageRecord[] {
		this.assertOpen();
		return this.store.listRecentMessages(sessionId, limit);
	}

	countMessages(sessionId: string): number {
		this.assertOpen();
		return this.store.countMessages(sessionId);
	}

	getMessagesByIds(ids: readonly number[]): Map<number, StoredMessageRecord> {
		this.assertOpen();
		return this.store.getMessagesByIds(ids);
	}

	getMessageById(messageId: number): StoredMessageRecord | undefined {
		this.assertOpen();
		return this.store.getMessageById(messageId);
	}

	getDatabase(): import("node:sqlite").DatabaseSync {
		this.assertOpen();
		return this.store.getDatabase();
	}

	getRedactor(): Redactor {
		this.assertOpen();
		return this.redactor;
	}

	getSessionSummary(sessionId: string): SessionSummaryState | undefined {
		this.assertOpen();
		return this.store.getSessionSummary(sessionId);
	}

	/**
	 * Manually compact older conversation history for an idle session using the same
	 * incremental compaction planner & validator as automatic budget compaction.
	 */
	async compactSession(
		sessionId: string,
	): Promise<{ ok: boolean; error?: string; summaryRevision?: number; coveredMessageCount?: number }> {
		this.assertWritable();
		const session = this.store.getSession(sessionId);
		if (!session) {
			return { ok: false, error: "会话不存在。" };
		}
		if (this.compactingSessions.has(sessionId)) {
			return { ok: false, error: "当前会话正在压缩中，请稍候。" };
		}
		if (this.recoveringSessions.has(sessionId)) {
			return { ok: false, error: "当前会话正在恢复中，请稍候。" };
		}
		const runs = this.store.listRuns(sessionId);
		const hasActive = runs.some(
			(r) =>
				r.status === "running" ||
				r.status === "ready" ||
				r.status === "queued" ||
				r.status === "waiting_input" ||
				r.status === "waiting_approval",
		);
		if (hasActive) {
			return { ok: false, error: "当前对话有进行中或排队中的任务，请等待完成后再压缩。" };
		}
		const binding = this.bindings.get(sessionId);
		if (!binding) {
			return { ok: false, error: "当前会话尚未绑定模型连接。" };
		}
		const stored = this.store.listMessages(sessionId);
		if (stored.length <= DEFAULT_KEEP_RECENT_MESSAGES) {
			return { ok: false, error: "当前对话历史较短，暂无可压缩的较早消息。" };
		}
		const refByMsg = new WeakMap<AgentMessage, ToolResultRefInfo>();
		const sourceByMsg = new WeakMap<AgentMessage, MessageSourceInfo>();
		const messages: AgentMessage[] = stored.map((row) => {
			const msg = row.message;
			refByMsg.set(msg, { messageId: row.id, ref: formatToolResultRef(row.id) });
			sourceByMsg.set(msg, { sourceKind: row.sourceKind ?? "unknown" });
			return msg;
		});
		const prev = this.store.getSessionSummary(sessionId);
		const useFastSummarizer = !binding.streamFn && this.summarizerModel !== undefined;
		const model = useFastSummarizer ? this.summarizerModel! : binding.model;
		const maxChunkInputChars =
			typeof model.contextWindow === "number" && model.contextWindow > 0
				? Math.max(1_000, Math.min(DEFAULT_MAX_CHUNK_INPUT_CHARS, Math.floor(model.contextWindow * 1.5)))
				: DEFAULT_MAX_CHUNK_INPUT_CHARS;
		const plan = planIncrementalCompaction({
			messages,
			resolveRef: (m) => refByMsg.get(m),
			resolveMessageSource: (m) => sourceByMsg.get(m),
			previousSummary: prev,
			keepRecentMessages: DEFAULT_KEEP_RECENT_MESSAGES,
			maxChunkInputChars,
			minSliceChars: DEFAULT_MIN_COMPACTION_SLICE_CHARS,
		});
		if (!plan) {
			return { ok: false, error: "没有新的较早历史内容需要压缩。" };
		}
		const outputReserve =
			typeof model.maxTokens === "number" && model.maxTokens > 0 ? Math.min(1_024, model.maxTokens) : 1_024;
		const summaryContext = normalizeContext({
			messages: [{ role: "user", content: [{ type: "text", text: plan.summaryPrompt }], timestamp: this.now() }],
		});
		const effectiveOutputTokens = clampMaxTokensToContext(model, summaryContext, outputReserve);
		if (effectiveOutputTokens < 128) {
			return { ok: false, error: "当前模型上下文预算不足以生成摘要。" };
		}
		const models = useFastSummarizer
			? (this.summarizerModels ?? binding.models ?? this.models)
			: (binding.models ?? this.models);
		const streamFn: StreamFn | undefined =
			binding.streamFn ??
			(models
				? (m, context, streamOptions) =>
						models.streamSimple(
							m,
							context,
							binding.fetch ? { ...streamOptions, fetch: binding.fetch } : streamOptions,
						)
				: undefined);
		if (!streamFn) {
			return { ok: false, error: "当前会话未配置可用的模型流通道。" };
		}

		const controller = new AbortController();
		let finishOp!: () => void;
		const opPromise = new Promise<void>((resolve) => {
			finishOp = resolve;
		});
		this.compactingSessions.set(sessionId, controller);
		this.compactingPromises.set(sessionId, opPromise);
		this.activeOperations.add(opPromise);
		try {
			let resultMsg: AssistantMessage;
			try {
				const stream = await streamFn(model, summaryContext, {
					maxTokens: outputReserve,
					signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
				});
				resultMsg = await stream.result();
			} catch (err) {
				if (this.closed || this.closing || controller.signal.aborted) {
					return { ok: false, error: "压缩已取消（运行时正在关闭）。" };
				}
				const msg = err instanceof Error ? err.message : String(err);
				return { ok: false, error: `压缩请求失败：${this.redactor.text(msg, 200)}` };
			}
			if (this.closed || this.closing || controller.signal.aborted) {
				return { ok: false, error: "压缩已取消（运行时正在关闭）。" };
			}
			if (resultMsg.stopReason !== "stop") {
				return { ok: false, error: `压缩摘要未正常完成（${resultMsg.stopReason}）。` };
			}
			const rawText = this.redactor.text(
				resultMsg.content
					.filter((b): b is { type: "text"; text: string } => b.type === "text")
					.map((b) => b.text)
					.join(""),
			);
			const validated = validateCompactionResult({
				rawSummaryText: rawText,
				coveredSliceChars: plan.coveredSliceChars,
				maxSummaryChars: DEFAULT_MAX_SUMMARY_CHARS,
			});
			if (!validated.ok) {
				return { ok: false, error: `压缩摘要校验未通过（${validated.reason}）。` };
			}
			const nextState: SessionSummaryState = {
				summaryText: validated.summaryText,
				coveredUpToMessageId: plan.coveredUpToMessageId,
				sourceModel: `${model.provider}/${model.id}`,
				inputAnchors: plan.inputAnchors,
				evidenceRefs: plan.evidenceRefs,
				meta: plan.meta,
				revision: plan.previousRevision + 1,
				updatedAt: this.now(),
			};
			const saved = this.store.upsertSessionSummary(sessionId, nextState);
			if (!saved) {
				return { ok: false, error: "摘要保存失败（已有更新的压缩版本）。" };
			}
			this.pruneFoldedRefs(sessionId, nextState.coveredUpToMessageId);
			this.emit(sessionId, "context.compacted", {
				trigger: "manual",
				revision: nextState.revision,
				coveredUpToMessageId: nextState.coveredUpToMessageId,
				coveredMessageCount: plan.coveredMessageCount,
				coveredSliceChars: plan.coveredSliceChars,
				summaryChars: nextState.summaryText.length,
			});
			return {
				ok: true,
				summaryRevision: nextState.revision,
				coveredMessageCount: plan.coveredMessageCount,
			};
		} finally {
			this.compactingSessions.delete(sessionId);
			this.compactingPromises.delete(sessionId);
			this.activeOperations.delete(opPromise);
			finishOp();
			if (!this.closed && !this.closing) {
				this.pumpQueues();
			}
		}
	}

	/** Return the persisted on-demand working plan for a specific run, if the agent created one. */
	getRunPlan(sessionId: string, runId: string): ExecutionPlan | undefined {
		this.assertOpen();
		return this.store.getRunPlan(sessionId, runId);
	}

	/** Return the persisted factual execution summary/outcome for a specific run, if recorded. */
	getRunFacts(sessionId: string, runId: string): RunExecutionFacts | undefined {
		this.assertOpen();
		return this.store.getRun(sessionId, runId)?.executionFacts;
	}

	/** Emit a persisted `delegation.limit_reached` event (used when rework or auto-review caps hit). */
	recordDelegationEvent(
		sessionId: string,
		type: "delegation.limit_reached" | "progress.stopped",
		payload: Record<string, unknown>,
		runId?: string,
	): RuntimeEvent {
		this.assertWritable();
		return this.emit(sessionId, type, payload, runId);
	}

	/** Collect the connected subgraph of runs and edges reachable from `seedRunIds`. */
	private collectLineageComponent(seedRunIds: readonly string[]): {
		runs: RunRecord[];
		edges: RunEdgeRecord[];
	} {
		const visitedRuns = new Set<string>();
		const edgeMap = new Map<string, RunEdgeRecord>();
		let frontier = Array.from(new Set(seedRunIds.filter(Boolean)));
		while (frontier.length > 0) {
			for (const id of frontier) visitedRuns.add(id);
			const foundEdges = this.store.listRunEdgesForRuns(frontier);
			const nextFrontier: string[] = [];
			for (const e of foundEdges) {
				const key = `${e.fromRunId}\0${e.toRunId}\0${e.kind}`;
				if (!edgeMap.has(key)) edgeMap.set(key, e);
				if (!visitedRuns.has(e.fromRunId)) nextFrontier.push(e.fromRunId);
				if (!visitedRuns.has(e.toRunId)) nextFrontier.push(e.toRunId);
			}
			frontier = Array.from(new Set(nextFrontier));
		}
		const runs = this.store.listRunsByIds(Array.from(visitedRuns));
		return { runs, edges: Array.from(edgeMap.values()) };
	}

	/** Derive single-source lineage/freshness/dependencyGate/sideEffects for one or more runs. */
	getRunLineageMap(seedRunIds: readonly string[]): Map<string, RunLineageInfo> {
		this.assertOpen();
		if (seedRunIds.length === 0) return new Map();
		const { runs, edges } = this.collectLineageComponent(seedRunIds);
		const execMap = new Map<string, ToolExecutionRecord[]>();
		for (const r of runs) {
			execMap.set(r.id, this.store.listToolExecutions(r.sessionId, r.id));
		}
		return deriveRunLineageMap({ runs, edges, toolExecutionsByRun: execMap });
	}

	getRunLineage(sessionId: string, runId: string): RunLineageInfo | undefined {
		this.assertOpen();
		const run = this.store.getRun(sessionId, runId);
		if (!run) return undefined;
		return this.getRunLineageMap([runId]).get(runId);
	}

	listRunEdgesForRuns(runIds: readonly string[]): RunEdgeRecord[] {
		this.assertOpen();
		return this.store.listRunEdgesForRuns(runIds);
	}

	/** Extract verified file artifacts delivered by a Worker run (or whole session). */
	getDeliveredArtifacts(sessionId: string, runId?: string): DeliveredArtifact[] {
		this.assertOpen();
		return extractDeliveredArtifacts(this.store.listMessages(sessionId), runId);
	}

	/** Return the canonical `msg:<id>` reference for a run's final/partial assistant text reply. */
	getRunOutputRef(
		sessionId: string,
		runId: string,
	): { messageId: number; ref: string; totalChars: number } | undefined {
		this.assertOpen();
		const found = findRunOutputMessageRef(this.store.listMessages(sessionId), runId);
		if (!found) return undefined;
		return { messageId: found.messageId, ref: found.ref, totalChars: found.totalChars };
	}

	/** Honest recall coverage derived from Secretary's persisted `session_read` toolResults. */
	getReviewCoverage(
		secretarySessionId: string,
		targetSessionId: string,
		ref: string,
		totalChars: number,
	): ReviewCoverage {
		this.assertOpen();
		return computeReviewCoverage(this.store.listMessages(secretarySessionId), targetSessionId, ref, totalChars);
	}

	/** Compute the bounded upstream deliverable view text for a run's `depends_on` edges. */
	private buildUpstreamHandoffText(runId: string): string {
		const edges = this.store
			.listRunEdgesForRuns([runId])
			.filter((e) => e.kind === "depends_on" && e.fromRunId === runId);
		if (edges.length === 0) return "";
		const lineageMap = this.getRunLineageMap([runId, ...edges.map((e) => e.toRunId)]);
		const snapshots: UpstreamDeliverableSnapshot[] = [];
		for (const e of edges) {
			const depRun = this.store.getRun(e.toSessionId, e.toRunId);
			if (!depRun) continue;
			const depSession = this.store.getSession(e.toSessionId);
			const depHistory = this.store.listMessages(e.toSessionId);
			const outRef = findRunOutputMessageRef(depHistory, depRun.id);
			const artifacts = extractDeliveredArtifacts(depHistory, depRun.id);
			const depLineage = lineageMap.get(depRun.id);
			snapshots.push({
				sessionId: e.toSessionId,
				title: depSession?.title,
				runId: depRun.id,
				status: depRun.status,
				outcome: depRun.outcome,
				freshness: depLineage?.freshness ?? "fresh",
				outputRef: outRef?.ref,
				resultText: depRun.resultText ?? outRef?.text,
				artifacts,
				openGaps: depRun.executionFacts?.openGaps ?? [],
			});
		}
		return formatUpstreamContextView(snapshots);
	}

	private pruneFoldedRefs(sessionId: string, coveredUpToMessageId: number): void {
		const refs = this.foldedRefsBySession.get(sessionId);
		if (!refs) return;
		for (const ref of refs) {
			const match = /^msg:([1-9]\d*)$/.exec(ref);
			if (match && Number(match[1]) <= coveredUpToMessageId) {
				refs.delete(ref);
			}
		}
		if (refs.size === 0) {
			this.foldedRefsBySession.delete(sessionId);
		}
	}

	private getNextEligibleQueuedRun(sessionId: string): RunRecord | undefined {
		const queued = this.store.listQueuedRuns(sessionId);
		if (queued.length === 0) return undefined;
		for (const candidate of queued) {
			const deps = this.store
				.listRunEdgesForRuns([candidate.id])
				.filter((e) => e.kind === "depends_on" && e.fromRunId === candidate.id);
			if (deps.length === 0) return candidate;
			const lineage = this.getRunLineageMap([candidate.id]).get(candidate.id);
			if (lineage?.dependencyGate === "satisfied") return candidate;
		}
		return undefined;
	}

	/** Validate `dependsOn`/`supersedes` refs exist and resolve cleanly before creating a run. */
	private validateEdgeRefs(
		refs: readonly RunRef[] | undefined,
		label: string,
	): Array<{ sessionId: string; runId: string }> {
		if (!refs || refs.length === 0) return [];
		const out: Array<{ sessionId: string; runId: string }> = [];
		const seen = new Set<string>();
		for (const ref of refs) {
			if (!ref.sessionId || !ref.runId || seen.has(ref.runId)) continue;
			const existing = this.store.getRun(ref.sessionId, ref.runId);
			if (!existing) {
				throw new Error(`Invalid ${label} reference: run "${ref.runId}" not found in session "${ref.sessionId}".`);
			}
			seen.add(ref.runId);
			out.push({ sessionId: existing.sessionId, runId: existing.id });
		}
		return out;
	}

	/**
	 * Strictly session-scoped, paginated recall of an already-persisted (sanitized) `toolResult`.
	 * Requires stable `ref: "msg:<id>"` or composite `(runId, toolCallId)` — never bare `toolCallId`.
	 */
	readStoredToolResult(
		sessionId: string,
		query: ToolResultRecallQuery,
		paging: ToolResultRecallPaging = {},
	): ToolResultRecallResponse {
		this.assertOpen();
		const normalized = normalizeRecallQuery(query);
		if (!normalized.ok) {
			return { ok: false, code: "INVALID_REF", error: normalized.error };
		}
		const record = this.store.getToolResultMessage(sessionId, normalized);
		if (!record) {
			return {
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
				error: "Tool result not found in the authorized session scope.",
			};
		}
		return {
			ok: true,
			view: buildToolResultRecallView(record, paging, this.redactor),
		};
	}

	private listSessionRecallRefs(
		sessionId: string,
		limit = DEFAULT_RECALL_AVAILABLE_REFS_LIMIT,
	): RecallAvailableRefSummary[] {
		const history = this.store.listMessages(sessionId);
		const refs: RecallAvailableRefSummary[] = [];
		for (let i = history.length - 1; i >= 0 && refs.length < limit; i--) {
			const row = history[i]!;
			if (row.role === "system" || row.role === "user") continue;
			const m = row.message as { role: string; toolName?: string; isError?: boolean; content?: unknown };
			const txt = row.role === "toolResult" ? extractToolResultText(m as ToolResultMessage) : extractMessageText(m);
			if (txt.length === 0) continue;
			refs.push({
				ref: formatToolResultRef(row.id),
				...(row.runId ? { runId: row.runId } : {}),
				role: row.role,
				toolName: row.role === "toolResult" ? (m.toolName ?? "unknown") : row.role,
				...(row.role === "toolResult" ? { isError: Boolean(m.isError) } : {}),
				chars: Array.from(txt).length,
			});
		}
		return refs;
	}

	getRun(sessionId: string, runId: string): RunRecord | undefined {
		this.assertOpen();
		return this.store.getRun(sessionId, runId);
	}

	listRuns(sessionId: string): RunRecord[] {
		this.assertOpen();
		return this.store.listRuns(sessionId);
	}

	listRunsBySessionIds(sessionIds: readonly string[]): Map<string, RunRecord[]> {
		this.assertOpen();
		return this.store.listRunsBySessionIds(sessionIds);
	}

	getActiveWorkloadSummary(): {
		runningCount: number;
		queuedCount: number;
		pendingCount: number;
		interruptedCount: number;
		affectedSessionIds: string[];
		sigParts: string[];
	} {
		this.assertOpen();
		if (!this.readOnly) {
			this.expireDueRequests();
		}
		return this.store.getActiveWorkloadSummary();
	}

	listInputs(sessionId: string, runId?: string): RunInputRecord[] {
		this.assertOpen();
		return this.store.listInputs(sessionId, runId);
	}

	getPendingRequests(sessionId?: string, includeResolved = false): PendingRequestRecord[] {
		this.assertOpen();
		if (!this.readOnly) {
			this.expireDueRequests();
		}
		return this.store.listPendingRequests(sessionId, includeResolved);
	}

	getPendingRequestsBySessionIds(
		sessionIds: readonly string[],
		includeResolved = false,
	): Map<string, PendingRequestRecord[]> {
		this.assertOpen();
		if (!this.readOnly) {
			this.expireDueRequests();
		}
		return this.store.listPendingRequestsBySessionIds(sessionIds, includeResolved);
	}

	getToolExecutions(sessionId: string, runId?: string): ToolExecutionRecord[] {
		this.assertOpen();
		return this.store.listToolExecutions(sessionId, runId);
	}

	getToolExecution(runId: string, toolCallId: string): ToolExecutionRecord | undefined {
		this.assertOpen();
		return this.store.getToolExecution(runId, toolCallId);
	}

	listEvents(sessionId: string, runId?: string): RuntimeEvent[] {
		this.assertOpen();
		return this.store.listEvents(sessionId, runId);
	}

	getEventById(eventId: number): RuntimeEvent | undefined {
		this.assertOpen();
		return this.store.getEventById(eventId);
	}

	hasDirectApprovalDelivered(sessionId: string, runId: string, askId: string): boolean {
		this.assertOpen();
		return this.store
			.listEvents(sessionId, runId)
			.some((e) => e.type === "approval.direct_delivered" && e.payload.askId === askId);
	}

	recordDirectApprovalDelivered(sessionId: string, runId: string, askId: string, sourceEventId: number): boolean {
		this.assertWritable();
		return this.store.transaction(() => {
			if (
				this.store
					.listEvents(sessionId, runId)
					.some((e) => e.type === "approval.direct_delivered" && e.payload.askId === askId)
			) {
				return false;
			}
			this.store.appendEvent(sessionId, "approval.direct_delivered", { askId, sourceEventId }, runId);
			return true;
		});
	}

	private assertSupersedesNoUnresolvedEffects(supersedes: readonly RunRef[]): void {
		for (const sup of supersedes) {
			const execs = this.store.listToolExecutions(sup.sessionId, sup.runId);
			const unresolved = findUnresolvedExecution(execs);
			if (unresolved) {
				const err = new Error(
					`APPROVAL_EXECUTION_STARTED: Cannot supersede run "${sup.runId}" because tool "${unresolved.toolName}" (${unresolved.toolCallId}) has unresolved status "${unresolved.status}".`,
				) as Error & { code?: string; runId?: string; toolCallId?: string; execStatus?: string };
				err.code = "APPROVAL_EXECUTION_STARTED";
				err.runId = sup.runId;
				err.toolCallId = unresolved.toolCallId;
				err.execStatus = unresolved.status;
				throw err;
			}
		}
	}

	async waitForRun(sessionId: string, runId: string): Promise<RunRecord | undefined> {
		const live = this.activeByRun.get(runId);
		if (live && live.sessionId === sessionId) {
			await live.promise;
		}
		return this.store.getRun(sessionId, runId);
	}

	async waitForSessionIdle(sessionId: string): Promise<void> {
		while (true) {
			const live = this.activeBySession.get(sessionId);
			if (!live) return;
			await live.promise;
		}
	}

	submit(sessionId: string, prompt: string, options: SubmitRunOptions = {}): SubmitRunResult {
		this.assertWritable();
		if (typeof prompt !== "string" || prompt.trim().length === 0) {
			throw new Error("Prompt must not be empty or whitespace-only.");
		}
		if (!this.store.getSession(sessionId)) {
			throw new Error(`Session "${sessionId}" not found.`);
		}
		this.expireDueRequests();

		const normalizedAdditionalEventIds = Array.from(
			new Set(
				(options.additionalSourceEventIds ?? []).filter(
					(id) => Number.isSafeInteger(id) && id > 0 && id !== options.sourceEventId,
				),
			),
		);
		const allSourceEventIds = [
			...(options.sourceEventId !== undefined ? [options.sourceEventId] : []),
			...normalizedAdditionalEventIds,
		];
		if (allSourceEventIds.length > 0) {
			const matchedRuns = new Map<string, RunRecord>();
			let missingCount = 0;
			for (const eid of allSourceEventIds) {
				const existing = this.store.getRunBySourceEvent(sessionId, eid);
				if (existing) matchedRuns.set(existing.id, existing);
				else missingCount++;
			}
			if (matchedRuns.size === 1 && missingCount === 0) {
				const existingByEvent = Array.from(matchedRuns.values())[0]!;
				return {
					sessionId,
					runId: existingByEvent.id,
					status: existingByEvent.status,
					epoch: existingByEvent.epoch,
					reused: true,
				};
			}
			if (matchedRuns.size > 0) {
				throw new Error(
					`Conflicting sourceEventIds for session "${sessionId}": some event IDs are already bound to existing run(s) (${Array.from(matchedRuns.keys()).join(", ")}).`,
				);
			}
		}

		const runId = options.runId?.trim() || `run_${randomUUID()}`;
		if (options.idempotent && options.runId?.trim()) {
			const existingById = this.store.getRun(sessionId, runId);
			if (existingById) {
				return {
					sessionId,
					runId: existingById.id,
					status: existingById.status,
					epoch: existingById.epoch,
					reused: true,
				};
			}
		}

		this.activatedSessions.add(sessionId);

		const binding = this.getBinding(sessionId);
		const maxTurns = resolveLimit(
			options.limits?.maxTurns ?? binding.limits?.maxTurns ?? this.defaultLimits?.maxTurns,
			DEFAULT_MAX_TURNS,
			"maxTurns",
		);
		const maxToolCalls = resolveLimit(
			options.limits?.maxToolCalls ?? binding.limits?.maxToolCalls ?? this.defaultLimits?.maxToolCalls,
			DEFAULT_MAX_TOOL_CALLS,
			"maxToolCalls",
		);
		const maxNestedToolCalls = resolveOptionalLimit(
			options.limits?.maxNestedToolCalls ??
				binding.limits?.maxNestedToolCalls ??
				this.defaultLimits?.maxNestedToolCalls,
			"maxNestedToolCalls",
		);

		const dependsOn = this.validateEdgeRefs(options.dependsOn, "dependsOn");
		const supersedes = this.validateEdgeRefs(options.supersedes, "supersedes");
		// Authoritative pre-commit check across ALL entry points (independent of whether pending_requests is empty).
		if (supersedes.length > 0) {
			this.assertSupersedesNoUnresolvedEffects(supersedes);
		}
		const depsPending =
			dependsOn.length > 0 &&
			(() => {
				const depMap = this.getRunLineageMap(dependsOn.map((d) => d.runId));
				for (const d of dependsOn) {
					const dr = this.store.getRun(d.sessionId, d.runId);
					const dl = depMap.get(d.runId);
					if (!isRunSatisfiedAsDependency(dr, dl)) return true;
				}
				return false;
			})();

		const blocking = this.store.getBlockingRun(sessionId);
		const slotAvailable = this.canStartRun(sessionId);

		if (
			blocking ||
			this.activeBySession.has(sessionId) ||
			this.compactingSessions.has(sessionId) ||
			this.recoveringSessions.has(sessionId) ||
			!slotAvailable ||
			depsPending
		) {
			const run = this.store.createRun({
				id: runId,
				sessionId,
				status: "queued",
				promptText: prompt,
				maxTurns,
				maxToolCalls,
				...(maxNestedToolCalls !== undefined ? { maxNestedToolCalls } : {}),
				sourceEventId: options.sourceEventId,
				additionalSourceEventIds: normalizedAdditionalEventIds,
				originMessageId: options.originMessageId,
				originRunId: options.originRunId,
				triggerChainId: options.triggerChainId,
				expectedOutput: options.expectedOutput,
				sources: options.sources,
				dependsOn,
				supersedes,
				inputKind: options.inputKind ?? "user",
			});
			this.emit(
				sessionId,
				"run.queued",
				{
					runId,
					epoch: run.epoch,
					inputKind: run.inputKind,
					...(run.sourceEventId !== undefined ? { sourceEventId: run.sourceEventId } : {}),
					...(normalizedAdditionalEventIds.length > 0
						? { additionalSourceEventIds: normalizedAdditionalEventIds }
						: {}),
					...(dependsOn.length > 0 ? { dependsOnRunIds: dependsOn.map((d) => d.runId) } : {}),
					...(supersedes.length > 0 ? { supersedesRunIds: supersedes.map((s) => s.runId) } : {}),
					...(depsPending ? { waitingForDeps: true } : {}),
				},
				runId,
			);
			if (supersedes.length > 0) {
				this.invalidateStaleApprovals([run.id, ...supersedes.map((s) => s.runId)]);
			}
			return { sessionId, runId, status: "queued", epoch: run.epoch };
		}

		const run = this.store.createRun({
			id: runId,
			sessionId,
			status: "running",
			promptText: prompt,
			maxTurns,
			maxToolCalls,
			...(maxNestedToolCalls !== undefined ? { maxNestedToolCalls } : {}),
			sourceEventId: options.sourceEventId,
			additionalSourceEventIds: normalizedAdditionalEventIds,
			originMessageId: options.originMessageId,
			originRunId: options.originRunId,
			triggerChainId: options.triggerChainId,
			expectedOutput: options.expectedOutput,
			sources: options.sources,
			dependsOn,
			supersedes,
			inputKind: options.inputKind ?? "user",
		});
		this.emit(
			sessionId,
			"run.started",
			{
				runId,
				epoch: run.epoch,
				kind: "prompt",
				inputKind: run.inputKind,
				...(run.sourceEventId !== undefined ? { sourceEventId: run.sourceEventId } : {}),
				...(normalizedAdditionalEventIds.length > 0
					? { additionalSourceEventIds: normalizedAdditionalEventIds }
					: {}),
				...(dependsOn.length > 0 ? { dependsOnRunIds: dependsOn.map((d) => d.runId) } : {}),
				...(supersedes.length > 0 ? { supersedesRunIds: supersedes.map((s) => s.runId) } : {}),
			},
			runId,
		);
		if (supersedes.length > 0) {
			this.invalidateStaleApprovals([run.id, ...supersedes.map((s) => s.runId)]);
		}
		this.launchRun(run, "prompt");
		return { sessionId, runId, status: "running", epoch: run.epoch };
	}

	/**
	 * Explicitly kick off eligible `ready` and `queued` runs across sessions (up to `maxConcurrentRuns`).
	 * Once started, subsequent eligible runs advance automatically as earlier runs settle.
	 */
	startPending(): RunRecord[] {
		this.assertWritable();
		this.expireDueRequests();
		for (const sessionId of this.store.listSessionsWithPendingWork()) {
			this.activatedSessions.add(sessionId);
		}
		return this.pumpQueues();
	}

	/**
	 * Explicitly reconcile an `unknown` or unfinished `intent` tool execution on an `interrupted` run.
	 * Scoped strictly to `(sessionId, runId, toolCallId)` so stale/wrong/duplicate calls cannot trigger replay.
	 */
	resolveUnknown(
		sessionId: string,
		runId: string,
		toolCallId: string,
		resolution: ResolveUnknownInput,
	): ResolveUnknownResult {
		this.assertWritable();
		const run = this.store.getRun(sessionId, runId);
		if (!run) {
			return { ok: false, sessionId, runId, toolCallId, reason: "Run not found for this session." };
		}
		if (run.status !== "interrupted") {
			return { ok: false, sessionId, runId, toolCallId, reason: `Run is "${run.status}", not "interrupted".` };
		}
		const exec = this.store.getToolExecution(runId, toolCallId);
		if (!exec || exec.sessionId !== sessionId) {
			return { ok: false, sessionId, runId, toolCallId, reason: "Tool execution not found for this run." };
		}
		if (exec.status !== "unknown" && exec.status !== "intent") {
			return {
				ok: false,
				sessionId,
				runId,
				toolCallId,
				status: exec.status,
				reason: `Tool execution is already resolved (${exec.status}).`,
			};
		}
		const authSource = this.getBinding(sessionId).authSource;

		if (resolution.status === "applied") {
			const msg: ToolResultMessage = {
				role: "toolResult",
				toolCallId,
				toolName: exec.toolName,
				content: [{ type: "text", text: this.redactor.text(resolution.text, 64_000) }],
				details: this.redactor.value(
					resolution.details ?? { reconciled: true, status: "applied" },
					4_096,
					8,
				) as any,
				isError: false,
				timestamp: this.now(),
			};
			const updated = this.store.recordToolOutcomeAtomic({
				id: exec.id,
				sessionId,
				runId,
				toolCallId,
				toolName: exec.toolName,
				argsHash: exec.argsHash,
				argsSummary: exec.argsSummary,
				replayPolicy: exec.replayPolicy,
				status: "completed",
				approvalId: exec.approvalId,
				message: msg,
				authSource,
				isError: false,
				recoveryNote: resolution.note ?? "Reconciled as applied after verification.",
			});
			this.emit(sessionId, "tool.resolved", { toolCallId, toolName: exec.toolName, resolution: "applied" }, runId);
			return { ok: true, sessionId, runId, toolCallId, status: updated.status };
		}

		if (resolution.status === "failed") {
			const safeReason = this.redactor.text(resolution.reason, 2_048);
			const updated = this.store.recordToolOutcomeAtomic({
				id: exec.id,
				sessionId,
				runId,
				toolCallId,
				toolName: exec.toolName,
				argsHash: exec.argsHash,
				argsSummary: exec.argsSummary,
				replayPolicy: exec.replayPolicy,
				status: "error",
				approvalId: exec.approvalId,
				message: makeErrorToolResult(toolCallId, exec.toolName, safeReason, "RECONCILED_FAILED", this.now()),
				authSource,
				isError: true,
				errorSummary: safeReason,
				recoveryNote: resolution.note ?? "Reconciled as failed after verification.",
			});
			this.emit(sessionId, "tool.resolved", { toolCallId, toolName: exec.toolName, resolution: "failed" }, runId);
			return { ok: true, sessionId, runId, toolCallId, status: updated.status };
		}

		// not_applied: either explicitly allow one-time controlled retry on next `resumeRun()`, or record verified absence.
		if (resolution.retry) {
			this.store.allowToolRetry(
				runId,
				toolCallId,
				resolution.note ?? "Verified not applied; authorized for single retry.",
			);
			this.emit(
				sessionId,
				"tool.resolved",
				{ toolCallId, toolName: exec.toolName, resolution: "not_applied_retry" },
				runId,
			);
			return { ok: true, sessionId, runId, toolCallId, status: "intent" };
		}
		const note = resolution.note ?? "已核实未生效，未自动重放。";
		const updated = this.store.recordToolOutcomeAtomic({
			id: exec.id,
			sessionId,
			runId,
			toolCallId,
			toolName: exec.toolName,
			argsHash: exec.argsHash,
			argsSummary: exec.argsSummary,
			replayPolicy: exec.replayPolicy,
			status: "blocked",
			approvalId: exec.approvalId,
			message: makeErrorToolResult(toolCallId, exec.toolName, note, "RECONCILED_NOT_APPLIED", this.now()),
			authSource,
			isError: true,
			recoveryNote: note,
		});
		this.emit(sessionId, "tool.resolved", { toolCallId, toolName: exec.toolName, resolution: "not_applied" }, runId);
		return { ok: true, sessionId, runId, toolCallId, status: updated.status };
	}

	/**
	 * Safely wake a `ready` run OR reconcile and resume an `interrupted` run.
	 * For `interrupted` runs: reuses confirmed receipts, probes `QUERY` intents, retries `SAFE`
	 * intents (subject to current permissions & remaining budget), and blocks on any `UNKNOWN` outcome.
	 */
	async resumeRun(sessionId: string, runId: string): Promise<ResumeRunResult> {
		this.assertWritable();
		if (this.recoveringRuns.has(runId) || this.recoveringSessions.has(sessionId)) {
			return { sessionId, runId, status: "not_resumable", reason: "Session or run is already recovering." };
		}
		this.recoveringRuns.add(runId);
		this.recoveringSessions.add(sessionId);
		let finishOp!: () => void;
		const opPromise = new Promise<void>((r) => {
			finishOp = r;
		});
		this.recoveringPromises.set(sessionId, opPromise);
		this.activeOperations.add(opPromise);
		try {
			return await this.resumeRunInternal(sessionId, runId);
		} finally {
			this.recoveringRuns.delete(runId);
			this.recoveringSessions.delete(sessionId);
			if (this.recoveringPromises.get(sessionId) === opPromise) {
				this.recoveringPromises.delete(sessionId);
			}
			this.activeOperations.delete(opPromise);
			finishOp();
			if (!this.closing && !this.closed) {
				this.pumpQueues();
			}
		}
	}

	private async resumeRunInternal(sessionId: string, runId: string): Promise<ResumeRunResult> {
		this.expireDueRequests();
		const run = this.store.getRun(sessionId, runId);
		if (!run) return { sessionId, runId, status: "not_resumable", reason: "Run not found." };
		if (run.status === "waiting_input" || run.status === "waiting_approval") {
			return { sessionId, runId, status: "waiting", reason: `Run is ${run.status}.` };
		}
		if (this.activeByRun.has(runId) || this.activeBySession.has(sessionId)) {
			return { sessionId, runId, status: "not_resumable", reason: "Session or run is already active." };
		}
		if (this.compactingSessions.has(sessionId)) {
			return { sessionId, runId, status: "not_resumable", reason: "Session is currently compacting." };
		}
		if (!this.canStartRun(sessionId)) {
			return { sessionId, runId, status: "not_resumable", reason: "Concurrency limit reached." };
		}

		if (run.status === "ready") {
			this.activatedSessions.add(sessionId);
			const started = this.startReadyRun(run, { allowDuringRecovery: true });
			return started
				? { sessionId, runId, status: "resumed" }
				: { sessionId, runId, status: "not_resumable", reason: "Run state changed concurrently." };
		}

		if (run.status !== "interrupted") {
			return { sessionId, runId, status: "not_resumable", reason: `Run status is "${run.status}".` };
		}

		const binding = this.getBinding(sessionId);
		const toolSpecsByName = new Map(binding.tools.map((s) => [s.tool.name, s]));
		const lastAssistant = this.getLastAssistant(sessionId);
		const failLimitDuringRecovery = (used: number, max: number): ResumeRunResult => {
			const summary = `Stopped: reached max_tool_calls limit (${used}/${max}).`;
			this.fillMissingToolResults(sessionId, runId, summary);
			this.store.transitionRunStatus(sessionId, runId, ["interrupted"], "failed", {
				expectedEpoch: this.store.getRun(sessionId, runId)!.epoch,
				errorSummary: summary,
				limitKind: "max_tool_calls",
				limitUsed: used,
				limitMax: max,
				setFinishedAt: true,
			});
			this.discardRemainingInputs(sessionId, runId);
			this.emit(sessionId, "run.limit_reached", { kind: "max_tool_calls", used, limit: max }, runId);
			this.pumpQueues();
			return { sessionId, runId, status: "not_resumable", reason: summary };
		};

		const recoveryController = new AbortController();
		this.recoveryControllers.set(runId, recoveryController);
		try {
			const reconcile = await reconcileInterruptedTools(this.toolRunnerDeps(), {
				sessionId,
				runId,
				epoch: run.epoch,
				authSource: binding.authSource,
				assistantMessage: lastAssistant,
				toolSpecsByName,
				signal: recoveryController.signal,
				isClosing: () => this.closing || recoveryController.signal.aborted,
				checkAndChargeBudget: () => {
					const liveRun = this.store.getRun(sessionId, runId)!;
					if (liveRun.toolCallsUsed >= liveRun.maxToolCalls) {
						return {
							ok: false,
							reason: `Execution limit reached: maximum tool calls (${liveRun.maxToolCalls}) exceeded.`,
							code: "LIMIT_REACHED",
						};
					}
					this.store.incrementRunBudget(sessionId, runId, run.epoch, "tool_calls_used");
					return { ok: true };
				},
			});

			if (this.closing || recoveryController.signal.aborted) {
				return {
					sessionId,
					runId,
					status: "not_resumable",
					reason: this.closing ? "Runtime is closing." : "Run cancelled during recovery.",
				};
			}
			if (reconcile.limitReached) {
				const rNow = this.store.getRun(sessionId, runId)!;
				return failLimitDuringRecovery(rNow.toolCallsUsed, rNow.maxToolCalls);
			}
			if (reconcile.unknownToolCalls.length > 0) {
				return {
					sessionId,
					runId,
					status: "blocked_unknown",
					unknownToolCalls: reconcile.unknownToolCalls,
					reason: "One or more tool executions have UNKNOWN outcome and require explicit reconciliation.",
				};
			}

			const freshRun = this.store.getRun(sessionId, runId)!;
			if (!this.hasCompleteToolPairing(sessionId, runId)) {
				// Still missing a toolResult for a call that had no intent row (crashed before intent write).
				const tcList = extractToolCalls(lastAssistant);
				for (const tc of tcList) {
					if (this.closing || recoveryController.signal.aborted) {
						return {
							sessionId,
							runId,
							status: "not_resumable",
							reason: this.closing ? "Runtime is closing." : "Run cancelled during recovery.",
						};
					}
					if (this.store.hasToolResultForRun(runId, tc.id)) continue;
					const spec = toolSpecsByName.get(tc.name);
					if (!spec) {
						return {
							sessionId,
							runId,
							status: "blocked_unknown",
							unknownToolCalls: [
								{
									toolCallId: tc.id,
									toolName: tc.name,
									replayPolicy: "never",
									reason: "Tool unavailable in current session binding.",
								},
							],
							reason: `Tool "${tc.name}" is unavailable in current session binding.`,
						};
					}
					const replay = resolveReplayPolicy(spec);
					if (replay === "never") {
						const note = "Interrupted before receipt; replay policy is NEVER.";
						const tr = makeErrorToolResult(tc.id, tc.name, note, "INTERRUPTED_NO_INTENT", this.now());
						this.store.appendMessage(sessionId, tr, runId, binding.authSource);
					} else {
						const outcome = await executeTrackedTool(this.toolRunnerDeps(), {
							sessionId,
							runId,
							epoch: freshRun.epoch,
							authSource: binding.authSource,
							toolCallId: tc.id,
							spec,
							args: tc.arguments,
							assistantMessage: lastAssistant,
							signal: recoveryController.signal,
							isClosing: () => this.closing || recoveryController.signal.aborted,
							checkAndChargeBudget: () => {
								const liveRun = this.store.getRun(sessionId, runId)!;
								if (liveRun.toolCallsUsed >= freshRun.maxToolCalls) {
									return {
										ok: false,
										reason: `Execution limit reached: maximum tool calls (${freshRun.maxToolCalls}) exceeded.`,
										code: "LIMIT_REACHED",
									};
								}
								this.store.incrementRunBudget(sessionId, runId, freshRun.epoch, "tool_calls_used");
								return { ok: true };
							},
						});
						if (outcome.limitReached) {
							const rNow = this.store.getRun(sessionId, runId)!;
							return failLimitDuringRecovery(rNow.toolCallsUsed, rNow.maxToolCalls);
						}
					}
				}
			}

			if (this.closing || recoveryController.signal.aborted) {
				return {
					sessionId,
					runId,
					status: "not_resumable",
					reason: this.closing ? "Runtime is closing." : "Run cancelled during recovery.",
				};
			}
		} finally {
			this.recoveryControllers.delete(runId);
		}
		if (!this.canStartRun(sessionId)) {
			return { sessionId, runId, status: "not_resumable", reason: "Concurrency limit reached." };
		}

		// Transition interrupted -> running (clearing stale interruption error_summary; event history remains!).
		const latestRun = this.store.getRun(sessionId, runId)!;
		const transitioned = this.store.transitionRunStatus(sessionId, runId, ["interrupted"], "running", {
			expectedEpoch: latestRun.epoch,
			bumpEpoch: true,
			clearErrorSummary: true,
			setStartedAt: true,
		});
		if (!transitioned) {
			return { sessionId, runId, status: "not_resumable", reason: "Run state changed concurrently." };
		}
		this.activatedSessions.add(sessionId);
		this.emit(sessionId, "run.started", { runId, epoch: transitioned.epoch, kind: "continue" }, runId);
		this.launchRun(transitioned, "continue");
		return { sessionId, runId, status: "resumed" };
	}

	steer(sessionId: string, text: string, targetRunId?: string): SteerRunResult {
		this.assertWritable();
		if (typeof text !== "string" || text.trim().length === 0) {
			return { sessionId, runId: targetRunId ?? "", accepted: false, reason: "Steering text must not be empty." };
		}
		const active = this.activeBySession.get(sessionId);
		if (!active) {
			return {
				sessionId,
				runId: targetRunId ?? "",
				accepted: false,
				reason: "No active running execution to steer. Use submit() to queue new work.",
			};
		}
		if (targetRunId && active.runId !== targetRunId) {
			return {
				sessionId,
				runId: targetRunId,
				accepted: false,
				reason: `Target run "${targetRunId}" is not active ("${active.runId}").`,
			};
		}
		if (active.cancelled || active.suspend) {
			return {
				sessionId,
				runId: active.runId,
				accepted: false,
				reason: "Active run is cancelling or suspending and cannot accept steering.",
			};
		}

		const inputId = `inp_${randomUUID()}`;
		const safeText = this.redactor.text(text, 16_384);
		this.store.createSteerInput({
			id: inputId,
			sessionId,
			runId: active.runId,
			epoch: active.epoch,
			text: safeText,
		});
		const steerMsg: AgentMessage = { role: "user", content: [{ type: "text", text }], timestamp: this.now() };
		active.inFlightSteerByMessage.set(steerMsg, { inputId, text: safeText });
		this.emit(sessionId, "input.accepted", { inputId, kind: "steer", textLength: safeText.length }, active.runId);
		active.agent.steer(steerMsg);
		return { sessionId, runId: active.runId, inputId, accepted: true };
	}

	answer(sessionId: string, askId: string, answerText: string, options: ReplyOptions = {}): ReplyResult {
		this.assertWritable();
		this.expireDueRequests();
		if (typeof answerText !== "string" || answerText.trim().length === 0) {
			return { ok: false, sessionId, askId, reason: "Answer text must not be empty." };
		}
		const req = this.store.getPendingRequest(askId);
		if (!req) return { ok: false, sessionId, askId, reason: "Pending request not found." };
		if (req.sessionId !== sessionId) {
			return { ok: false, sessionId, askId, kind: req.kind, reason: "Request does not belong to this session." };
		}
		if (req.kind !== "question") {
			return {
				ok: false,
				sessionId,
				runId: req.runId,
				askId,
				kind: req.kind,
				status: req.status,
				reason: "This request is an action approval, not a question. Use decideApproval().",
			};
		}
		if (req.status !== "pending") {
			return {
				ok: false,
				sessionId,
				runId: req.runId,
				askId,
				kind: req.kind,
				status: req.status,
				reason: `Question is already ${req.status}.`,
			};
		}
		const run = this.store.getRun(sessionId, req.runId);
		if (!run || run.status !== "waiting_input" || run.epoch !== req.epoch) {
			return {
				ok: false,
				sessionId,
				runId: req.runId,
				askId,
				kind: req.kind,
				reason: "Run is no longer waiting for input.",
			};
		}

		const safeAnswer = this.redactor.text(answerText, 16_384);
		const binding = this.getBinding(sessionId);
		const tr: ToolResultMessage = {
			role: "toolResult",
			toolCallId: req.toolCallId,
			toolName: req.toolName,
			content: [{ type: "text", text: safeAnswer }],
			details: { askId, kind: "question" },
			isError: false,
			timestamp: this.now(),
		};

		const updatedRun = this.store.transaction(() => {
			const storedMsg = this.store.appendMessage(sessionId, tr, run.id, binding.authSource);
			const updatedReq = this.store.resolvePendingRequest({
				askId,
				sessionId,
				kind: "question",
				status: "answered",
				responseText: safeAnswer,
				resultMessageId: storedMsg.id,
			});
			if (!updatedReq) return undefined;
			return this.store.transitionRunStatus(sessionId, run.id, ["waiting_input"], "ready", {
				expectedEpoch: run.epoch,
				bumpEpoch: true,
			});
		});

		if (!updatedRun) {
			return {
				ok: false,
				sessionId,
				runId: req.runId,
				askId,
				kind: "question",
				reason: "Question was already resolved.",
			};
		}

		this.emit(sessionId, "ask.answered", { askId, toolCallId: req.toolCallId }, run.id);
		this.emit(sessionId, "run.ready", { runId: run.id, epoch: updatedRun.epoch, cause: "answer" }, run.id);

		let runStatus = updatedRun.status;
		if (options.wake !== false) {
			this.activatedSessions.add(sessionId);
			const freshRun = this.store.getRun(sessionId, run.id);
			if (
				freshRun?.status === "ready" &&
				!this.activeByRun.has(run.id) &&
				!this.activeBySession.has(sessionId) &&
				this.canStartRun(sessionId)
			) {
				const woken = this.startReadyRun(freshRun);
				if (woken) runStatus = woken.status;
			}
		}
		return { ok: true, sessionId, runId: run.id, askId, kind: "question", status: "answered", runStatus };
	}

	decideApproval(
		sessionId: string,
		askId: string,
		decision: { approved: boolean; note?: string },
		options: ReplyOptions = {},
	): ReplyResult {
		this.assertWritable();
		this.expireDueRequests();
		const req = this.store.getPendingRequest(askId);
		if (!req) return { ok: false, sessionId, askId, reason: "Pending request not found." };
		if (req.sessionId !== sessionId) {
			return { ok: false, sessionId, askId, kind: req.kind, reason: "Request does not belong to this session." };
		}
		if (req.kind !== "approval") {
			return {
				ok: false,
				sessionId,
				runId: req.runId,
				askId,
				kind: req.kind,
				status: req.status,
				reason: "This request is a question, not an approval. Use answer().",
			};
		}
		if (req.status !== "pending") {
			return {
				ok: false,
				sessionId,
				runId: req.runId,
				askId,
				kind: req.kind,
				status: req.status,
				reason: `Approval request is already ${req.status}.`,
			};
		}
		const run = this.store.getRun(sessionId, req.runId);
		if (!run || run.status !== "waiting_approval" || run.epoch !== req.epoch) {
			return {
				ok: false,
				sessionId,
				runId: req.runId,
				askId,
				kind: req.kind,
				reason: "Run is no longer waiting for approval.",
			};
		}

		const lineageCheck = this.checkRunApprovalLineage(sessionId, run.id);
		if (!lineageCheck.ok) {
			this.invalidateStaleApprovals([run.id]);
			const updatedReq = this.store.getPendingRequest(askId);
			const updatedRun = this.store.getRun(sessionId, run.id);
			return {
				ok: false,
				sessionId,
				runId: run.id,
				askId,
				kind: "approval",
				status: updatedReq?.status ?? "revoked",
				runStatus: updatedRun?.status,
				reason: lineageCheck.reason,
			};
		}

		const binding = this.getBinding(sessionId);
		const targetStatus = decision.approved ? "approved" : "denied";

		const updatedRun = this.store.transaction(() => {
			let resultMessageId: number | undefined;
			if (!decision.approved) {
				const reason = decision.note?.trim()
					? `Action "${req.toolName}" denied by user: ${this.redactor.text(decision.note.trim(), 512)}`
					: `Action "${req.toolName}" denied by user.`;
				const storedMsg = this.store.appendMessage(
					sessionId,
					makeErrorToolResult(req.toolCallId, req.toolName, reason, "APPROVAL_DENIED", this.now()),
					run.id,
					binding.authSource,
				);
				resultMessageId = storedMsg.id;
			}
			const updatedReq = this.store.resolvePendingRequest({
				askId,
				sessionId,
				kind: "approval",
				status: targetStatus,
				decisionNote: decision.note,
				resultMessageId,
			});
			if (!updatedReq) return undefined;
			return this.store.transitionRunStatus(sessionId, run.id, ["waiting_approval"], "ready", {
				expectedEpoch: run.epoch,
				bumpEpoch: true,
			});
		});

		if (!updatedRun) {
			return {
				ok: false,
				sessionId,
				runId: req.runId,
				askId,
				kind: "approval",
				reason: "Approval was already resolved.",
			};
		}

		this.emit(
			sessionId,
			"approval.decided",
			{ askId, toolCallId: req.toolCallId, toolName: req.toolName, approved: decision.approved },
			run.id,
		);
		this.emit(sessionId, "run.ready", { runId: run.id, epoch: updatedRun.epoch, cause: "approval" }, run.id);

		let runStatus = updatedRun.status;
		if (options.wake !== false) {
			this.activatedSessions.add(sessionId);
			const freshRun = this.store.getRun(sessionId, run.id);
			if (
				freshRun?.status === "ready" &&
				!this.activeByRun.has(run.id) &&
				!this.activeBySession.has(sessionId) &&
				this.canStartRun(sessionId)
			) {
				const woken = this.startReadyRun(freshRun);
				if (woken) runStatus = woken.status;
			}
		}
		return { ok: true, sessionId, runId: run.id, askId, kind: "approval", status: targetStatus, runStatus };
	}

	revokeApproval(sessionId: string, askId: string, note?: string, options: ReplyOptions = {}): ReplyResult {
		this.assertWritable();
		const req = this.store.getPendingRequest(askId);
		if (!req) return { ok: false, sessionId, askId, reason: "Pending request not found." };
		if (req.sessionId !== sessionId) {
			return { ok: false, sessionId, askId, kind: req.kind, reason: "Request does not belong to this session." };
		}
		if (req.kind !== "approval") {
			return { ok: false, sessionId, askId, kind: req.kind, reason: "Only approvals can be revoked." };
		}
		if (req.consumedAt !== undefined) {
			return {
				ok: false,
				sessionId,
				runId: req.runId,
				askId,
				kind: "approval",
				status: req.status,
				reason: "Approval already consumed.",
			};
		}
		if (req.status !== "pending" && req.status !== "approved") {
			return {
				ok: false,
				sessionId,
				runId: req.runId,
				askId,
				kind: "approval",
				status: req.status,
				reason: `Approval is already ${req.status}.`,
			};
		}

		const reason = note?.trim()
			? `Approval revoked for "${req.toolName}": ${this.redactor.text(note.trim(), 512)}`
			: `Approval revoked for "${req.toolName}".`;
		const binding = this.getBinding(sessionId);

		const result = this.store.transaction(() => {
			const updatedReq = this.store.resolvePendingRequest({
				askId,
				sessionId,
				kind: "approval",
				allowedStatuses: ["pending", "approved"],
				status: "revoked",
				decisionNote: note ?? "Revoked",
			});
			if (!updatedReq) return undefined;
			const run = this.store.getRun(sessionId, req.runId);
			let runStatus = run?.status;
			if (run && (run.status === "waiting_approval" || run.status === "ready")) {
				const storedMsg = this.store.appendMessage(
					sessionId,
					makeErrorToolResult(req.toolCallId, req.toolName, reason, "APPROVAL_REVOKED", this.now()),
					run.id,
					binding.authSource,
				);
				this.store.setPendingResultMessageId(askId, storedMsg.id);
				if (run.status === "waiting_approval") {
					const moved = this.store.transitionRunStatus(sessionId, run.id, ["waiting_approval"], "ready", {
						expectedEpoch: run.epoch,
						bumpEpoch: true,
					});
					runStatus = moved?.status;
				}
			}
			return { updatedReq, runStatus };
		});

		if (!result) {
			return {
				ok: false,
				sessionId,
				runId: req.runId,
				askId,
				kind: "approval",
				reason: "Approval state changed concurrently.",
			};
		}

		this.emit(
			sessionId,
			"approval.revoked",
			{ askId, toolCallId: req.toolCallId, toolName: req.toolName },
			req.runId,
		);
		if (options.wake !== false && result.runStatus === "ready") {
			this.activatedSessions.add(sessionId);
			const freshRun = this.store.getRun(sessionId, req.runId);
			if (
				freshRun?.status === "ready" &&
				!this.activeByRun.has(req.runId) &&
				!this.activeBySession.has(sessionId) &&
				this.canStartRun(sessionId)
			) {
				const woken = this.startReadyRun(freshRun);
				if (woken) result.runStatus = woken.status;
			}
		}
		return {
			ok: true,
			sessionId,
			runId: req.runId,
			askId,
			kind: "approval",
			status: "revoked",
			runStatus: result.runStatus,
		};
	}

	stopRun(sessionId: string, runId: string): StopRunResult {
		this.assertWritable();
		const run = this.store.getRun(sessionId, runId);
		if (!run) return { sessionId, runId, cancelled: false, reason: "Run not found for this session." };
		if (isTerminalRunStatus(run.status)) {
			return {
				sessionId,
				runId,
				cancelled: false,
				previousStatus: run.status,
				reason: `Run is already ${run.status}.`,
			};
		}

		if (run.status === "queued") {
			const cancelFacts = new RunProgressGuard().buildFacts({
				stopCause: "cancelled",
				inputKind: run.inputKind,
				finalText: "",
				providerRequestsUsed: run.providerRequestsUsed,
			});
			const updated = this.store.transitionRunStatus(sessionId, runId, ["queued"], "cancelled", {
				expectedEpoch: run.epoch,
				cancelRequested: true,
				outcome: cancelFacts.outcome,
				executionFacts: cancelFacts,
				setFinishedAt: true,
			});
			if (!updated) return { sessionId, runId, cancelled: false, reason: "Run state changed concurrently." };
			this.emit(
				sessionId,
				"run.cancelled",
				{ runId, previousStatus: "queued", outcome: cancelFacts.outcome },
				runId,
			);
			return { sessionId, runId, cancelled: true, previousStatus: "queued" };
		}

		if (
			run.status === "waiting_input" ||
			run.status === "waiting_approval" ||
			run.status === "ready" ||
			run.status === "interrupted"
		) {
			const prevStatus = run.status;
			this.recoveryControllers.get(runId)?.abort("cancelled");
			const cancelledPending = this.store.cancelPendingRequestsForRun(sessionId, runId, "Run cancelled by user.");
			this.fillMissingToolResults(sessionId, runId, "Operation cancelled by user.");
			const cancelGuard = this.createProgressGuard(this.getBinding(sessionId));
			const cancelMsgs = this.store.listMessages(sessionId).filter((m) => m.runId === runId);
			cancelGuard.hydrateFromRunHistory(cancelMsgs, this.store.listToolExecutions(sessionId, runId), false);
			const cancelFacts = cancelGuard.buildFacts({
				stopCause: "cancelled",
				inputKind: run.inputKind,
				finalText: run.resultText ?? "",
				providerRequestsUsed: run.providerRequestsUsed,
				plan: this.store.getRunPlan(sessionId, runId),
			});
			const updated = this.store.transitionRunStatus(
				sessionId,
				runId,
				["waiting_input", "waiting_approval", "ready", "interrupted"],
				"cancelled",
				{
					expectedEpoch: run.epoch,
					cancelRequested: true,
					outcome: cancelFacts.outcome,
					executionFacts: cancelFacts,
					setFinishedAt: true,
				},
			);
			if (!updated) return { sessionId, runId, cancelled: false, reason: "Run state changed concurrently." };
			this.discardRemainingInputs(sessionId, runId);
			this.emit(
				sessionId,
				"run.cancelled",
				{
					runId,
					previousStatus: prevStatus,
					cancelledPendingCount: cancelledPending.length,
					outcome: cancelFacts.outcome,
				},
				runId,
			);
			this.pumpQueues();
			return { sessionId, runId, cancelled: true, previousStatus: prevStatus };
		}

		// Active running run
		this.store.markRunCancelRequested(sessionId, runId, run.epoch);
		this.emit(sessionId, "run.cancel_requested", { runId }, runId);
		const live = this.activeByRun.get(runId);
		if (live && live.sessionId === sessionId) {
			live.cancelled = true;
			live.abortController.abort("cancelled");
			if (live.agent.hasQueuedMessages()) live.agent.clearAllQueues();
			live.agent.abort();
		} else {
			this.fillMissingToolResults(sessionId, runId, "Operation cancelled by user.");
			this.store.transitionRunStatus(sessionId, runId, ["running"], "cancelled", {
				expectedEpoch: run.epoch,
				cancelRequested: true,
				setFinishedAt: true,
			});
			this.discardRemainingInputs(sessionId, runId);
			this.emit(sessionId, "run.cancelled", { runId, previousStatus: "running" }, runId);
			this.pumpQueues();
		}
		return { sessionId, runId, cancelled: true, previousStatus: "running" };
	}

	/**
	 * Stop accepting new work, abort & await any in-flight runs/reconciliations,
	 * then close SQLite and release the single-owner lock.
	 * When idle (no active work), closes synchronously and returns a resolved Promise.
	 */
	close(): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (this.closePromise) return this.closePromise;
		this.closing = true;
		for (const state of this.streamStates.values()) {
			if (state.timer) clearTimeout(state.timer);
		}
		this.streamStates.clear();
		this.foldedRefsBySession.clear();

		for (const ctrl of this.compactingSessions.values()) {
			ctrl.abort("closing");
		}
		for (const ctrl of this.recoveryControllers.values()) {
			ctrl.abort("closing");
		}
		for (const ctrl of this.activeSubagentControllers) {
			ctrl.abort("closing");
		}

		const inFlightRuns = Array.from(this.activeByRun.values());
		for (const ctx of inFlightRuns) {
			ctx.closing = true;
			ctx.abortController.abort("closing");
			if (ctx.agent.hasQueuedMessages()) ctx.agent.clearAllQueues();
			ctx.agent.abort();
		}

		const pending: Promise<unknown>[] = [...inFlightRuns.map((c) => c.promise), ...this.activeOperations];
		if (pending.length === 0) {
			this.closed = true;
			try {
				this.store.close();
			} finally {
				this.ownerLock?.release();
			}
			return Promise.resolve();
		}

		this.closePromise = Promise.allSettled(pending).then(() => {
			if (this.closed) return;
			this.closed = true;
			try {
				this.store.close();
			} finally {
				this.ownerLock?.release();
			}
		});
		return this.closePromise;
	}

	// ──────────────────── Internal Scheduling & Pi Wiring ────────────────────

	private startReadyRun(run: RunRecord, options?: { allowDuringRecovery?: boolean }): RunRecord | undefined {
		if (this.compactingSessions.has(run.sessionId)) return undefined;
		if (!options?.allowDuringRecovery && this.recoveringSessions.has(run.sessionId)) return undefined;
		if (this.invalidateStaleApprovals([run.id], { pump: false }) > 0) {
			const fresh = this.store.getRun(run.sessionId, run.id);
			if (!fresh || fresh.status !== "ready") return undefined;
		}
		const transitioned = this.store.transitionRunStatus(run.sessionId, run.id, ["ready"], "running", {
			expectedEpoch: run.epoch,
			bumpEpoch: true,
			setStartedAt: true,
		});
		if (!transitioned) return undefined;
		this.emit(
			transitioned.sessionId,
			"run.started",
			{ runId: transitioned.id, epoch: transitioned.epoch, kind: "continue" },
			transitioned.id,
		);
		this.launchRun(transitioned, "continue");
		return transitioned;
	}

	private canStartRun(sessionId: string): boolean {
		if (this.activeByRun.size >= this.maxConcurrentRuns) return false;
		if (this.maxChildConcurrentRuns === undefined) return true;
		const session = this.store.getSession(sessionId);
		if (session?.parentSessionId === undefined) return true;
		let activeChildren = 0;
		for (const ctx of this.activeByRun.values()) {
			if (ctx.isChild) activeChildren++;
		}
		return activeChildren < this.maxChildConcurrentRuns;
	}

	private pumpQueues(): RunRecord[] {
		if (this.closed || this.closing) return [];
		const started: RunRecord[] = [];
		const rootSessions: string[] = [];
		const childSessions: string[] = [];
		for (const sessionId of this.activatedSessions) {
			const session = this.store.getSession(sessionId);
			if (session?.parentSessionId === undefined) rootSessions.push(sessionId);
			else childSessions.push(sessionId);
		}
		// Dispatch root sessions before child sessions so user turns in root never starve behind queued children.
		for (const sessionId of [...rootSessions, ...childSessions]) {
			if (this.activeByRun.size >= this.maxConcurrentRuns) break;
			if (this.activeBySession.has(sessionId)) continue;
			if (this.compactingSessions.has(sessionId)) continue;
			if (this.recoveringSessions.has(sessionId)) continue;
			if (!this.canStartRun(sessionId)) continue;

			const ready = this.store.getReadyRun(sessionId);
			if (ready) {
				if (this.activeByRun.has(ready.id)) continue;
				const startedReady = this.startReadyRun(ready);
				if (startedReady) started.push(startedReady);
				continue;
			}

			if (this.store.getBlockingRun(sessionId)) continue;
			const next = this.getNextEligibleQueuedRun(sessionId);
			if (!next) continue;
			const transitioned = this.store.transitionRunStatus(sessionId, next.id, ["queued"], "running", {
				expectedEpoch: next.epoch,
				setStartedAt: true,
			});
			if (!transitioned) continue;
			this.emit(
				sessionId,
				"run.started",
				{ runId: transitioned.id, epoch: transitioned.epoch, kind: "prompt" },
				transitioned.id,
			);
			this.launchRun(transitioned, "prompt");
			started.push(transitioned);
		}
		return started;
	}

	private isCurrentEpoch(ctx: ActiveRunContext): boolean {
		const row = this.store.getRun(ctx.sessionId, ctx.runId);
		return row !== undefined && row.epoch === ctx.epoch && row.status === "running";
	}

	private discardRemainingInputs(sessionId: string, runId: string, epoch?: number): void {
		const ids = this.store.discardUnconsumedInputs(sessionId, runId, epoch);
		for (const inputId of ids) {
			this.emit(sessionId, "input.discarded", { inputId }, runId);
		}
	}

	private getLastAssistant(sessionId: string): AssistantMessage | undefined {
		const msgs = this.store.listMessages(sessionId);
		for (let i = msgs.length - 1; i >= 0; i--) {
			if (msgs[i].role === "assistant") return msgs[i].message as AssistantMessage;
		}
		return undefined;
	}

	private fillMissingToolResults(sessionId: string, runId: string, reason: string): void {
		const lastAssistant = this.getLastAssistant(sessionId);
		if (!lastAssistant) return;
		const binding = this.getBinding(sessionId);
		for (const tc of extractToolCalls(lastAssistant)) {
			if (this.store.hasToolResultForRun(runId, tc.id)) continue;
			this.store.appendMessage(
				sessionId,
				makeErrorToolResult(tc.id, tc.name, reason, "CANCELLED_OR_ERROR", this.now()),
				runId,
				binding.authSource,
			);
		}
	}

	private hasCompleteToolPairing(sessionId: string, runId: string): boolean {
		const lastAssistant = this.getLastAssistant(sessionId);
		if (!lastAssistant) return true;
		for (const tc of extractToolCalls(lastAssistant)) {
			if (!this.store.hasToolResultForRun(runId, tc.id)) return false;
		}
		return true;
	}

	private resolveContextStrategy(binding: ResolvedBinding): ContextStrategy | undefined {
		if (binding.contextStrategy === false) return undefined;
		return binding.contextStrategy ?? this.defaultContextStrategy;
	}

	private shouldIncludeHistoryRead(session: SessionRecord, binding: ResolvedBinding): boolean {
		if (binding.enableHistoryRead === true) return true;
		if (binding.enableHistoryRead === false) return false;
		if (session.role === "secretary") return false;
		return this.resolveContextStrategy(binding) !== undefined;
	}

	private shouldIncludeExecutionPlan(session: SessionRecord, binding: ResolvedBinding): boolean {
		if (binding.enableExecutionPlan === true) return true;
		if (binding.enableExecutionPlan === false) return false;
		// Secretary coordinates via owned runs/edges/session_read; avoid imposing ~850–1600 B of
		// plan_update schema overhead on every Secretary request unless explicitly opted in.
		if (session.role === "secretary") return false;
		return binding.tools.length > 0;
	}

	private buildWrappedTools(ctx: ActiveRunContext, binding: ResolvedBinding): AgentTool<any>[] {
		const specs = [...binding.tools];
		if (!specs.some((s) => s.tool.name === ASK_USER_TOOL_NAME)) {
			specs.push({ tool: createAskUserTool() });
		}
		const session = this.store.getSession(ctx.sessionId);
		if (
			session &&
			this.shouldIncludeHistoryRead(session, binding) &&
			!specs.some((s) => s.tool.name === HISTORY_READ_TOOL_NAME)
		) {
			specs.push(
				createHistoryReadTool({
					sessionId: ctx.sessionId,
					readToolResult: (sid, query, paging) => this.readStoredToolResult(sid, query, paging),
					listAvailableRefs: (limit) => this.listSessionRecallRefs(ctx.sessionId, limit),
				}),
			);
		}
		if (
			session &&
			this.shouldIncludeExecutionPlan(session, binding) &&
			!specs.some((s) => s.tool.name === PLAN_UPDATE_TOOL_NAME)
		) {
			specs.push({
				tool: createPlanUpdateTool({
					getPlan: () => this.store.getRunPlan(ctx.sessionId, ctx.runId),
					savePlan: (plan) => this.store.upsertRunPlan(ctx.sessionId, ctx.runId, plan),
					redactor: this.redactor,
					now: this.now,
					onUpdated: (plan) => {
						ctx.progress.markPlanUpdated();
						this.emit(
							ctx.sessionId,
							"plan.updated",
							{
								revision: plan.revision,
								stepCount: plan.steps.length,
								factCount: plan.facts.length,
								openGapCount: plan.openGaps.length,
							},
							ctx.runId,
						);
					},
				}),
				replay: "safe",
			});
		}
		return specs.map((spec) => ({
			...spec.tool,
			execute: async (toolCallId, params, signal, onUpdate) => {
				if (ctx.cancelled || signal?.aborted) {
					return {
						content: [{ type: "text", text: "Operation aborted" }],
						details: { code: "CANCELLED" },
						isError: true,
					};
				}
				const argsHash = sha256Hex(canonicalJson(params));
				const argsSummary = this.redactor.value(params, 1_024, 6);

				if (spec.tool.name === ASK_USER_TOOL_NAME) {
					if (spec.verifyPermission) {
						const allowed = await spec.verifyPermission(params);
						if (allowed !== true) {
							const reason =
								typeof allowed === "string" && allowed.trim() ? allowed : "Question target rejected.";
							return {
								content: [{ type: "text", text: reason }],
								details: { code: "INVALID_ASK_TARGET" },
								isError: true,
							};
						}
					}
					const q = params as { question: string; options?: string[]; ttlMs?: number };
					const askId = `ask_${randomUUID()}`;
					const ttl = q.ttlMs ?? binding.questionTtlMs ?? this.defaultQuestionTtlMs;
					const expiresAt = ttl !== undefined && ttl > 0 ? this.now() + ttl : undefined;
					const transitioned = this.store.transaction(() => {
						const moved = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "waiting_input", {
							expectedEpoch: ctx.epoch,
						});
						if (!moved) return undefined;
						this.store.createPendingRequest({
							id: askId,
							sessionId: ctx.sessionId,
							runId: ctx.runId,
							epoch: ctx.epoch,
							kind: "question",
							prompt: q.question,
							options: q.options,
							toolCallId,
							toolName: spec.tool.name,
							argsHash,
							argsSummary,
							expiresAt,
						});
						return moved;
					});
					if (transitioned) {
						ctx.suspend = {
							kind: "waiting_input",
							askId,
							toolCallId,
							eventPayload: { askId, toolCallId, toolName: spec.tool.name, prompt: q.question },
						};
					}
					return {
						content: [{ type: "text", text: "WAITING_USER_INPUT" }],
						details: { pending: true, askId },
						terminate: true,
					};
				}

				const needsApproval =
					typeof spec.requiresApproval === "function"
						? spec.requiresApproval({
								sessionId: ctx.sessionId,
								runId: ctx.runId,
								toolName: spec.tool.name,
								args: params,
							})
						: Boolean(spec.requiresApproval);
				if (needsApproval) {
					const askId = `apr_${randomUUID()}`;
					const ttl = spec.approvalTtlMs ?? this.defaultApprovalTtlMs;
					const expiresAt = ttl !== undefined && ttl > 0 ? this.now() + ttl : undefined;
					const resourceVersion = await spec.getResourceVersion?.(params);
					const prompt = spec.describeApproval
						? await spec.describeApproval(params)
						: `Approve execution of "${spec.tool.name}"?`;
					const transitioned = this.store.transaction(() => {
						const moved = this.store.transitionRunStatus(
							ctx.sessionId,
							ctx.runId,
							["running"],
							"waiting_approval",
							{
								expectedEpoch: ctx.epoch,
							},
						);
						if (!moved) return undefined;
						this.store.createPendingRequest({
							id: askId,
							sessionId: ctx.sessionId,
							runId: ctx.runId,
							epoch: ctx.epoch,
							kind: "approval",
							prompt,
							toolCallId,
							toolName: spec.tool.name,
							argsHash,
							argsSummary,
							resourceVersion,
							expiresAt,
						});
						return moved;
					});
					if (transitioned) {
						ctx.suspend = {
							kind: "waiting_approval",
							askId,
							toolCallId,
							eventPayload: {
								askId,
								toolCallId,
								toolName: spec.tool.name,
								argsHash,
								...(resourceVersion ? { resourceVersion } : {}),
							},
						};
					}
					return {
						content: [{ type: "text", text: "WAITING_USER_APPROVAL" }],
						details: { pending: true, askId },
						terminate: true,
					};
				}

				const combinedSignal = signal
					? AbortSignal.any([signal, ctx.abortController.signal])
					: ctx.abortController.signal;
				return (
					await executeTrackedTool(this.toolRunnerDeps(), {
						sessionId: ctx.sessionId,
						runId: ctx.runId,
						epoch: ctx.epoch,
						authSource: ctx.authSource,
						toolCallId,
						spec,
						args: params,
						signal: combinedSignal,
						onUpdate,
						isCancelled: () => ctx.cancelled,
						isClosing: () => ctx.closing || this.closing,
						nestedCall: {
							chargeBudget: () => {
								if (ctx.cancelled || combinedSignal.aborted || ctx.closing || this.closing) {
									return { ok: false, code: "CANCELLED", reason: "Run cancelled." };
								}
								if (!this.isCurrentEpoch(ctx)) {
									return { ok: false, code: "STALE_RUN", reason: "Run epoch is no longer active." };
								}
								if (ctx.maxNestedToolCalls !== undefined) {
									if (ctx.nestedToolCallsUsed >= ctx.maxNestedToolCalls) {
										return {
											ok: false,
											code: "NESTED_LIMIT_REACHED",
											reason: `Execution limit reached: maximum nested tool calls (${ctx.maxNestedToolCalls}) exceeded.`,
										};
									}
									ctx.nestedToolCallsUsed++;
									return {
										ok: true,
										mode: "separate" as const,
										used: ctx.nestedToolCallsUsed,
										limit: ctx.maxNestedToolCalls,
									};
								}
								if (ctx.toolCallsUsed >= ctx.maxToolCalls) {
									return {
										ok: false,
										code: "LIMIT_REACHED",
										reason: `Execution limit reached: maximum tool calls (${ctx.maxToolCalls}) exceeded.`,
									};
								}
								this.store.incrementRunBudget(ctx.sessionId, ctx.runId, ctx.epoch, "tool_calls_used");
								ctx.toolCallsUsed++;
								ctx.nestedToolCallsUsed++;
								return {
									ok: true,
									mode: "shared" as const,
									used: ctx.toolCallsUsed,
									limit: ctx.maxToolCalls,
								};
							},
							recordSubCallAudit: (entry) => {
								const argsHash = sha256Hex(canonicalJson(entry.args));
								const argsSummary = this.redactor.value(entry.args, 1_024, 6);
								this.store.upsertNestedToolAudit({
									id: `tex_${randomUUID()}`,
									sessionId: ctx.sessionId,
									runId: ctx.runId,
									toolCallId: entry.subCallId,
									toolName: entry.toolName,
									argsHash,
									argsSummary,
									replayPolicy: entry.replayPolicy,
									status: entry.status,
									isError: entry.isError,
									durationMs: entry.durationMs,
									errorSummary: entry.errorSummary,
								});
								// Refused/blocked calls never executed — persist their audit row without emitting
								// synthetic `tool.intent` / `tool.completed` execution events.
								if (entry.status === "blocked" || entry.status === "denied") {
									return;
								}
								if (entry.status === "intent") {
									this.emit(
										ctx.sessionId,
										"tool.intent",
										{
											toolCallId: entry.subCallId,
											parentToolCallId: toolCallId,
											toolName: entry.toolName,
											replayPolicy: entry.replayPolicy,
										},
										ctx.runId,
									);
								} else {
									this.emit(
										ctx.sessionId,
										"tool.completed",
										{
											toolCallId: entry.subCallId,
											parentToolCallId: toolCallId,
											toolName: entry.toolName,
											status: entry.status,
											isError: entry.isError,
											...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
										},
										ctx.runId,
									);
								}
							},
						},
						// Budget was already checked & charged inside beforeToolCall for normal calls!
						checkAndChargeBudget: () => ({ ok: true }),
					})
				).result;
			},
		}));
	}

	private async executeApprovedCallIfPending(ctx: ActiveRunContext, binding: ResolvedBinding): Promise<void> {
		const approvals = this.store.listUnconsumedApprovedForRun(ctx.sessionId, ctx.runId);
		if (approvals.length === 0) return;

		const lastAssistant = this.getLastAssistant(ctx.sessionId);
		const toolCalls = extractToolCalls(lastAssistant);
		const toolCallById = new Map(toolCalls.map((c) => [c.id, c]));

		const matching: typeof approvals = [];
		for (const candidate of approvals) {
			if (toolCallById.has(candidate.toolCallId)) {
				matching.push(candidate);
				continue;
			}
			// Retire stale/orphaned approval that does not correspond to the current pending turn so it can never be reused.
			const retired = this.store.consumeBlockedApproval(candidate.id, ctx.sessionId, ctx.runId);
			if (retired) {
				this.emit(
					ctx.sessionId,
					"approval.blocked",
					{
						askId: candidate.id,
						toolCallId: candidate.toolCallId,
						reason: "Approval verification failed: approval does not match the current pending tool call.",
					},
					ctx.runId,
				);
			}
		}

		if (matching.length === 0) return;
		if (matching.length > 1) {
			// Fail closed if multiple unconsumed approvals match the same assistant turn.
			for (const ambig of matching) {
				const reason = "Approval verification failed: multiple unconsumed approvals matched the current turn.";
				this.store.transaction(() => {
					const stored = this.store.appendMessage(
						ctx.sessionId,
						makeErrorToolResult(ambig.toolCallId, ambig.toolName, reason, "APPROVAL_SCOPE_MISMATCH", this.now()),
						ctx.runId,
						binding.authSource,
					);
					this.store.consumeBlockedApproval(ambig.id, ctx.sessionId, ctx.runId);
					this.store.setPendingResultMessageId(ambig.id, stored.id);
				});
				this.emit(
					ctx.sessionId,
					"approval.blocked",
					{ askId: ambig.id, toolCallId: ambig.toolCallId, reason },
					ctx.runId,
				);
			}
			return;
		}

		const approval = matching[0];
		const tc = toolCallById.get(approval.toolCallId)!;
		const spec = binding.tools.find((s) => s.tool.name === approval.toolName);
		if (!spec) {
			const reason = `Approval verification failed: tool "${approval.toolName}" is unavailable in the current session.`;
			this.store.transaction(() => {
				const stored = this.store.appendMessage(
					ctx.sessionId,
					makeErrorToolResult(
						approval.toolCallId,
						approval.toolName,
						reason,
						"APPROVAL_SCOPE_MISMATCH",
						this.now(),
					),
					ctx.runId,
					binding.authSource,
				);
				this.store.consumeBlockedApproval(approval.id, ctx.sessionId, ctx.runId);
				this.store.setPendingResultMessageId(approval.id, stored.id);
			});
			this.emit(
				ctx.sessionId,
				"approval.blocked",
				{ askId: approval.id, toolCallId: approval.toolCallId, reason },
				ctx.runId,
			);
			return;
		}

		const execOutcome = await executeTrackedTool(this.toolRunnerDeps(), {
			sessionId: ctx.sessionId,
			runId: ctx.runId,
			epoch: ctx.epoch,
			authSource: binding.authSource,
			toolCallId: tc.id,
			spec,
			args: tc.arguments,
			assistantMessage: lastAssistant,
			approval,
			signal: ctx.abortController.signal,
			isCancelled: () => ctx.cancelled,
			isClosing: () => ctx.closing || this.closing,
			checkAndChargeBudget: () => {
				if (ctx.toolCallsUsed >= ctx.maxToolCalls) {
					ctx.limitHit = {
						kind: "max_tool_calls",
						limit: ctx.maxToolCalls,
						used: ctx.toolCallsUsed,
						hadQueuedMessages: false,
					};
					return {
						ok: false,
						reason: `Execution limit reached: maximum tool calls (${ctx.maxToolCalls}) exceeded.`,
						code: "LIMIT_REACHED",
					};
				}
				this.store.incrementRunBudget(ctx.sessionId, ctx.runId, ctx.epoch, "tool_calls_used");
				ctx.toolCallsUsed++;
				return { ok: true };
			},
		});
		if (execOutcome.blockedCode === APPROVAL_LINEAGE_INVALIDATED_CODE) {
			const text = execOutcome.result.content
				.filter((b): b is { type: "text"; text: string } => b.type === "text")
				.map((b) => b.text)
				.join("\n");
			ctx.lastStopReason = "error";
			ctx.forceBlockedOutcome = true;
			ctx.lastErrorMessage = text || APPROVAL_LINEAGE_INVALIDATED_CODE;
		}
	}

	private launchRun(run: RunRecord, kind: "prompt" | "continue"): void {
		const binding = this.getBinding(run.sessionId);
		const session = this.store.getSession(run.sessionId)!;
		const allHistoryRows = this.store.listMessages(run.sessionId);
		const runFilter = binding.includeHistoryRun || undefined;
		const historyRows = (() => {
			if (!runFilter) return allHistoryRows;
			const runById = new Map(this.store.listRuns(run.sessionId).map((r) => [r.id, r]));
			return allHistoryRows.filter((m) => {
				if (m.role === "system" || !m.runId || m.runId === run.id) return true;
				const candidate = runById.get(m.runId);
				if (!candidate) return true;
				return runFilter(candidate, run);
			});
		})();
		const history = historyRows.map((m) => m.message);
		const refByMessageObj = new WeakMap<AgentMessage, ToolResultRefInfo>();
		const sourceByMessageObj = new WeakMap<AgentMessage, MessageSourceInfo>();
		const registerHistoryRows = (rows: readonly StoredMessageRecord[]) => {
			for (const row of rows) {
				const ref =
					row.role === "user" || row.role === "assistant" || row.role === "toolResult"
						? {
								ref: formatToolResultRef(row.id),
								messageId: row.id,
								...(row.runId ? { runId: row.runId } : {}),
								...(row.toolCallId ? { toolCallId: row.toolCallId } : {}),
							}
						: undefined;
				if (ref) refByMessageObj.set(row.message, ref);
				sourceByMessageObj.set(row.message, {
					sourceKind: row.sourceKind,
					...(ref ? { ref } : {}),
					createdAt: row.createdAt,
				});
			}
		};
		registerHistoryRows(historyRows);

		const remTurns = run.maxTurns - run.turnsUsed;
		if (remTurns <= 0) {
			const summary = `Stopped: reached max_turns limit (${run.turnsUsed}/${run.maxTurns}).`;
			this.fillMissingToolResults(run.sessionId, run.id, summary);
			const guard = this.createProgressGuard(binding);
			const runMsgs = this.store.listMessages(run.sessionId).filter((m) => m.runId === run.id);
			guard.hydrateFromRunHistory(runMsgs, this.store.listToolExecutions(run.sessionId, run.id), false);
			const facts = guard.buildFacts({
				stopCause: "max_turns",
				inputKind: run.inputKind,
				finalText: run.resultText ?? "",
				providerRequestsUsed: run.providerRequestsUsed,
				plan: this.store.getRunPlan(run.sessionId, run.id),
			});
			this.store.transitionRunStatus(run.sessionId, run.id, ["running"], "failed", {
				expectedEpoch: run.epoch,
				errorSummary: summary,
				outcome: facts.outcome,
				executionFacts: facts,
				limitKind: "max_turns",
				limitUsed: run.turnsUsed,
				limitMax: run.maxTurns,
				setFinishedAt: true,
			});
			this.discardRemainingInputs(run.sessionId, run.id);
			this.emit(
				run.sessionId,
				"run.limit_reached",
				{
					kind: "max_turns",
					used: run.turnsUsed,
					limit: run.maxTurns,
					outcome: facts.outcome,
					stopCause: facts.stopCause,
					deliverable: facts.deliverable,
					...(facts.openGaps.length > 0 ? { openGaps: facts.openGaps } : {}),
				},
				run.id,
			);
			this.pumpQueues();
			return;
		}

		let resolvePromise = () => {};
		const promise = new Promise<void>((resolve) => {
			resolvePromise = resolve;
		});

		const replayByToolName = new Map<string, ReplayPolicy>();
		for (const spec of binding.tools) {
			replayByToolName.set(spec.tool.name, resolveReplayPolicy(spec));
		}
		const hasResolvedUserPending =
			kind === "continue" &&
			this.store
				.listPendingRequests(run.sessionId, true)
				.some(
					(p) =>
						p.runId === run.id &&
						(p.status === "answered" ||
							p.status === "approved" ||
							p.status === "denied" ||
							p.status === "revoked"),
				);

		// Single source of truth: read the run's persisted budget directly from SQLite `runs.max_nested_tool_calls`.
		const maxNestedToolCalls = run.maxNestedToolCalls;
		const nestedToolCallsUsed = countExecutedNestedCalls(this.store.listToolExecutions(run.sessionId, run.id));

		const ctx: ActiveRunContext = {
			sessionId: run.sessionId,
			runId: run.id,
			epoch: run.epoch,
			isChild: session.parentSessionId !== undefined,
			kind,
			inputKind: run.inputKind,
			agent: undefined as unknown as Agent,
			abortController: new AbortController(),
			authSource: binding.authSource,
			cancelled: false,
			closing: false,
			progress: this.createProgressGuard(binding),
			callArgsById: new Map<string, unknown>(),
			replayByToolName,
			resumedAfterUserInput: hasResolvedUserPending,
			sawInitialPromptUser: kind === "continue",
			turnsUsed: run.turnsUsed,
			toolCallsUsed: run.toolCallsUsed,
			providerRequestsUsed: run.providerRequestsUsed,
			maxTurns: run.maxTurns,
			maxToolCalls: run.maxToolCalls,
			nestedToolCallsUsed,
			...(maxNestedToolCalls !== undefined ? { maxNestedToolCalls } : {}),
			inFlightSteerByMessage: new WeakMap<AgentMessage, PendingSteer>(),
			consumedAwaitingRequest: [],
			promise,
			resolvePromise,
		};

		const wrappedTools = this.buildWrappedTools(ctx, binding);
		const toolSpecByName = new Map(binding.tools.map((s) => [s.tool.name, s]));
		const isApprovalTool = (name: string, args?: unknown): boolean => {
			const s = toolSpecByName.get(name);
			if (!s) return false;
			return typeof s.requiresApproval === "function"
				? s.requiresApproval({ sessionId: ctx.sessionId, runId: ctx.runId, toolName: name, args })
				: Boolean(s.requiresApproval);
		};
		const useScheduledCheckModel =
			run.triggerChainId !== undefined &&
			session.role === "secretary" &&
			!binding.streamFn &&
			this.scheduledCheckModel !== undefined;
		const runModel = useScheduledCheckModel ? this.scheduledCheckModel! : binding.model;
		const models =
			(useScheduledCheckModel ? this.scheduledCheckModels : undefined) ??
			binding.models ??
			this.models ??
			({
				streamSimple: () => {
					throw new Error("No Models registry or streamFn configured.");
				},
			} as unknown as Models);

		// Wrap the underlying stream transport BEFORE `attachContextHooks` so every actual physical
		// provider call (normal main turn, summary compaction, overflow failure, and overflow retry)
		// is counted and persisted transparently alongside logical `turnsUsed`.
		const baseTransportStream: StreamFn =
			binding.streamFn ??
			((model, context, streamOptions) =>
				models.streamSimple(
					model,
					context,
					binding.fetch ? { ...streamOptions, fetch: binding.fetch } : streamOptions,
				));
		const countedStreamFn: StreamFn = (model, context, streamOptions) => {
			if (!streamOptions?.signal?.aborted && !ctx.cancelled && this.isCurrentEpoch(ctx)) {
				this.store.incrementRunBudget(ctx.sessionId, ctx.runId, ctx.epoch, "provider_requests_used");
				ctx.providerRequestsUsed++;
			}
			return baseTransportStream(model, context, streamOptions);
		};

		const agent = createConversationAgent({
			models,
			model: runModel,
			systemPrompt: history.length === 0 ? session.systemPrompt : undefined,
			tools: wrappedTools,
			streamFn: countedStreamFn,
			fetch: binding.fetch,
			// Single source of truth: Pi reads Runtime's authoritative counters (which include
			// auxiliary compaction turns, approved executions, and crash recoveries).
			limits: { maxTurns: run.maxTurns, maxToolCalls: run.maxToolCalls },
			externalBudget: {
				getTurnsUsed: () => ctx.turnsUsed,
				getToolCallsUsed: () => ctx.toolCallsUsed,
			},
			onLimitReached: (limit) => {
				ctx.limitHit = {
					...limit,
					limit: limit.kind === "max_turns" ? ctx.maxTurns : ctx.maxToolCalls,
					used: limit.kind === "max_turns" ? ctx.turnsUsed : ctx.toolCallsUsed,
				};
			},
		});
		agent.sessionId = run.sessionId;
		if (history.length > 0) agent.state.messages = history;
		ctx.agent = agent;

		const contextStrategy = this.resolveContextStrategy(binding);
		const businessViewProvider = binding.getContextViewMessages || undefined;
		const viewProjector = binding.projectMessageForView || undefined;
		const upstreamHandoffText = this.buildUpstreamHandoffText(ctx.runId);
		// Refresh ephemeral runtime views strictly INSIDE `attachContextHooks` via `getInjectedViewMessages`
		// so every temporary view (upstream handoff, plan snapshot, execution feedback, memory, time)
		// is tagged `sourceKind: "ephemeral_view"` (never masquerading as a genuine user message) AND
		// counted in the real token budget estimate. Latch per-turn parts so compaction re-renders keep them.
		let turnLatchedPlanView: string | undefined;
		let turnLatchedFeedbackLines: string[] = [];
		const combinedViewProvider = (): readonly AgentMessage[] => {
			const baseViews = businessViewProvider ? businessViewProvider() : [];
			const freshPlanReason = ctx.progress.consumePlanViewReason();
			if (freshPlanReason) {
				const plan = this.store.getRunPlan(ctx.sessionId, ctx.runId);
				if (plan) turnLatchedPlanView = formatExecutionPlanView(plan, freshPlanReason);
			}
			const freshFeedback = ctx.progress.consumePendingFeedback();
			if (freshFeedback.length > 0) {
				turnLatchedFeedbackLines = [...turnLatchedFeedbackLines, ...freshFeedback];
			}
			const outViews: AgentMessage[] = [...baseViews];
			if (upstreamHandoffText) {
				outViews.push(buildEphemeralViewMessage(upstreamHandoffText));
			}
			const trailingParts: string[] = [];
			if (turnLatchedPlanView) trailingParts.push(turnLatchedPlanView);
			if (turnLatchedFeedbackLines.length > 0) {
				trailingParts.push(ctx.progress.formatFeedbackView(turnLatchedFeedbackLines));
			}
			if (trailingParts.length > 0) {
				outViews.push(markTrailingTurnView(buildEphemeralViewMessage(trailingParts.join("\n\n"))));
			}
			return outViews;
		};

		const canRecall =
			wrappedTools.some((t) => t.name === HISTORY_READ_TOOL_NAME) ||
			(session.role === "secretary" && wrappedTools.some((t) => t.name === "session_read"));
		if (contextStrategy) {
			let sessionFoldedRefs: Set<string> | undefined;
			if (run.triggerChainId === undefined) {
				const existingSummary = this.store.getSessionSummary(ctx.sessionId);
				if (existingSummary) {
					this.pruneFoldedRefs(ctx.sessionId, existingSummary.coveredUpToMessageId);
				}
				sessionFoldedRefs = this.foldedRefsBySession.get(ctx.sessionId);
				if (!sessionFoldedRefs) {
					if (this.foldedRefsBySession.size >= this.maxTrackedFoldedSessions) {
						const oldestKey = this.foldedRefsBySession.keys().next().value;
						if (oldestKey !== undefined) this.foldedRefsBySession.delete(oldestKey);
					}
					sessionFoldedRefs = new Set<string>();
					this.foldedRefsBySession.set(ctx.sessionId, sessionFoldedRefs);
				}
			}
			const useFastSummarizer = !binding.streamFn && this.summarizerModel !== undefined;
			const summarizerModels = useFastSummarizer ? (this.summarizerModels ?? models) : undefined;
			const summarizerStreamFn: StreamFn | undefined =
				useFastSummarizer && summarizerModels
					? (model, context, streamOptions) => {
							if (!streamOptions?.signal?.aborted && !ctx.cancelled && this.isCurrentEpoch(ctx)) {
								this.store.incrementRunBudget(ctx.sessionId, ctx.runId, ctx.epoch, "provider_requests_used");
								ctx.providerRequestsUsed++;
							}
							return summarizerModels.streamSimple(
								model,
								context,
								binding.fetch ? { ...streamOptions, fetch: binding.fetch } : streamOptions,
							);
						}
					: undefined;
			attachContextHooks({
				agent,
				sessionId: ctx.sessionId,
				runId: ctx.runId,
				role: session.role,
				modelBudgetInfo: {
					contextWindow: runModel.contextWindow,
					maxTokens: runModel.maxTokens,
				},
				...(useFastSummarizer ? { summarizerModel: this.summarizerModel, summarizerStreamFn } : {}),
				contextStrategy,
				canRecall,
				resolveRef: (msg) => refByMessageObj.get(msg),
				resolveMessageSource: (msg) => sourceByMessageObj.get(msg),
				priorFoldedIds: sessionFoldedRefs,
				getInjectedViewMessages: combinedViewProvider,
				projectMessageForView: viewProjector,
				// Keep scheduled trigger chains strictly isolated from the normal user session summary.
				getSummary: () =>
					run.triggerChainId !== undefined ? undefined : this.store.getSessionSummary(ctx.sessionId),
				saveSummary: (summary) => {
					if (run.triggerChainId !== undefined) return false;
					return this.store.upsertSessionSummary(ctx.sessionId, summary);
				},
				redactor: this.redactor,
				now: this.now,
				isCancelled: () => ctx.cancelled || this.closing,
				isCurrentEpoch: () => this.isCurrentEpoch(ctx),
				canChargeBudgetTurn: () => ctx.turnsUsed < ctx.maxTurns,
				chargeBudgetTurn: () => {
					this.store.incrementRunBudget(ctx.sessionId, ctx.runId, ctx.epoch, "turns_used");
					ctx.turnsUsed++;
				},
				emit: (type, payload) => {
					if (type === "context.compacted") {
						ctx.progress.markPlanViewNeeded("after_compaction");
						const covered =
							typeof payload.coveredUpToMessageId === "number" ? payload.coveredUpToMessageId : undefined;
						if (covered !== undefined && run.triggerChainId === undefined) {
							this.pruneFoldedRefs(ctx.sessionId, covered);
						}
					}
					this.emit(ctx.sessionId, type, payload, ctx.runId);
				},
			});
		} else {
			attachViewOnlyContextHook(agent, combinedViewProvider, viewProjector, (msg) => sourceByMessageObj.get(msg));
		}

		// Reset per-turn latched ephemeral parts and check low-budget warnings right BEFORE context hooks run.
		const hookedTransformContext = agent.transformContext;
		agent.transformContext = async (messages, signal) => {
			if (signal?.aborted) return messages;
			const budgetWarnings = ctx.progress.checkBudgetFeedback(
				ctx.turnsUsed,
				ctx.maxTurns,
				ctx.toolCallsUsed,
				ctx.maxToolCalls,
			);
			for (const msg of budgetWarnings) {
				this.emit(ctx.sessionId, "progress.warning", { reason: "low_budget", message: msg }, ctx.runId);
			}
			turnLatchedPlanView = undefined;
			turnLatchedFeedbackLines = [];
			return hookedTransformContext ? hookedTransformContext(messages, signal) : messages;
		};

		// Wrap prepareRequest: enforce unified maxTurns gate, mark consumed steers `sent_to_model`, and persist `turns_used`.
		const origPrepareRequest = agent.prepareRequest;
		agent.prepareRequest = async (request, signal) => {
			if (!signal?.aborted && !ctx.cancelled && !ctx.suspend && this.isCurrentEpoch(ctx)) {
				if (ctx.turnsUsed >= ctx.maxTurns) {
					ctx.limitHit = {
						kind: "max_turns",
						limit: ctx.maxTurns,
						used: ctx.turnsUsed,
						hadQueuedMessages: agent.hasQueuedMessages(),
					};
					if (agent.hasQueuedMessages()) agent.clearAllQueues();
					agent.abort();
					return undefined;
				}
				if (ctx.consumedAwaitingRequest.length > 0) {
					const sent = ctx.consumedAwaitingRequest.splice(0);
					for (const item of sent) {
						if (this.store.markInputSentToModel(item.inputId, ctx.sessionId, ctx.runId, ctx.epoch)) {
							this.emit(ctx.sessionId, "input.sent_to_model", { inputId: item.inputId }, ctx.runId);
							ctx.progress.onExternalProgress("user_steer");
						}
					}
				}
				this.store.incrementRunBudget(ctx.sessionId, ctx.runId, ctx.epoch, "turns_used");
				ctx.turnsUsed++;
			}
			const res = await origPrepareRequest?.(request, signal);
			return res === undefined ? undefined : res;
		};

		// Wrap beforeToolCall: batch-preflight SHORT-CIRCUITS before origBefore so blocked siblings never burn budget!
		const origBeforeToolCall = agent.beforeToolCall;
		agent.beforeToolCall = async (toolCtx, signal) => {
			if (signal?.aborted || ctx.cancelled || ctx.closing || this.closing) {
				return { block: true, reason: "Operation cancelled by user.", terminate: true };
			}
			const batchToolCalls = extractToolCalls(toolCtx.assistantMessage);
			const gate = evaluateBatchGate(batchToolCalls, toolCtx.toolCall, (name) => isApprovalTool(name));
			if (!gate.allow) {
				// Durably persist the blocked sibling's paired toolResult before any suspending sibling runs.
				this.store.appendMessage(
					ctx.sessionId,
					makeErrorToolResult(
						toolCtx.toolCall.id,
						toolCtx.toolCall.name,
						gate.reason,
						"BATCH_DEFERRED",
						this.now(),
					),
					ctx.runId,
					ctx.authSource,
				);
				return { block: true, reason: gate.reason, terminate: true };
			}
			// Defer tool_calls_used increment for approval requests until actually approved & executed.
			if (isApprovalTool(toolCtx.toolCall.name, toolCtx.args)) {
				return undefined;
			}
			// Hard execution budget limits ALWAYS take precedence over heuristic progress-guard blocks!
			if (ctx.toolCallsUsed >= ctx.maxToolCalls) {
				ctx.limitHit = {
					kind: "max_tool_calls",
					limit: ctx.maxToolCalls,
					used: ctx.toolCallsUsed,
					hadQueuedMessages: agent.hasQueuedMessages(),
				};
				return {
					block: true,
					reason: `Execution limit reached: maximum tool calls (${ctx.maxToolCalls}) exceeded.`,
					terminate: true,
				};
			}
			// Bounded progress guard: block repeated identical failing NON-SAFE calls before execution;
			// safe read-only calls observe their 3rd attempt so externally created files are still visible.
			const progressBlock = ctx.progress.checkBeforeToolCall(
				toolCtx.toolCall.name,
				toolCtx.args,
				ctx.replayByToolName.get(toolCtx.toolCall.name) ?? "never",
			);
			if (progressBlock) {
				this.store.appendMessage(
					ctx.sessionId,
					makeErrorToolResult(
						toolCtx.toolCall.id,
						toolCtx.toolCall.name,
						progressBlock.reason,
						progressBlock.code,
						this.now(),
					),
					ctx.runId,
					ctx.authSource,
				);
				this.emit(
					ctx.sessionId,
					"progress.blocked",
					{
						toolCallId: toolCtx.toolCall.id,
						toolName: toolCtx.toolCall.name,
						code: progressBlock.code,
						reason: progressBlock.reason,
					},
					ctx.runId,
				);
				return {
					block: true,
					reason: progressBlock.reason,
					...(ctx.progress.shouldStopNoProgress() ? { terminate: true } : {}),
				};
			}
			const origRes = await origBeforeToolCall?.(toolCtx, signal);
			if (!origRes?.block) {
				this.store.incrementRunBudget(ctx.sessionId, ctx.runId, ctx.epoch, "tool_calls_used");
				ctx.toolCallsUsed++;
			}
			return origRes;
		};

		// Wrap finishTurn: suspend cleanly, enforce hard limits BEFORE heuristic stops, detect ABAB cycles,
		// allow one bounded recovery for empty post-tool user replies, and halt runaway truncation / no-progress loops.
		const origFinishTurn = agent.finishTurn;
		agent.finishTurn = async (turn, signal) => {
			if (ctx.suspend) return { action: "end" };
			const turnCalls = extractToolCalls(turn.message);
			const needsAnotherTurn = turn.toolResults.length > 0 || agent.hasQueuedMessages();
			if (ctx.limitHit) {
				return { action: "end" };
			}
			if (ctx.turnsUsed >= ctx.maxTurns && needsAnotherTurn) {
				const hadQueuedMessages = agent.hasQueuedMessages();
				if (hadQueuedMessages) agent.clearAllQueues();
				ctx.limitHit = { kind: "max_turns", limit: ctx.maxTurns, used: ctx.turnsUsed, hadQueuedMessages };
				return { action: "end" };
			}
			if (ctx.progress.shouldStopTruncated()) return { action: "end" };
			if (ctx.progress.shouldStopNoProgress()) return { action: "end" };
			if (turn.toolResults.length > 0 && turn.message.stopReason !== "length") {
				const ababWarning = ctx.progress.observeCompletedTurnBatch(turnCalls, turn.toolResults);
				if (ababWarning) {
					this.emit(ctx.sessionId, "progress.warning", { reason: "abab_cycle", message: ababWarning }, ctx.runId);
				}
			}
			const res = await origFinishTurn?.(turn, signal);
			if (res?.action === "end") return res;
			if (
				!needsAnotherTurn &&
				ctx.progress.tryScheduleEmptyPostToolRetry({
					inputKind: ctx.inputKind,
					stopReason: turn.message.stopReason,
					hasToolCalls: turnCalls.length > 0,
					finalText: extractAssistantText(turn.message),
					turnsUsed: ctx.turnsUsed,
					maxTurns: ctx.maxTurns,
				})
			) {
				this.emit(ctx.sessionId, "progress.warning", { reason: "empty_post_tool_retry" }, ctx.runId);
				return { action: "continue" };
			}
			if (
				turn.toolResults.length > 0 &&
				!ctx.cancelled &&
				!ctx.closing &&
				!this.closing &&
				turn.message.stopReason !== "length" &&
				binding.shouldEndAfterToolBatch
			) {
				const decision = binding.shouldEndAfterToolBatch({
					sessionId: ctx.sessionId,
					runId: ctx.runId,
					inputKind: ctx.inputKind,
					assistantText: extractAssistantText(turn.message),
					toolCalls: turnCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
					toolResults: turn.toolResults.map((r) => ({
						toolCallId: r.toolCallId,
						toolName: r.toolName,
						isError: Boolean(r.isError),
						details: r.details,
					})),
					hasQueuedMessages: agent.hasQueuedMessages(),
				});
				if (decision !== false && decision.end) {
					const prevText = (ctx.lastAssistantText ?? "").trim();
					if (!prevText && decision.finalText.trim()) {
						ctx.lastAssistantText = decision.finalText;
						this.store.appendMessage(
							ctx.sessionId,
							{
								role: "assistant",
								content: [{ type: "text", text: decision.finalText }],
								api: turn.message.api,
								provider: turn.message.provider,
								model: turn.message.model,
								usage: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 0,
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
								},
								stopReason: "stop",
								timestamp: this.now(),
							},
							ctx.runId,
							ctx.authSource,
						);
					}
					return { action: "end" };
				}
			}
			return res === undefined ? undefined : res;
		};

		let persistedInitialSystem = history.length > 0;
		agent.subscribe((event: AgentEvent) => {
			const row = this.store.getRun(ctx.sessionId, ctx.runId);
			const activeOk =
				row !== undefined && row.epoch === ctx.epoch && (row.status === "running" || ctx.suspend !== undefined);
			if (!activeOk) return;

			if (event.type === "message_start" && !persistedInitialSystem && event.message.role !== "system") {
				const lead = agent.state.messages[0];
				if (lead?.role === "system") {
					this.store.appendMessage(ctx.sessionId, lead, ctx.runId, ctx.authSource);
					persistedInitialSystem = true;
				}
			}
			if (event.type === "tool_execution_start") {
				this.emit(
					ctx.sessionId,
					"tool.started",
					{ toolCallId: event.toolCallId, toolName: event.toolName },
					ctx.runId,
				);
				return;
			}
			if (event.type === "tool_execution_end") {
				if (ctx.suspend && event.toolCallId === ctx.suspend.toolCallId) return;
				// tool-runner.ts already emitted the canonical `tool.completed` event (with attempt).
				const tracked = this.store.getToolExecution(ctx.runId, event.toolCallId);
				if (tracked && tracked.status !== "intent") return;
				this.emit(
					ctx.sessionId,
					"tool.completed",
					{
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						isError: event.isError,
						...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
					},
					ctx.runId,
				);
				return;
			}
			if (event.type === "message_update") {
				if (event.message.role === "assistant" && !ctx.cancelled && !ctx.closing) {
					const partialText = extractAssistantText(event.message);
					if (partialText) {
						this.emitStreamPreview(ctx.sessionId, ctx.runId, partialText);
					}
				}
				return;
			}
			if (event.type !== "message_end") return;
			const msg = event.message;

			if (msg.role === "user") {
				let sourceKind: MessageSourceKind = "unknown";
				if (!ctx.sawInitialPromptUser) {
					ctx.sawInitialPromptUser = true;
					sourceKind =
						run.triggerChainId !== undefined ? "scheduled" : run.inputKind === "notice" ? "notice" : "user";
				} else {
					const steerItem = ctx.inFlightSteerByMessage.get(msg);
					if (steerItem) {
						ctx.inFlightSteerByMessage.delete(msg);
						sourceKind = "steer";
						if (this.store.markInputConsumed(steerItem.inputId, ctx.sessionId, ctx.runId, ctx.epoch)) {
							this.emit(ctx.sessionId, "input.consumed", { inputId: steerItem.inputId }, ctx.runId);
							ctx.consumedAwaitingRequest.push(steerItem);
						}
					}
				}
				const storedUser = this.store.appendMessage(ctx.sessionId, msg, ctx.runId, ctx.authSource, sourceKind);
				const userRef: ToolResultRefInfo = {
					ref: formatToolResultRef(storedUser.id),
					messageId: storedUser.id,
					...(storedUser.runId ? { runId: storedUser.runId } : {}),
				};
				refByMessageObj.set(msg, userRef);
				sourceByMessageObj.set(msg, {
					sourceKind: storedUser.sourceKind,
					ref: userRef,
					createdAt: storedUser.createdAt,
				});
				return;
			}

			if (msg.role === "assistant") {
				this.clearStreamPreview(ctx.sessionId, ctx.runId);
				if (ctx.closing && msg.stopReason === "aborted") {
					return;
				}
				for (const tc of extractToolCalls(msg)) {
					ctx.callArgsById.set(tc.id, tc.arguments);
				}
				ctx.progress.recordAssistantTurn(msg);
				if (msg.stopReason === "length" && extractToolCalls(msg).length > 0) {
					this.emit(
						ctx.sessionId,
						"progress.warning",
						{
							reason: "truncated_tool_calls",
							toolNames: Array.from(new Set(extractToolCalls(msg).map((c) => c.name))),
						},
						ctx.runId,
					);
				}
				ctx.lastStopReason = msg.stopReason;
				if (msg.errorMessage) ctx.lastErrorMessage = msg.errorMessage;
				if (msg.stopReason !== "aborted" && msg.stopReason !== "error") {
					ctx.lastAssistantText = extractAssistantText(msg);
				}
				const storedAsst = this.store.appendMessage(ctx.sessionId, msg, ctx.runId, ctx.authSource);
				refByMessageObj.set(msg, {
					ref: formatToolResultRef(storedAsst.id),
					messageId: storedAsst.id,
					...(storedAsst.runId ? { runId: storedAsst.runId } : {}),
				});
				return;
			}

			if (msg.role === "toolResult") {
				// Suppress ONLY the suspended ask/approval call's internal placeholder result;
				// keep paired "未执行..." results from blocked siblings!
				if (ctx.suspend && msg.toolCallId === ctx.suspend.toolCallId) {
					return;
				}
				// Persist (or fetch deduplicated canonical row) first so runtime-injected `details.code`
				// values (e.g. BATCH_DEFERRED, PROGRESS_LOOP_BLOCKED, PROGRESS_NO_NEW_INFO) are preserved
				// when updating ProgressGuard.
				const stored = this.store.appendMessage(ctx.sessionId, msg, ctx.runId, ctx.authSource);
				const canonicalTr = stored.message as ToolResultMessage;
				const obs = ctx.progress.recordToolResult(
					canonicalTr,
					ctx.callArgsById.get(canonicalTr.toolCallId),
					ctx.replayByToolName.get(canonicalTr.toolName),
				);
				if (obs.kind === "warning" || obs.kind === "unknown") {
					this.emit(
						ctx.sessionId,
						"progress.warning",
						{
							reason: obs.kind === "unknown" ? "unknown_effect" : "no_progress_warning",
							toolName: canonicalTr.toolName,
							toolCallId: canonicalTr.toolCallId,
							...(obs.message ? { message: obs.message } : {}),
						},
						ctx.runId,
					);
				}
				refByMessageObj.set(msg, {
					ref: formatToolResultRef(stored.id),
					messageId: stored.id,
					...(stored.runId ? { runId: stored.runId } : {}),
					...(stored.toolCallId ? { toolCallId: stored.toolCallId } : {}),
				});
				return;
			}

			this.store.appendMessage(ctx.sessionId, msg, ctx.runId, ctx.authSource);
		});

		this.activeBySession.set(ctx.sessionId, ctx);
		this.activeByRun.set(ctx.runId, ctx);

		void (async () => {
			try {
				if (kind === "prompt") {
					await agent.prompt(run.promptText);
				} else {
					await this.executeApprovedCallIfPending(ctx, binding);
					if (ctx.cancelled || ctx.closing || this.closing || ctx.limitHit || ctx.forceBlockedOutcome) return;
					if (!this.hasCompleteToolPairing(ctx.sessionId, ctx.runId)) {
						ctx.lastStopReason = "error";
						ctx.lastErrorMessage = "Transcript has unpaired tool calls; refusing to continue.";
						return;
					}
					const freshRows = this.store.listMessages(ctx.sessionId);
					registerHistoryRows(freshRows);
					agent.state.messages = freshRows.map((m) => m.message);
					// Hydrate progress & factual tallies strictly from this run's persisted history so
					// suspend/resume and crash recovery never forget prior errors, truncations, or receipts.
					ctx.progress.hydrateFromRunHistory(
						freshRows.filter((m) => m.runId === ctx.runId),
						this.store.listToolExecutions(ctx.sessionId, ctx.runId),
						ctx.resumedAfterUserInput,
					);
					if (!ctx.resumedAfterUserInput && this.store.getRunPlan(ctx.sessionId, ctx.runId)) {
						ctx.progress.markPlanViewNeeded("resumed");
					}
					// Re-inject persisted unconsumed `accepted` steers via Pi's native steer() queue!
					const unconsumed = this.store.rebindAcceptedInputsEpoch(ctx.sessionId, ctx.runId, ctx.epoch);
					for (const inp of unconsumed) {
						const steerMsg: AgentMessage = {
							role: "user",
							content: [{ type: "text", text: inp.text }],
							timestamp: this.now(),
						};
						ctx.inFlightSteerByMessage.set(steerMsg, { inputId: inp.id, text: inp.text });
						agent.steer(steerMsg);
					}
					await agent.continue();
				}
			} catch (error) {
				ctx.lastStopReason = ctx.cancelled ? "aborted" : "error";
				ctx.lastErrorMessage = error instanceof Error ? error.message : String(error);
			} finally {
				this.finalizeRun(ctx);
			}
		})();
	}

	private finalizeRun(ctx: ActiveRunContext): void {
		this.clearStreamPreview(ctx.sessionId, ctx.runId);
		if (this.activeBySession.get(ctx.sessionId) === ctx) this.activeBySession.delete(ctx.sessionId);
		if (this.activeByRun.get(ctx.runId) === ctx) this.activeByRun.delete(ctx.runId);

		try {
			const latestPlan = this.store.getRunPlan(ctx.sessionId, ctx.runId);
			const buildFacts = (
				stopCause: Parameters<RunProgressGuard["buildFacts"]>[0]["stopCause"],
				finalText = ctx.lastAssistantText ?? "",
			) => ({
				...ctx.progress.buildFacts({
					stopCause,
					inputKind: ctx.inputKind,
					finalText,
					providerRequestsUsed: ctx.providerRequestsUsed,
					plan: latestPlan,
					...(ctx.forceBlockedOutcome ? { overrideOutcome: "blocked" as const } : {}),
				}),
				...(ctx.nestedToolCallsUsed > 0 ? { nestedToolCallsUsed: ctx.nestedToolCallsUsed } : {}),
				...(ctx.maxNestedToolCalls !== undefined ? { maxNestedToolCalls: ctx.maxNestedToolCalls } : {}),
			});

			if (ctx.suspend) {
				// Preserve unconsumed `accepted` steers and waiting_* status cleanly.
				// Emit waiting_* only after the tool batch has exited and all sibling toolResults are persisted,
				// AND after activeByRun/activeBySession are cleared so synchronous listeners resume cleanly.
				if (ctx.agent.hasQueuedMessages()) ctx.agent.clearAllQueues();
				const pendingSuspend = ctx.suspend;
				const current = this.store.getRun(ctx.sessionId, ctx.runId);
				if (
					pendingSuspend.eventPayload &&
					current &&
					current.epoch === ctx.epoch &&
					current.status === pendingSuspend.kind
				) {
					const facts = buildFacts(pendingSuspend.kind);
					this.store.transitionRunStatus(ctx.sessionId, ctx.runId, [pendingSuspend.kind], pendingSuspend.kind, {
						expectedEpoch: ctx.epoch,
						outcome: facts.outcome,
						executionFacts: facts,
					});
					this.emit(
						ctx.sessionId,
						pendingSuspend.kind === "waiting_input" ? "run.waiting_input" : "run.waiting_approval",
						{ ...pendingSuspend.eventPayload, outcome: facts.outcome, stopCause: facts.stopCause },
						ctx.runId,
					);
				}
				if (!this.closed && !this.closing) {
					this.pumpQueues();
				}
				return;
			}
			if (ctx.agent.hasQueuedMessages()) ctx.agent.clearAllQueues();

			const current = this.store.getRun(ctx.sessionId, ctx.runId);
			if (!current || current.epoch !== ctx.epoch || current.status !== "running") {
				return;
			}

			// Graceful shutdown while run was in flight: mark `interrupted` (NOT completed or user-cancelled)
			// and preserve unconsumed steers and any unfinished `intent` rows for safe reopen/recovery.
			if (ctx.closing || this.closing) {
				const facts = buildFacts("interrupted");
				const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "interrupted", {
					expectedEpoch: ctx.epoch,
					errorSummary: "Runtime closed while run was active.",
					outcome: facts.outcome,
					executionFacts: facts,
				});
				if (updated) {
					this.emit(
						ctx.sessionId,
						"run.interrupted",
						{ runId: ctx.runId, epoch: ctx.epoch, cause: "close", outcome: facts.outcome },
						ctx.runId,
					);
				}
				return;
			}

			this.discardRemainingInputs(ctx.sessionId, ctx.runId, ctx.epoch);

			// Check explicit execution limits BEFORE generic `aborted` because our prepareRequest
			// budget guard aborts the request when turnsUsed is already at maxTurns.
			if (ctx.limitHit) {
				const summary = `Stopped: reached ${ctx.limitHit.kind} limit (${ctx.limitHit.used}/${ctx.limitHit.limit}).`;
				const partialText = ctx.lastAssistantText ?? "";
				const facts = buildFacts(ctx.limitHit.kind, partialText);
				this.fillMissingToolResults(ctx.sessionId, ctx.runId, summary);
				const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "failed", {
					expectedEpoch: ctx.epoch,
					...(partialText ? { resultText: partialText } : {}),
					errorSummary: summary,
					outcome: facts.outcome,
					executionFacts: facts,
					limitKind: ctx.limitHit.kind,
					limitUsed: ctx.limitHit.used,
					limitMax: ctx.limitHit.limit,
					setFinishedAt: true,
				});
				if (updated) {
					this.emit(
						ctx.sessionId,
						"run.limit_reached",
						{
							kind: ctx.limitHit.kind,
							used: ctx.limitHit.used,
							limit: ctx.limitHit.limit,
							hadQueuedMessages: ctx.limitHit.hadQueuedMessages,
							outcome: facts.outcome,
							stopCause: facts.stopCause,
							deliverable: facts.deliverable,
							providerRequestsUsed: facts.providerRequestsUsed,
							...(facts.openGaps.length > 0 ? { openGaps: facts.openGaps } : {}),
						},
						ctx.runId,
					);
				}
			} else if (ctx.cancelled || current.cancelRequested || ctx.lastStopReason === "aborted") {
				const facts = buildFacts("cancelled");
				this.fillMissingToolResults(ctx.sessionId, ctx.runId, "Operation cancelled by user.");
				const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "cancelled", {
					expectedEpoch: ctx.epoch,
					cancelRequested: true,
					outcome: facts.outcome,
					executionFacts: facts,
					setFinishedAt: true,
				});
				if (updated) {
					this.emit(
						ctx.sessionId,
						"run.cancelled",
						{ runId: ctx.runId, previousStatus: "running", outcome: facts.outcome },
						ctx.runId,
					);
				}
			} else if (ctx.lastStopReason === "error") {
				const safeErr =
					ctx.lastErrorMessage === "Transcript has unpaired tool calls; refusing to continue."
						? ctx.lastErrorMessage
						: this.redactor.safeError(ctx.lastErrorMessage, ctx.authSource);
				const partialText = ctx.lastAssistantText ?? "";
				const facts = buildFacts("error", partialText);
				this.fillMissingToolResults(ctx.sessionId, ctx.runId, safeErr);
				const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "failed", {
					expectedEpoch: ctx.epoch,
					...(partialText ? { resultText: partialText } : {}),
					errorSummary: safeErr,
					outcome: facts.outcome,
					executionFacts: facts,
					setFinishedAt: true,
				});
				if (updated) {
					this.emit(
						ctx.sessionId,
						"run.failed",
						{
							errorSummary: safeErr,
							outcome: facts.outcome,
							stopCause: facts.stopCause,
							deliverable: facts.deliverable,
							providerRequestsUsed: facts.providerRequestsUsed,
							...(facts.openGaps.length > 0 ? { openGaps: facts.openGaps } : {}),
						},
						ctx.runId,
					);
				}
			} else if (ctx.lastStopReason === "length" || ctx.progress.shouldStopTruncated()) {
				const partialText = ctx.lastAssistantText ?? "";
				const facts = buildFacts("length", partialText);
				this.fillMissingToolResults(ctx.sessionId, ctx.runId, OUTPUT_TRUNCATED_ERROR);
				const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "failed", {
					expectedEpoch: ctx.epoch,
					...(partialText ? { resultText: partialText } : {}),
					errorSummary: OUTPUT_TRUNCATED_ERROR,
					outcome: facts.outcome,
					executionFacts: facts,
					setFinishedAt: true,
				});
				if (updated) {
					this.emit(
						ctx.sessionId,
						"run.failed",
						{
							errorSummary: OUTPUT_TRUNCATED_ERROR,
							stopReason: "length",
							truncated: true,
							partialResultLength: partialText.length,
							outcome: facts.outcome,
							stopCause: facts.stopCause,
							deliverable: facts.deliverable,
							providerRequestsUsed: facts.providerRequestsUsed,
							...(facts.openGaps.length > 0 ? { openGaps: facts.openGaps } : {}),
						},
						ctx.runId,
					);
				}
			} else if (ctx.progress.shouldStopNoProgress()) {
				const partialText = ctx.lastAssistantText ?? "";
				const facts = buildFacts("no_progress", partialText);
				this.fillMissingToolResults(ctx.sessionId, ctx.runId, NO_PROGRESS_ERROR);
				const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "failed", {
					expectedEpoch: ctx.epoch,
					...(partialText ? { resultText: partialText } : {}),
					errorSummary: NO_PROGRESS_ERROR,
					outcome: facts.outcome,
					executionFacts: facts,
					setFinishedAt: true,
				});
				if (updated) {
					this.emit(
						ctx.sessionId,
						"progress.stopped",
						{
							reason: "no_progress",
							outcome: facts.outcome,
							progressInterventions: facts.progressInterventions,
							openGaps: facts.openGaps,
						},
						ctx.runId,
					);
					this.emit(
						ctx.sessionId,
						"run.failed",
						{
							errorSummary: NO_PROGRESS_ERROR,
							stopCause: "no_progress",
							outcome: facts.outcome,
							deliverable: facts.deliverable,
							...(facts.openGaps.length > 0 ? { openGaps: facts.openGaps } : {}),
						},
						ctx.runId,
					);
				}
			} else {
				const finalText = ctx.lastAssistantText ?? "";
				const unresolvedTruncated = ctx.progress.getUnresolvedTruncatedTools();
				if (ctx.progress.hasUnknownEffects()) {
					const errorSummary = "UNKNOWN_EFFECT: One or more tool executions have unknown outcome.";
					const facts = buildFacts("unknown_effect", finalText);
					const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "failed", {
						expectedEpoch: ctx.epoch,
						...(finalText ? { resultText: finalText } : {}),
						errorSummary,
						outcome: facts.outcome,
						executionFacts: facts,
						setFinishedAt: true,
					});
					if (updated) {
						this.emit(
							ctx.sessionId,
							"run.failed",
							{
								errorSummary,
								stopCause: facts.stopCause,
								outcome: facts.outcome,
								deliverable: facts.deliverable,
								openGaps: facts.openGaps,
							},
							ctx.runId,
						);
					}
				} else if (unresolvedTruncated.length > 0) {
					const errorSummary = `OUTPUT_TRUNCATED: Truncated tool call(s) were not recovered: ${unresolvedTruncated.join(", ")}.`;
					const facts = buildFacts("length", finalText);
					const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "failed", {
						expectedEpoch: ctx.epoch,
						...(finalText ? { resultText: finalText } : {}),
						errorSummary,
						outcome: facts.outcome,
						executionFacts: facts,
						setFinishedAt: true,
					});
					if (updated) {
						this.emit(
							ctx.sessionId,
							"run.failed",
							{
								errorSummary,
								stopReason: "length",
								truncated: true,
								unresolvedTruncatedTools: unresolvedTruncated,
								partialResultLength: finalText.length,
								outcome: facts.outcome,
								stopCause: facts.stopCause,
								deliverable: facts.deliverable,
								openGaps: facts.openGaps,
							},
							ctx.runId,
						);
					}
				} else if (finalText.trim().length === 0 && ctx.inputKind === "user") {
					const facts = buildFacts("empty_response", finalText);
					const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "failed", {
						expectedEpoch: ctx.epoch,
						errorSummary: EMPTY_RESPONSE_ERROR,
						outcome: facts.outcome,
						executionFacts: facts,
						setFinishedAt: true,
					});
					if (updated) {
						this.emit(
							ctx.sessionId,
							"run.failed",
							{
								errorSummary: EMPTY_RESPONSE_ERROR,
								stopCause: facts.stopCause,
								outcome: facts.outcome,
								deliverable: facts.deliverable,
								...(facts.openGaps.length > 0 ? { openGaps: facts.openGaps } : {}),
							},
							ctx.runId,
						);
					}
				} else {
					const facts = buildFacts("stop", finalText);
					const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "completed", {
						expectedEpoch: ctx.epoch,
						resultText: finalText,
						clearErrorSummary: true,
						outcome: facts.outcome,
						executionFacts: facts,
						setFinishedAt: true,
					});
					if (updated) {
						this.emit(
							ctx.sessionId,
							"run.completed",
							{
								runId: ctx.runId,
								stopReason: ctx.lastStopReason ?? "stop",
								resultLength: finalText.length,
								outcome: facts.outcome,
								stopCause: facts.stopCause,
								deliverable: facts.deliverable,
								providerRequestsUsed: facts.providerRequestsUsed,
								...(facts.truncatedTurnCount > 0 ? { truncatedTurnCount: facts.truncatedTurnCount } : {}),
								...(facts.planRemainingSteps > 0 ? { planRemainingSteps: facts.planRemainingSteps } : {}),
								...(facts.openGaps.length > 0 ? { openGaps: facts.openGaps } : {}),
							},
							ctx.runId,
						);
					}
				}
			}
		} finally {
			ctx.resolvePromise();
		}

		if (!this.closed && !this.closing) {
			this.pumpQueues();
		}
	}
}

export function openRuntime(options: RuntimeOptions): { runtime: Runtime; recovery: RecoverySummary } {
	const runtime = new Runtime(options);
	const recovery: RecoverySummary = options.readOnly
		? {
				interruptedRuns: 0,
				readyRuns: 0,
				waitingRuns: 0,
				expiredRequests: 0,
				unknownToolExecutions: 0,
				queuedRuns: 0,
			}
		: runtime.recover();
	return { runtime, recovery };
}
