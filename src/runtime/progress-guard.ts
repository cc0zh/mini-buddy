import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentMessage, AgentToolCall } from "../engine/index.ts";
import { ASK_USER_TOOL_NAME, canonicalJson, sha256Hex } from "./ask-gate.ts";
import { PLAN_UPDATE_TOOL_NAME, summarizePlanStatus } from "./execution-plan.ts";
import type {
	ExecutionPlan,
	ProgressPolicy,
	ReplayPolicy,
	RunExecutionFacts,
	RunInputKind,
	RunOutcome,
	RunStopCause,
	StoredMessageRecord,
	ToolExecutionRecord,
} from "./types.ts";

export const DEFAULT_MAX_REPEATED_ERRORS = 3; // Safe calls: observe 3rd identical failure (warn on 2nd, stop after 3rd) so externally created files recover; non-safe calls pre-block before 3rd attempt
export const DEFAULT_MAX_REPEATED_NO_NEW_INFO = 3; // Observe up to 3 identical unchanged results (warn on 2nd, stop after 3rd) — never pre-block a mutable read!
export const DEFAULT_MAX_CONSECUTIVE_BLOCKED = 2; // Stop cleanly if model hammers blocked repeats without changing approach
export const DEFAULT_MAX_TRUNCATED_TOOL_TURNS = 1; // Allow 1 bounded recovery turn after a truncated tool-call message

export const NO_PROGRESS_ERROR =
	"NO_PROGRESS: Execution stopped after repeated identical failures or unchanged calls without making progress.";
export const EMPTY_RESPONSE_ERROR = "EMPTY_RESPONSE: Model returned an empty response with no deliverable text.";

/** Non-business control codes emitted by Runtime itself (not a failure of the tool's logic). */
const DEFERRED_RESULT_CODES = new Set(["BATCH_DEFERRED", "CANCELLED"]);
const BLOCKED_RESULT_CODES = new Set([
	"APPROVAL_REQUIRED",
	"APPROVAL_DENIED",
	"APPROVAL_REVOKED",
	"APPROVAL_EXPIRED",
	"APPROVAL_RESOURCE_CHANGED",
	"APPROVAL_SCOPE_MISMATCH",
	"APPROVAL_ALREADY_USED",
	"PERMISSION_DENIED",
	"TOOL_IDENTITY_MISMATCH",
	"PROGRESS_LOOP_BLOCKED",
	"LIMIT_REACHED",
	"RECONCILED_NOT_APPLIED",
]);
const UNKNOWN_RESULT_CODES = new Set(["UNKNOWN_EFFECT", "INTERRUPTED_NO_INTENT"]);
/** Structured reference-lookup error codes tracked per tool so varying guessed refs still trip progress protection. */
const REF_LOOKUP_ERROR_CODES = new Set(["INVALID_REF", "NOT_FOUND_OR_DENIED"]);

function isMetaTool(toolName: string): boolean {
	return toolName === PLAN_UPDATE_TOOL_NAME || toolName === ASK_USER_TOOL_NAME;
}

export type RecoveryKeyResolver = (toolName: string, args: unknown) => string | undefined;
export interface RefLookupScope {
	container: string;
	runId?: string;
}
export type RefLookupScopeResolver = (toolName: string, args: unknown, details?: unknown) => RefLookupScope | undefined;

interface TrackedRefError {
	targetKey: string;
	toolName: string;
	container: string;
	runId?: string;
	suggestedRefs: Set<string>;
	streakKey: string;
}

function extractSuggestedRefs(details: unknown): Set<string> {
	const out = new Set<string>();
	if (!details || typeof details !== "object") return out;
	const arr = (details as { availableRefs?: unknown }).availableRefs;
	if (!Array.isArray(arr)) return out;
	for (const item of arr) {
		if (item && typeof item === "object" && typeof (item as { ref?: unknown }).ref === "string") {
			const ref = (item as { ref: string }).ref.trim();
			if (ref.length > 0) out.add(ref);
		}
	}
	return out;
}

function makeRefStreakKey(toolName: string, scope: RefLookupScope): string {
	return scope.runId ? `${toolName}\0${scope.container}\0run:${scope.runId}` : `${toolName}\0${scope.container}\0any`;
}

/**
 * Derive a deterministic operation identity for gap tracking & resolution:
 * - Default (no domain-owned equivalence): exact `(toolName, sha256(canonicalJson(args)))`.
 *   Invariant to JSON key order / omitted `undefined`, while ensuring distinct line ranges,
 *   pages, offsets, or targets on the same resource are NEVER treated as substitutable.
 * - Optional override: when a tool explicitly declares `getRecoveryKey(args)`, Runtime uses
 *   that non-empty key scoped to `toolName` so a corrected/complete retry can resolve its
 *   own prior failed/truncated attempt without hardcoding business field names in Runtime.
 */
const REDACTED_ARG_FIELDS = new Set([
	"content",
	"patch",
	"text",
	"body",
	"message",
	"answer",
	"userQuote",
	"newText",
	"oldText",
	"prompt",
	"background",
]);

function summarizeArgsForLabel(args: unknown): string {
	if (typeof args !== "object" || args === null || Array.isArray(args)) {
		return canonicalJson(args);
	}
	const out: Record<string, unknown> = {};
	for (const k of Object.keys(args as Record<string, unknown>).sort()) {
		const v = (args as Record<string, unknown>)[k];
		if (v === undefined) continue;
		if (REDACTED_ARG_FIELDS.has(k) && typeof v === "string") {
			out[k] = `[omitted:${v.length}chars]`;
		} else {
			out[k] = v;
		}
	}
	return JSON.stringify(out);
}

function describeOperation(
	toolName: string,
	args: unknown,
	resolveRecoveryKey?: RecoveryKeyResolver,
	formatText?: (raw: string, maxChars: number) => string,
): { key: string; label: string } {
	const safeFormat = (raw: string, max: number) =>
		formatText ? formatText(raw, max) : raw.length > max ? `${raw.slice(0, max)}…` : raw;
	if (args === undefined || args === null) {
		return { key: toolName, label: toolName };
	}
	if (resolveRecoveryKey) {
		try {
			const rawKey = resolveRecoveryKey(toolName, args);
			if (typeof rawKey === "string" && rawKey.trim().length > 0) {
				const clipped = safeFormat(rawKey.trim(), 160);
				const digest = sha256Hex(rawKey.trim());
				return { key: `${toolName}:eq:${digest}`, label: `${toolName}(${clipped})` };
			}
		} catch {
			// Fall back to exact canonical operation identity when tool-supplied resolver throws.
		}
	}
	const canonical = canonicalJson(args);
	if (canonical === "{}") {
		return { key: toolName, label: toolName };
	}
	const hash = sha256Hex(canonical);
	const display = summarizeArgsForLabel(args);
	const labelBody =
		display.length > 200 ? `${safeFormat(display, 180)}#${hash.slice(0, 8)}` : safeFormat(display, 200);
	return { key: `${toolName}:${hash}`, label: `${toolName}(${labelBody})` };
}

function extractResultText(msg: ToolResultMessage): string {
	return msg.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

function extractResultCode(msg: ToolResultMessage): string | undefined {
	if (msg.details && typeof msg.details === "object" && "code" in msg.details) {
		const code = (msg.details as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

function normalizeErrorSignature(text: string, code: string | undefined): string {
	if (code) return `code:${code}`;
	const firstLine = (text.split(/\r?\n/, 1)[0] ?? "").trim().slice(0, 200);
	return `msg:${firstLine}`;
}

export interface ProgressDecisionBlock {
	block: true;
	code: "PROGRESS_LOOP_BLOCKED";
	reason: string;
}

export interface ResolvedProgressPolicy {
	maxRepeatedErrors: number;
	maxRepeatedNoNewInfo: number;
	maxConsecutiveBlocked: number;
	maxTruncatedToolTurns: number;
}

export function resolveProgressPolicy(policy?: ProgressPolicy): ResolvedProgressPolicy {
	const pos = (v: number | undefined, fallback: number): number =>
		v !== undefined && Number.isSafeInteger(v) && v > 0 ? v : fallback;
	return {
		maxRepeatedErrors: pos(policy?.maxRepeatedErrors, DEFAULT_MAX_REPEATED_ERRORS),
		maxRepeatedNoNewInfo: pos(policy?.maxRepeatedNoNewInfo, DEFAULT_MAX_REPEATED_NO_NEW_INFO),
		maxConsecutiveBlocked: pos(policy?.maxConsecutiveBlocked, DEFAULT_MAX_CONSECUTIVE_BLOCKED),
		maxTruncatedToolTurns: pos(policy?.maxTruncatedToolTurns, DEFAULT_MAX_TRUNCATED_TOOL_TURNS),
	};
}

interface CallHistoryStats {
	toolName: string;
	argsHash: string;
	errorCount: number;
	lastErrorSig?: string;
	lastErrorPreview?: string;
	noNewInfoCount: number;
	lastResultHash?: string;
}

/**
 * Lightweight, per-run progress observer and guard embedded inside the single Pi loop.
 * - Uses structural `(toolName, argsHash, resultHash / errorSig)` fingerprints — no keyword blacklists,
 *   no global tool-name bans.
 * - Pagination, changed arguments, changed output, state-changing writes, user steer, answer, and approval
 *   all reset repeat/no-progress streaks cleanly.
 * - Tracks factual completion signals (completed/failed/blocked/unknown tools, truncated tool turns)
 *   independently of business semantics.
 */
export class RunProgressGuard {
	private readonly policy: ResolvedProgressPolicy;
	private readonly resolveRecoveryKey?: RecoveryKeyResolver;
	private readonly resolveRefScope?: RefLookupScopeResolver;
	private readonly formatText?: (raw: string, maxChars: number) => string;
	private readonly callStats = new Map<string, CallHistoryStats>();
	/** Map from stable operation identity (or tool-declared recovery key) -> redacted label. */
	private readonly activeErrorTargets = new Map<string, string>();
	private readonly unresolvedTruncatedTargets = new Map<string, string>();
	private readonly unknownToolIds = new Set<string>();
	private readonly refLookupErrorStreaks = new Map<string, number>();
	private readonly trackedRefErrors = new Map<string, TrackedRefError>();

	private completedToolCount = 0;
	private failedToolCount = 0;
	private blockedToolCount = 0;
	private truncatedTurnCount = 0;
	private consecutiveTruncatedTurns = 0;
	private consecutiveBlockedByGuard = 0;
	private progressInterventions = 0;
	private lowBudgetWarnedTurns = false;
	private lowBudgetWarnedTools = false;
	private emptyPostToolRetried = false;
	private steerSinceLastPlanUpdate = false;
	private recentTurnBatchKeys: string[] = [];
	private activeAbabEpisode?: string;
	private pendingFeedback: string[] = [];
	private needsPlanViewReason?: string;
	private forceStopNoProgress = false;
	private forceStopTruncated = false;

	constructor(
		policy?: ProgressPolicy,
		opts?: {
			resolveRecoveryKey?: RecoveryKeyResolver;
			resolveRefScope?: RefLookupScopeResolver;
			formatText?: (raw: string, maxChars: number) => string;
		},
	) {
		this.policy = resolveProgressPolicy(policy);
		this.resolveRecoveryKey = opts?.resolveRecoveryKey;
		this.resolveRefScope = opts?.resolveRefScope;
		this.formatText = opts?.formatText;
	}

	private opIdentity(toolName: string, args: unknown): { key: string; label: string } {
		return describeOperation(toolName, args, this.resolveRecoveryKey, this.formatText);
	}

	/**
	 * Rebuild observable counters and active repeat windows from persisted rows belonging
	 * STRICTLY to the active `runId`, so suspend/resume and process restart never forget facts.
	 */
	hydrateFromRunHistory(
		runMessages: readonly StoredMessageRecord[],
		toolExecutions: readonly ToolExecutionRecord[],
		resumedAfterUserInput: boolean,
	): void {
		const callById = new Map<string, AgentToolCall>();
		const replayById = new Map<string, ReplayPolicy>(toolExecutions.map((e) => [e.toolCallId, e.replayPolicy]));

		for (const exec of toolExecutions) {
			if (exec.status === "unknown") {
				this.unknownToolIds.add(exec.toolCallId);
			}
		}

		for (const row of runMessages) {
			const msg = row.message;
			if (msg.role === "assistant") {
				const asst = msg as AssistantMessage;
				const calls = asst.content.filter((b): b is AgentToolCall => b.type === "toolCall");
				for (const tc of calls) callById.set(tc.id, tc);
				if (asst.stopReason === "length" && calls.length > 0) {
					this.truncatedTurnCount++;
					this.consecutiveTruncatedTurns++;
					for (const tc of calls) {
						if (!isMetaTool(tc.name)) {
							const target = this.opIdentity(tc.name, tc.arguments);
							this.unresolvedTruncatedTargets.set(target.key, target.label);
						}
					}
				} else if (asst.stopReason !== "length") {
					this.consecutiveTruncatedTurns = 0;
				}
				continue;
			}
			if (msg.role === "toolResult") {
				const tr = msg as ToolResultMessage;
				const tc = callById.get(tr.toolCallId);
				const replay = replayById.get(tr.toolCallId);
				this.recordToolResult(tr, tc?.arguments, replay, { silent: true });
			}
		}

		if (resumedAfterUserInput) {
			this.resetRepeatStreaks();
			this.needsPlanViewReason = "resumed";
		}
	}

	private resetRepeatStreaks(): void {
		this.callStats.clear();
		this.refLookupErrorStreaks.clear();
		this.consecutiveBlockedByGuard = 0;
		this.recentTurnBatchKeys = [];
		this.activeAbabEpisode = undefined;
	}

	/** Reset repeat streaks when user steers, answers, approves, or a state-changing action succeeds. */
	onExternalProgress(reason: "user_steer" | "user_input" | "approval" | "mutation"): void {
		this.resetRepeatStreaks();
		if (reason === "user_steer") {
			this.steerSinceLastPlanUpdate = true;
			this.needsPlanViewReason = "user_steer";
		}
	}

	/** Mark that the agent refreshed its working plan in the current context (clears pre-steer staleness). */
	markPlanUpdated(): void {
		this.steerSinceLastPlanUpdate = false;
	}

	/** Mark that the working plan should be re-shown (e.g. after context compaction). */
	markPlanViewNeeded(reason: string): void {
		this.needsPlanViewReason = reason;
	}

	consumePlanViewReason(): string | undefined {
		const r = this.needsPlanViewReason;
		this.needsPlanViewReason = undefined;
		return r;
	}

	private addFeedback(message: string): void {
		if (!this.pendingFeedback.includes(message)) {
			this.pendingFeedback.push(message);
		}
	}

	/**
	 * Block repeated identical FAILING calls before execution ONLY for non-safe tools
	 * (`replayPolicy !== "safe"`). Pure read-only / idempotent `safe` calls are allowed
	 * to execute their 3rd attempt so an externally created file or cleared transient error
	 * is observed immediately; if it fails identically a 3rd time, `recordToolResult` stops
	 * the run cleanly as `no_progress`.
	 */
	checkBeforeToolCall(
		toolName: string,
		args: unknown,
		replayPolicy: ReplayPolicy = "never",
	): ProgressDecisionBlock | undefined {
		if (toolName === ASK_USER_TOOL_NAME) return undefined;
		if (replayPolicy === "safe") return undefined;
		const argsHash = sha256Hex(canonicalJson(args));
		const key = `${toolName}:${argsHash}`;
		const stat = this.callStats.get(key);
		if (!stat) return undefined;

		const blockThreshold = Math.max(1, this.policy.maxRepeatedErrors - 1);
		if (stat.errorCount >= blockThreshold) {
			this.consecutiveBlockedByGuard++;
			this.progressInterventions++;
			const preview = stat.lastErrorPreview ? ` Last error: ${stat.lastErrorPreview}` : "";
			const reason = `Repeated identical failing call blocked (${stat.errorCount} failed attempts for "${toolName}" with the same arguments).${preview} Change parameters, switch strategy, ask the user, or return verified partial results with open gaps.`;
			this.addFeedback(reason);
			if (this.consecutiveBlockedByGuard >= this.policy.maxConsecutiveBlocked) {
				this.forceStopNoProgress = true;
			}
			return { block: true, code: "PROGRESS_LOOP_BLOCKED", reason };
		}

		return undefined;
	}

	/** Record an assistant turn completion (specifically handles `stopReason === "length"` with tool calls). */
	recordAssistantTurn(message: AssistantMessage): void {
		const calls = message.content.filter((b): b is AgentToolCall => b.type === "toolCall");
		if (message.stopReason === "length" && calls.length > 0) {
			this.truncatedTurnCount++;
			this.consecutiveTruncatedTurns++;
			this.progressInterventions++;
			for (const tc of calls) {
				if (!isMetaTool(tc.name)) {
					const target = this.opIdentity(tc.name, tc.arguments);
					this.unresolvedTruncatedTargets.set(target.key, target.label);
				}
			}
			if (this.consecutiveTruncatedTurns > this.policy.maxTruncatedToolTurns) {
				this.forceStopTruncated = true;
			} else {
				const names = Array.from(new Set(calls.map((c) => c.name))).join(", ");
				this.addFeedback(
					`Previous response hit the output length limit (stopReason=length), so tool call(s) [${names}] were NOT executed. Re-issue with smaller/complete arguments, or summarize verified partial progress and remaining gaps.`,
				);
			}
			return;
		}
		if (message.stopReason !== "length") {
			this.consecutiveTruncatedTurns = 0;
		}
	}

	/** Observe a completed or errored tool result message and update both repeat detectors and factual tallies. */
	recordToolResult(
		tr: ToolResultMessage,
		args: unknown,
		replayPolicy?: ReplayPolicy,
		opts?: { silent?: boolean },
	): { kind: "none" | "warning" | "unknown"; message?: string } {
		const toolName = tr.toolName;
		const code = extractResultCode(tr);
		const text = extractResultText(tr);

		if (code && DEFERRED_RESULT_CODES.has(code)) {
			return { kind: "none" };
		}
		if (code && UNKNOWN_RESULT_CODES.has(code)) {
			this.unknownToolIds.add(tr.toolCallId);
			if (!opts?.silent) {
				this.progressInterventions++;
				const msg = `Tool "${toolName}" (${tr.toolCallId}) has UNKNOWN effect. Do NOT assume it succeeded and do NOT retry it blindly; report the unknown state or ask the user to verify.`;
				this.addFeedback(msg);
				return { kind: "unknown", message: msg };
			}
			return { kind: "none" };
		}
		if (code && BLOCKED_RESULT_CODES.has(code)) {
			// Blocked by approval/permission/progress guard.
			if (code !== "PROGRESS_LOOP_BLOCKED") {
				this.blockedToolCount++;
			}
			if (!isMetaTool(toolName) && code !== "PROGRESS_LOOP_BLOCKED") {
				const target = this.opIdentity(toolName, args);
				this.activeErrorTargets.set(target.key, target.label);
			}
			return { kind: "none" };
		}

		const isErr = Boolean(tr.isError);
		const meta = isMetaTool(toolName);
		const target = this.opIdentity(toolName, args);
		if (!isErr) {
			if (!meta) {
				this.completedToolCount++;
				this.activeErrorTargets.delete(target.key);
				this.unresolvedTruncatedTargets.delete(target.key);
				// Resolve a prior invalid-ref gap ONLY on a real valid ref recall covering that exact
				// tool/container/run (never from an unrelated overview, other Worker, other Run, or unrelated doc).
				const det =
					tr.details && typeof tr.details === "object" ? (tr.details as Record<string, unknown>) : undefined;
				const isOverview = det?.mode === "overview";
				const recalledRef = typeof det?.ref === "string" && det.ref.trim().length > 0 ? det.ref.trim() : undefined;
				const recalledRunId =
					typeof det?.runId === "string" && det.runId.trim().length > 0 ? det.runId.trim() : undefined;
				if (recalledRef && !isOverview) {
					const successScope = this.resolveRefScope?.(toolName, args, tr.details);
					if (successScope) {
						for (const [errKey, entry] of this.trackedRefErrors) {
							if (entry.toolName !== toolName) continue;
							if (entry.container !== successScope.container) continue;
							if (entry.runId !== undefined && recalledRunId !== entry.runId) continue;
							const covered =
								(entry.suggestedRefs.size > 0 && entry.suggestedRefs.has(recalledRef)) ||
								(entry.runId !== undefined && recalledRunId === entry.runId);
							if (!covered) continue;
							this.activeErrorTargets.delete(entry.targetKey);
							this.trackedRefErrors.delete(errKey);
							this.refLookupErrorStreaks.delete(entry.streakKey);
						}
						this.refLookupErrorStreaks.delete(makeRefStreakKey(toolName, successScope));
						if (recalledRunId) {
							this.refLookupErrorStreaks.delete(
								makeRefStreakKey(toolName, { container: successScope.container, runId: recalledRunId }),
							);
						}
					}
				}
			}
			// A successful non-safe mutation (write/patch/side-effect) changes world state,
			// so prior read repeat counts are legitimately invalidated.
			if (!meta && replayPolicy === "never") {
				this.resetRepeatStreaks();
			}
		} else if (!meta) {
			this.failedToolCount++;
			this.activeErrorTargets.set(target.key, target.label);
		}

		// Detect repeated invalid/missing reference lookups scoped to the same tool + target container/run.
		if (!meta && isErr && code && REF_LOOKUP_ERROR_CODES.has(code)) {
			const scope = this.resolveRefScope?.(toolName, args, tr.details);
			if (scope) {
				const streakKey = makeRefStreakKey(toolName, scope);
				const nextCount = (this.refLookupErrorStreaks.get(streakKey) ?? 0) + 1;
				this.refLookupErrorStreaks.set(streakKey, nextCount);
				const suggestedRefs = extractSuggestedRefs(tr.details);
				const existing = this.trackedRefErrors.get(target.key);
				if (existing) {
					for (const r of suggestedRefs) existing.suggestedRefs.add(r);
				} else {
					this.trackedRefErrors.set(target.key, {
						targetKey: target.key,
						toolName,
						container: scope.container,
						...(scope.runId ? { runId: scope.runId } : {}),
						suggestedRefs,
						streakKey,
					});
				}
				if (!opts?.silent && nextCount >= this.policy.maxRepeatedErrors) {
					this.progressInterventions++;
					this.forceStopNoProgress = true;
					const msg = `Tool "${toolName}" hit ${nextCount} consecutive ${code} lookup errors on the same target (${scope.container}${scope.runId ? `/${scope.runId}` : ""}). Stopping to avoid wasted turns.`;
					this.addFeedback(msg);
					return { kind: "warning", message: msg };
				}
				const warnThreshold = Math.max(2, this.policy.maxRepeatedErrors - 1);
				if (!opts?.silent && nextCount === warnThreshold) {
					this.progressInterventions++;
					const msg = `Tool "${toolName}" hit ${nextCount} consecutive ${code} lookup errors on the same target. Stop guessing msg: IDs; use availableRefs from the error response.`;
					this.addFeedback(msg);
					return { kind: "warning", message: msg };
				}
			}
		}

		// Track structural repeat detection only when we have args (plan_update included to stop plan-spam loops).
		if (args === undefined || toolName === ASK_USER_TOOL_NAME) {
			return { kind: "none" };
		}
		const argsHash = sha256Hex(canonicalJson(args));
		const key = `${toolName}:${argsHash}`;
		const prev = this.callStats.get(key) ?? {
			toolName,
			argsHash,
			errorCount: 0,
			noNewInfoCount: 0,
		};

		if (isErr) {
			const sig = normalizeErrorSignature(text, code);
			if (prev.lastErrorSig === sig) {
				prev.errorCount++;
			} else {
				prev.errorCount = 1;
				prev.lastErrorSig = sig;
			}
			prev.noNewInfoCount = 0;
			prev.lastResultHash = undefined;
			prev.lastErrorPreview = text.split(/\r?\n/, 1)[0]?.trim().slice(0, 140);
			this.callStats.set(key, prev);

			if (!opts?.silent && prev.errorCount >= this.policy.maxRepeatedErrors) {
				this.progressInterventions++;
				this.forceStopNoProgress = true;
				const preview = prev.lastErrorPreview ? ` (${prev.lastErrorPreview})` : "";
				const msg = `Call "${toolName}" failed identically ${prev.errorCount} times with the same arguments${preview}. Stopping to avoid wasted turns.`;
				this.addFeedback(msg);
				return { kind: "warning", message: msg };
			}
			const warnThreshold = Math.max(2, this.policy.maxRepeatedErrors - 1);
			if (!opts?.silent && prev.errorCount === warnThreshold) {
				this.progressInterventions++;
				const preview = prev.lastErrorPreview ? ` (${prev.lastErrorPreview})` : "";
				const nextAction =
					replayPolicy === "safe"
						? "If it fails identically on the next check, execution will stop."
						: "Repeating it again will be blocked.";
				const msg = `Call "${toolName}" failed identically ${prev.errorCount} times with the same arguments${preview}. ${nextAction} Adjust parameters, use another approach, ask the user, or return partial facts with blockers.`;
				this.addFeedback(msg);
				return { kind: "warning", message: msg };
			}
			return { kind: "none" };
		}

		// Non-error result: changed output means progress/external change -> reset repeat counter!
		const resultHash = sha256Hex(`${toolName}\n${text}`);
		if (prev.lastResultHash === resultHash) {
			prev.noNewInfoCount++;
		} else {
			prev.noNewInfoCount = 1;
			prev.lastResultHash = resultHash;
			prev.errorCount = 0;
			prev.lastErrorSig = undefined;
			prev.lastErrorPreview = undefined;
			this.consecutiveBlockedByGuard = 0;
		}
		this.callStats.set(key, prev);

		if (!opts?.silent && prev.noNewInfoCount >= this.policy.maxRepeatedNoNewInfo) {
			this.progressInterventions++;
			this.forceStopNoProgress = true;
			const msg = `Call "${toolName}" returned identical output ${prev.noNewInfoCount} times with the same arguments (no new information). Stopping to avoid wasted turns.`;
			this.addFeedback(msg);
			return { kind: "warning", message: msg };
		}
		if (!opts?.silent && prev.noNewInfoCount === this.policy.maxRepeatedNoNewInfo - 1 && prev.noNewInfoCount >= 2) {
			this.progressInterventions++;
			const msg = `Call "${toolName}" returned identical output ${prev.noNewInfoCount} times with the same arguments (no new information). If unchanged on the next check, execution will stop.`;
			this.addFeedback(msg);
			return { kind: "warning", message: msg };
		}
		return { kind: "none" };
	}

	/** Emit a single concise low-budget warning when turns or tool calls are nearly exhausted. */
	checkBudgetFeedback(turnsUsed: number, maxTurns: number, toolCallsUsed: number, maxToolCalls: number): string[] {
		const emitted: string[] = [];
		const remTurns = maxTurns - turnsUsed;
		const remTools = maxToolCalls - toolCallsUsed;
		const turnWarnThreshold = maxTurns >= 4 ? 2 : maxTurns >= 3 ? 1 : 0;
		if (turnWarnThreshold > 0 && remTurns > 0 && remTurns <= turnWarnThreshold && !this.lowBudgetWarnedTurns) {
			this.lowBudgetWarnedTurns = true;
			this.progressInterventions++;
			const msg = `Low turn budget: ${remTurns}/${maxTurns} turn(s) remaining (${remTools}/${maxToolCalls} tool calls left). Prioritize finalizing verified results or reporting partial progress with open gaps.`;
			this.addFeedback(msg);
			emitted.push(msg);
		}
		const toolWarnThreshold = maxToolCalls >= 4 ? 2 : 0;
		if (toolWarnThreshold > 0 && remTools > 0 && remTools <= toolWarnThreshold && !this.lowBudgetWarnedTools) {
			this.lowBudgetWarnedTools = true;
			this.progressInterventions++;
			const msg = `Low tool budget: ${remTools}/${maxToolCalls} tool call(s) remaining. Avoid exploratory calls; complete the essential action or report partial results.`;
			this.addFeedback(msg);
			emitted.push(msg);
		}
		return emitted;
	}

	/**
	 * Detect alternating A -> B -> A -> B tool-call cycles with identical non-mutating outcomes
	 * (adapted from MiniMax Code runaway-guard `observeAbab`). Warns once per episode without
	 * blocking tools, and resets whenever args, results, mutations, or user input change.
	 */
	observeCompletedTurnBatch(
		calls: readonly AgentToolCall[],
		toolResults: readonly ToolResultMessage[],
	): string | undefined {
		if (calls.length === 0 || toolResults.length === 0) {
			this.recentTurnBatchKeys = [];
			this.activeAbabEpisode = undefined;
			return undefined;
		}
		if (calls.some((c) => isMetaTool(c.name))) {
			return undefined;
		}
		const resultById = new Map(toolResults.map((r) => [r.toolCallId, r]));
		const parts = calls
			.map((tc) => {
				const tr = resultById.get(tc.id);
				if (!tr) return "";
				const code = extractResultCode(tr);
				if (code && DEFERRED_RESULT_CODES.has(code)) return "";
				const textHash = sha256Hex(extractResultText(tr));
				const argsHash = sha256Hex(canonicalJson(tc.arguments));
				return `${tc.name}:${argsHash}:${tr.isError ? "err" : "ok"}:${textHash}`;
			})
			.filter(Boolean)
			.sort();
		if (parts.length === 0) {
			this.recentTurnBatchKeys = [];
			this.activeAbabEpisode = undefined;
			return undefined;
		}
		const batchKey = parts.join("|");
		this.recentTurnBatchKeys.push(batchKey);
		if (this.recentTurnBatchKeys.length > 4) {
			this.recentTurnBatchKeys.shift();
		}
		if (this.recentTurnBatchKeys.length < 4) return undefined;
		const [a, b, c, d] = this.recentTurnBatchKeys;
		if (!a || !b || a === b || a !== c || b !== d) {
			this.activeAbabEpisode = undefined;
			return undefined;
		}
		const episode = `${a}\u0000${b}`;
		if (this.activeAbabEpisode === episode) return undefined;
		this.activeAbabEpisode = episode;
		this.progressInterventions++;
		const names = Array.from(new Set(calls.map((tc) => tc.name))).join(", ");
		const msg = `Detected alternating A→B→A→B cycle (${names}) returning identical outcomes without state changes. Do not alternate unchanged calls; use obtained facts, change approach, ask the user, or finish with verified partial results.`;
		this.addFeedback(msg);
		return msg;
	}

	/**
	 * Grant at most ONE bounded recovery turn when business tools completed and the model
	 * stopped with an empty reply (adapted from MiniMax Code `terminal-response-recovery`),
	 * strictly inside the remaining `maxTurns` budget.
	 */
	tryScheduleEmptyPostToolRetry(params: {
		inputKind: RunInputKind;
		stopReason: AssistantMessage["stopReason"];
		hasToolCalls: boolean;
		finalText: string;
		turnsUsed: number;
		maxTurns: number;
	}): boolean {
		if (this.emptyPostToolRetried) return false;
		if (params.inputKind !== "user") return false;
		if (params.stopReason !== "stop" || params.hasToolCalls) return false;
		if (params.finalText.trim().length > 0) return false;
		if (this.completedToolCount <= 0) return false;
		if (params.turnsUsed >= params.maxTurns) return false;
		this.emptyPostToolRetried = true;
		this.progressInterventions++;
		this.addFeedback(
			"Previous response was empty after tool execution completed. Provide a concise final summary grounded in the tool results, or state any remaining gaps.",
		);
		return true;
	}

	consumePendingFeedback(): string[] {
		if (this.pendingFeedback.length === 0) return [];
		const out = this.pendingFeedback.slice();
		this.pendingFeedback = [];
		return out;
	}

	formatFeedbackView(lines: readonly string[]): string {
		return [
			"[EXECUTION_FEEDBACK · 运行时可观察执行反馈 · 非用户输入]",
			...lines.map((line) => `- ${line}`),
			"Note: Temporary feedback for this run only; do not save into long-term memory or persistent files.",
		].join("\n");
	}

	shouldStopNoProgress(): boolean {
		return this.forceStopNoProgress;
	}

	shouldStopTruncated(): boolean {
		return this.forceStopTruncated;
	}

	markUnknownTool(toolCallId: string): void {
		this.unknownToolIds.add(toolCallId);
	}

	hasUnknownEffects(): boolean {
		return this.unknownToolIds.size > 0;
	}

	getUnresolvedTruncatedTools(): string[] {
		return Array.from(this.unresolvedTruncatedTargets.values());
	}

	buildFacts(params: {
		stopCause: RunStopCause;
		inputKind: RunInputKind;
		finalText: string;
		providerRequestsUsed: number;
		plan?: ExecutionPlan;
		overrideOutcome?: RunOutcome;
	}): RunExecutionFacts {
		const hasFinalText = params.finalText.trim().length > 0;
		const unresolvedTruncatedTools = Array.from(this.unresolvedTruncatedTargets.values());
		const unresolvedFailedTools = Array.from(this.activeErrorTargets.entries())
			.filter(([key]) => !this.unresolvedTruncatedTargets.has(key))
			.map(([, label]) => label);
		const unknownToolCount = this.unknownToolIds.size;
		const planSummary = summarizePlanStatus(params.plan);
		// Only actual completed non-meta tool executions prove observable work;
		// a plan claiming a step is "done" without tool evidence must not mask empty output.
		const hasCompletedWork = this.completedToolCount > 0;

		const openGaps: string[] = [...planSummary.openGaps];
		if (unresolvedTruncatedTools.length > 0) {
			openGaps.push(`Unresolved truncated tool call(s): ${unresolvedTruncatedTools.join(", ")}`);
		}
		if (unknownToolCount > 0) {
			openGaps.push(`${unknownToolCount} tool execution(s) have unknown effect and require verification.`);
		}
		if (unresolvedFailedTools.length > 0) {
			openGaps.push(`Unresolved tool error/block(s): ${unresolvedFailedTools.join(", ")}`);
		}
		if (params.stopCause === "no_progress" && openGaps.length === 0) {
			openGaps.push("Stopped early due to repeated identical calls without new information.");
		}
		const planIsStale = this.steerSinceLastPlanUpdate && Boolean(params.plan);
		if (planSummary.remainingTitles.length > 0) {
			openGaps.push(
				planIsStale
					? `Plan snapshot predates latest user steer; verify remaining step(s): ${planSummary.remainingTitles.join("; ")}`
					: `Remaining plan step(s): ${planSummary.remainingTitles.join("; ")}`,
			);
		}

		let outcome: RunOutcome;
		if (params.overrideOutcome) {
			outcome = params.overrideOutcome;
		} else {
			switch (params.stopCause) {
				case "waiting_input":
				case "waiting_approval":
					outcome = "waiting_user";
					break;
				case "cancelled":
					outcome = "cancelled";
					break;
				case "interrupted":
					outcome = "interrupted";
					break;
				case "unknown_effect":
					outcome = "blocked";
					break;
				case "no_progress":
					outcome = hasCompletedWork || hasFinalText ? "partial" : "blocked";
					break;
				case "max_turns":
				case "max_tool_calls":
				case "length":
				case "error":
				case "aborted":
					outcome = hasCompletedWork || hasFinalText ? "partial" : "failed";
					break;
				case "empty_response":
					outcome = hasCompletedWork ? "partial" : "failed";
					break;
				case "stop": {
					if (unknownToolCount > 0) {
						outcome = "blocked";
					} else if (unresolvedTruncatedTools.length > 0) {
						outcome = hasCompletedWork || hasFinalText ? "partial" : "failed";
					} else if (!hasFinalText) {
						outcome =
							params.inputKind === "notice" &&
							unresolvedFailedTools.length === 0 &&
							planSummary.remainingSteps === 0
								? "notice_completed"
								: hasCompletedWork
									? "partial"
									: "failed";
					} else if (!planIsStale && planSummary.blockedSteps > 0 && planSummary.doneSteps === 0) {
						outcome = "blocked";
					} else if (
						unresolvedFailedTools.length > 0 ||
						(!planIsStale && (planSummary.remainingSteps > 0 || planSummary.openGaps.length > 0))
					) {
						outcome = "partial";
					} else {
						outcome = "ready_for_review";
					}
					break;
				}
			}
		}

		// Separate "ready for review" from "whole-task deliverable":
		// a normal stop with a stale plan or openGaps stays ready_for_review so Secretary/user can judge
		// against the latest requirement, but MUST NOT claim deliverable=true with unresolved gaps.
		const deliverable = outcome === "notice_completed" || (outcome === "ready_for_review" && openGaps.length === 0);

		return {
			outcome,
			stopCause: params.stopCause,
			hasFinalText,
			completedToolCount: this.completedToolCount,
			failedToolCount: this.failedToolCount,
			blockedToolCount: this.blockedToolCount,
			unknownToolCount,
			truncatedTurnCount: this.truncatedTurnCount,
			unresolvedTruncatedTools,
			unresolvedFailedTools,
			progressInterventions: this.progressInterventions,
			planRemainingSteps: planSummary.remainingSteps,
			...(planIsStale ? { planStale: true } : {}),
			openGaps,
			deliverable,
			providerRequestsUsed: params.providerRequestsUsed,
			...(params.plan ? { planRevision: params.plan.revision } : {}),
		};
	}
}

/** Build an ephemeral `AgentMessage` carrying runtime view text (never persisted to SQLite). */
export function buildEphemeralViewMessage(text: string): AgentMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: 0,
	};
}

/**
 * Insert an ephemeral runtime view right after the leading `system` message (matching the repo's
 * MEMORY_VIEW / CURRENT_TIME_VIEW convention) so it never masquerades as the latest user turn
 * after `toolResult` messages.
 */
export function insertViewAfterSystem(messages: readonly AgentMessage[], view: AgentMessage): AgentMessage[] {
	const out = messages.slice();
	const idx = out[0]?.role === "system" ? 1 : 0;
	out.splice(idx, 0, view);
	return out;
}
