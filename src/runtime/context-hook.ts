import {
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
	isContextOverflow,
	type Model,
	normalizeContext,
} from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import {
	applySummaryToMessages,
	type ContextStrategy,
	computeContentHash,
	computeOverheadBudget,
	DEFAULT_KEEP_RECENT_MESSAGES,
	DEFAULT_MAX_CHUNK_INPUT_CHARS,
	DEFAULT_MAX_SUMMARY_CHARS,
	DEFAULT_MIN_COMPACTION_SLICE_CHARS,
	extractMessageText,
	type MessageSourceInfo,
	planIncrementalCompaction,
	type SessionSummaryState,
	type ToolResultRefInfo,
	type UsageAnchorInvalidationReason,
	validateCompactionResult,
} from "../context/index.ts";
import type { Agent, AgentMessage, StreamFn } from "../engine/index.ts";
import { SAFE_CONTEXT_OVERFLOW_ERRORS } from "../model/index.ts";
import {
	buildEventTimeLineText,
	buildTimePolicyNoteText,
	getHostTimeContext,
	TIME_CONTEXT_VIEW_PREFIX,
} from "../scheduler/scheduler.ts";
import type { Redactor } from "./redact.ts";
import type { RuntimeEventType } from "./types.ts";

export const DEFAULT_MAX_COMPACTION_CALLS_PER_RUN = 2;
export const DEFAULT_COMPACTION_MAX_OUTPUT_TOKENS = 1_024;
export const MIN_COMPACTION_OUTPUT_TOKENS = 256;

export interface ContextHookDeps {
	agent: Agent;
	sessionId: string;
	runId: string;
	role?: string;
	modelBudgetInfo: { contextWindow?: number; maxTokens?: number };
	contextStrategy: ContextStrategy;
	canRecall: boolean;
	resolveRef: (message: AgentMessage) => ToolResultRefInfo | undefined;
	/** Authoritative host-recorded source metadata (`user`, `steer`, `notice`, `scheduled`, etc.). */
	resolveMessageSource?: (message: AgentMessage) => MessageSourceInfo | undefined;
	/** Optional session-scoped monotonic set of already-folded refs/ids to prevent cross-run fold<->unfold churn. */
	priorFoldedIds?: Set<string>;
	getInjectedViewMessages?: () => readonly AgentMessage[];
	projectMessageForView?: (
		message: AgentMessage,
		purpose?: "view" | "compaction",
		sourceInfo?: MessageSourceInfo,
	) => AgentMessage;
	getSummary: () => SessionSummaryState | undefined;
	saveSummary: (summary: SessionSummaryState) => boolean;
	redactor: Redactor;
	now: () => number;
	isCancelled: () => boolean;
	isCurrentEpoch: () => boolean;
	canChargeBudgetTurn: () => boolean;
	chargeBudgetTurn: () => void;
	emit: (type: RuntimeEventType, payload: Record<string, unknown>) => void;
	maxCompactionCallsPerRun?: number;
	/** Optional lightweight model & streamFn used specifically for compaction summarization calls. */
	summarizerModel?: Model<any>;
	summarizerStreamFn?: StreamFn;
}

function serializedSize(msgs: readonly AgentMessage[]) {
	const raw = JSON.stringify(msgs);
	return { chars: raw.length, utf8Bytes: Buffer.byteLength(raw, "utf8") };
}

function extractStreamText(message: AssistantMessage): string {
	return message.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("");
}

function makeSafeOverflowAssistant(raw: AssistantMessage, text: string, ts: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: raw.api,
		provider: raw.provider,
		model: raw.model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: text,
		timestamp: ts,
	};
}

export function insertAfterSystem(
	messages: readonly AgentMessage[],
	viewMessages: readonly AgentMessage[],
): AgentMessage[] {
	if (viewMessages.length === 0) return messages.slice();
	const out = messages.slice();
	const idx = out[0]?.role === "system" ? 1 : 0;
	out.splice(idx, 0, ...viewMessages);
	return out;
}

const trailingTurnViews = new WeakSet<AgentMessage>();

/**
 * Mark an ephemeral view message (such as per-turn recalled memory pointers or live worker/schedule state)
 * so it is placed immediately before the latest trusted turn boundary instead of after the system prompt,
 * keeping the leading system + conversation history prefix stable for prompt caching.
 */
export function markTrailingTurnView<T extends AgentMessage>(msg: T): T {
	trailingTurnViews.add(msg);
	return msg;
}

export function isTrailingTurnView(msg: AgentMessage): boolean {
	return trailingTurnViews.has(msg);
}

function isTimeContextViewMessage(msg: AgentMessage): boolean {
	if (getHostTimeContext(msg)) return true;
	if (msg.role !== "user" && msg.role !== "system") return false;
	return extractMessageText(msg).startsWith(TIME_CONTEXT_VIEW_PREFIX);
}

/**
 * Partition trusted runtime-injected view messages (never raw user input or tool output)
 * into prefix views (`PERSONAL_MEMORY_VIEW`, `UPSTREAM_DELIVERABLES`, `EXECUTION_PLAN_VIEW`,
 * `EXECUTION_FEEDBACK`), clock views (`CURRENT_TIME_VIEW`), and trailing turn views
 * (per-turn recalled memory pointers, live worker/schedule state).
 * Keeps `CURRENT_TIME_VIEW` and trailing views as `role: "user"` (with explicit non-user header
 * and `sourceKind: "ephemeral_view"`) because `pi-ai` collapses non-leading `role: "system"`
 * messages into `messages[0]` / `instructions` when `supportsMidConvoSystemMessages` is unset.
 */
export function partitionEphemeralViews(prefixCandidates: readonly AgentMessage[]): {
	prefixViews: AgentMessage[];
	timeViews: AgentMessage[];
	trailingViews: AgentMessage[];
} {
	const prefixViews: AgentMessage[] = [];
	const timeViews: AgentMessage[] = [];
	const trailingViews: AgentMessage[] = [];
	for (const vm of prefixCandidates) {
		if (isTimeContextViewMessage(vm)) {
			timeViews.push(vm);
		} else if (isTrailingTurnView(vm)) {
			trailingViews.push(vm);
		} else {
			prefixViews.push(vm);
		}
	}
	return { prefixViews, timeViews, trailingViews };
}

function isTrustedBoundaryMessage(
	msg: AgentMessage,
	resolveMessageSource?: (message: AgentMessage) => MessageSourceInfo | undefined,
): boolean {
	const info = resolveMessageSource?.(msg);
	if (info) {
		return (
			info.sourceKind === "user" ||
			info.sourceKind === "steer" ||
			info.sourceKind === "notice" ||
			info.sourceKind === "scheduled" ||
			info.sourceKind === "unknown"
		);
	}
	return msg.role === "user";
}

/**
 * Find the index of the latest authoritative user/steer/notice/scheduled boundary message.
 * Never parses message body text: relies strictly on host-recorded `sourceKind` when present
 * (skipping `ephemeral_view` and `context_summary`), and treats an unlabelled `role === "user"`
 * (e.g. an in-flight steer not yet persisted) as a boundary. Returns `-1` when none exists.
 */
export function findLastTrustedBoundaryIndex(
	messages: readonly AgentMessage[],
	resolveMessageSource?: (message: AgentMessage) => MessageSourceInfo | undefined,
): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (isTrustedBoundaryMessage(messages[i]!, resolveMessageSource)) {
			return i;
		}
	}
	return -1;
}

/**
 * Stateless projection placing:
 * - `prefixViews` right after leading `system`
 * - ONE stable time-policy note right after `prefixViews` (emitted only when at least one
 *   `[EVENT_TIME]` line is emitted), stating that UTC instants are rendered in the current
 *   runtime default timezone (NOT the historical timezone at event time)
 * - minimal immutable `[EVENT_TIME]` lines immediately before each trusted boundary message,
 *   derived strictly from persisted `sourceInfo.createdAt` and structured host WeakMap metadata
 *   (`getHostTimeContext`, never parsed from message text).
 * Consecutive boundaries occurring in the same UTC second and timezone share one view.
 * Under tight overflow retry (`keepOnlyLatest`), emits only for the latest trusted boundary.
 * When no structured host metadata exists (display-only view from legacy tests/prompts),
 * passes the display view through untouched without parsing text or fabricating timestamps.
 */
export function insertEventTimeViews(
	messages: readonly AgentMessage[],
	prefixViews: readonly AgentMessage[],
	timeViews: readonly AgentMessage[],
	resolveMessageSource?: (message: AgentMessage) => MessageSourceInfo | undefined,
	options?: {
		keepOnlyLatest?: boolean;
		trailingViews?: readonly AgentMessage[];
		appendSingleBoundaryTrailingAtEnd?: boolean;
	},
): { messages: AgentMessage[]; injectedViews: AgentMessage[]; prefixInjectedViews: AgentMessage[] } {
	const trailingViews = options?.trailingViews ?? [];
	const firstNonSystemIdx = messages[0]?.role === "system" ? 1 : 0;
	const appendTrailingAtEnd =
		options?.appendSingleBoundaryTrailingAtEnd !== false &&
		trailingViews.length > 0 &&
		messages.length > firstNonSystemIdx;
	const applyTrailing = (baseMsgs: AgentMessage[]): AgentMessage[] => {
		if (trailingViews.length === 0) return baseMsgs;
		if (appendTrailingAtEnd) {
			return [...baseMsgs, ...trailingViews];
		}
		const boundaryIdx = findLastTrustedBoundaryIndex(baseMsgs, resolveMessageSource);
		if (boundaryIdx >= 0) {
			const next = baseMsgs.slice();
			next.splice(boundaryIdx, 0, ...trailingViews);
			return next;
		}
		return insertAfterSystem(baseMsgs, trailingViews);
	};

	if (timeViews.length === 0) {
		const withPrefix = prefixViews.length > 0 ? insertAfterSystem(messages, prefixViews) : messages.slice();
		return {
			messages: applyTrailing(withPrefix),
			injectedViews: [...prefixViews, ...trailingViews],
			prefixInjectedViews: [...prefixViews],
		};
	}

	const hostTime = timeViews.length === 1 ? getHostTimeContext(timeViews[0]!) : undefined;
	const lastBoundaryIdx = findLastTrustedBoundaryIndex(messages, resolveMessageSource);
	if (!hostTime || lastBoundaryIdx < 0) {
		const withTime = insertEphemeralViews(messages, [], [...timeViews, ...trailingViews], resolveMessageSource);
		return {
			messages: prefixViews.length > 0 ? insertAfterSystem(withTime, prefixViews) : withTime,
			injectedViews: [...prefixViews, ...timeViews, ...trailingViews],
			prefixInjectedViews: [...prefixViews],
		};
	}

	const keepOnlyLatest = options?.keepOnlyLatest === true;
	const out: AgentMessage[] = [];
	const eventViews: AgentMessage[] = [];
	let lastSecondKey: string | undefined;

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]!;
		if (isTrustedBoundaryMessage(msg, resolveMessageSource) && (!keepOnlyLatest || i === lastBoundaryIdx)) {
			if (i === lastBoundaryIdx && trailingViews.length > 0 && !appendTrailingAtEnd) {
				out.push(...trailingViews);
			}
			const info = resolveMessageSource?.(msg);
			const persistedMs =
				typeof info?.createdAt === "number" && Number.isFinite(info.createdAt) ? info.createdAt : undefined;
			// Only fall back to structured `hostTime.nowMs` for the latest unpersisted boundary; never stamp old history with "now".
			const eventMs = persistedMs ?? (i === lastBoundaryIdx ? hostTime.nowMs : undefined);
			if (eventMs !== undefined) {
				const secondKey = `${Math.floor(eventMs / 1000)}@${hostTime.timezone}`;
				if (secondKey !== lastSecondKey) {
					const eventMsg: AgentMessage = {
						role: "user",
						content: [{ type: "text", text: buildEventTimeLineText(eventMs, hostTime.timezone) }],
						timestamp: 0,
					};
					out.push(eventMsg);
					eventViews.push(eventMsg);
					lastSecondKey = secondKey;
				}
			}
		}
		out.push(msg);
	}
	if (appendTrailingAtEnd) {
		out.push(...trailingViews);
	}

	const policyNote: AgentMessage[] =
		eventViews.length > 0
			? [
					{
						role: "user",
						content: [{ type: "text", text: buildTimePolicyNoteText(hostTime.timezone) }],
						timestamp: 0,
					},
				]
			: [];
	const leadingViews = [...prefixViews, ...policyNote];

	return {
		messages: leadingViews.length > 0 ? insertAfterSystem(out, leadingViews) : out,
		injectedViews: [...leadingViews, ...eventViews, ...trailingViews],
		prefixInjectedViews: leadingViews,
	};
}

/**
 * Place prefix ephemeral views right after the leading `system` message, and place
 * `CURRENT_TIME_VIEW` immediately BEFORE the latest real user/steer/notice/scheduled
 * boundary so: (1) the last `role: "user"` message on the wire is always the genuine
 * latest input, (2) `assistant -> toolResult` pairs stay intact, and (3) prior runs'
 * prefixes stay untouched. Falls back to `insertAfterSystem` if no boundary exists.
 */
export function insertEphemeralViews(
	messages: readonly AgentMessage[],
	prefixViews: readonly AgentMessage[],
	timeViews: readonly AgentMessage[],
	resolveMessageSource?: (message: AgentMessage) => MessageSourceInfo | undefined,
): AgentMessage[] {
	const out = prefixViews.length > 0 ? insertAfterSystem(messages, prefixViews) : messages.slice();
	if (timeViews.length > 0) {
		const boundaryIdx = findLastTrustedBoundaryIndex(out, resolveMessageSource);
		if (boundaryIdx >= 0) {
			out.splice(boundaryIdx, 0, ...timeViews);
		} else {
			return insertAfterSystem(out, timeViews);
		}
	}
	return out;
}

/**
 * Strip image blocks from historical (prior-turn) `toolResult` messages when building
 * the outbound model view, preserving current-turn images intact and NEVER mutating SQLite.
 */
export function stripHistoricalToolImages(messages: readonly AgentMessage[]): {
	messages: AgentMessage[];
	replacedFrom: WeakMap<AgentMessage, AgentMessage>;
} {
	const replacedFrom = new WeakMap<AgentMessage, AgentMessage>();
	let lastUserIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") {
			lastUserIdx = i;
			break;
		}
	}
	if (lastUserIdx <= 0) return { messages: messages.slice(), replacedFrom };
	let changed = false;
	const out = messages.map((msg, i) => {
		if (i >= lastUserIdx || msg.role !== "toolResult" || !Array.isArray(msg.content)) return msg;
		if (!msg.content.some((b) => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "image")) {
			return msg;
		}
		changed = true;
		const det =
			typeof msg.details === "object" && msg.details !== null ? (msg.details as { path?: unknown }) : undefined;
		const srcPath = typeof det?.path === "string" && det.path ? `, ${det.path}` : "";
		const next: AgentMessage = {
			...msg,
			content: msg.content.map((b) => {
				if (typeof b === "object" && b !== null && (b as { type?: unknown }).type === "image") {
					const mime =
						typeof (b as { mimeType?: unknown }).mimeType === "string"
							? (b as { mimeType: string }).mimeType
							: "image";
					return {
						type: "text" as const,
						text: `[image omitted from prior turn: ${mime}${srcPath}; re-read with file_read if pixels are still needed]`,
					};
				}
				return b;
			}),
		};
		replacedFrom.set(next, msg);
		return next;
	});
	return { messages: changed ? out : messages.slice(), replacedFrom };
}

/**
 * Minimal hook used when folding/compaction is disabled (`contextStrategy: false`)
 * so ephemeral view providers (such as Memory) continue working independently.
 */
export function attachViewOnlyContextHook(
	agent: Agent,
	getInjectedViewMessages?: () => readonly AgentMessage[],
	projectMessageForView?: (
		message: AgentMessage,
		purpose?: "view" | "compaction",
		sourceInfo?: MessageSourceInfo,
	) => AgentMessage,
	resolveMessageSource?: (message: AgentMessage) => MessageSourceInfo | undefined,
	role?: string,
): void {
	const viewSourceMap = new WeakMap<AgentMessage, MessageSourceInfo>();
	agent.transformContext = async (messages, signal) => {
		if (signal?.aborted) return messages;
		const { messages: stripped, replacedFrom } = stripHistoricalToolImages(messages);
		const safeResolveSource = (m: AgentMessage) => resolveMessageSource?.(replacedFrom.get(m) ?? m);
		const base = projectMessageForView
			? stripped.map((m) => {
					const src = safeResolveSource(m);
					const next = projectMessageForView(m, "view", src);
					if (src && next !== m) viewSourceMap.set(next, src);
					return next;
				})
			: stripped;
		const { prefixViews, timeViews, trailingViews } = partitionEphemeralViews(getInjectedViewMessages?.() ?? []);
		if (prefixViews.length === 0 && timeViews.length === 0 && trailingViews.length === 0) return base;
		const sourceFn = (m: AgentMessage) => viewSourceMap.get(m) ?? safeResolveSource(m);
		const { messages: withViews, injectedViews } = insertEventTimeViews(base, prefixViews, timeViews, sourceFn, {
			trailingViews,
			appendSingleBoundaryTrailingAtEnd: role === "worker",
		});
		for (const vm of injectedViews) viewSourceMap.set(vm, { sourceKind: "ephemeral_view" });
		return withViews;
	};
}

interface AnchorFingerprint {
	summaryRev: number;
	summaryCoveredUpTo: number;
	viewHash: string;
	toolsHash: string;
	projectedChanged: boolean;
}

/**
 * Attach adaptive Context transforms:
 * - Structured summary view (tagged strictly via WeakMap as `context_summary`)
 * - Ephemeral view messages (tagged strictly via WeakMap as `ephemeral_view`)
 * - Monotonic per-Run `priorFoldedIds` (no fold <-> unfold prefix thrashing)
 * - Out-of-band overhead & stale-usage-anchor invalidation
 * - Meaningful-slice gated incremental compaction charged against unified `turns_used`
 * - Honest `context.recall_budget_pressure` event when tight windows force folding recent recalls
 * - Pre-redaction single controlled overflow retry
 */
export function attachContextHooks(deps: ContextHookDeps): void {
	const {
		agent,
		contextStrategy,
		modelBudgetInfo,
		canRecall,
		resolveRef,
		resolveMessageSource,
		getInjectedViewMessages,
		projectMessageForView,
		getSummary,
		saveSummary,
		redactor,
		now,
		isCancelled,
		isCurrentEpoch,
		canChargeBudgetTurn,
		chargeBudgetTurn,
		emit,
	} = deps;
	const maxCompactions = deps.maxCompactionCallsPerRun ?? DEFAULT_MAX_COMPACTION_CALLS_PER_RUN;
	const baseStreamFn = agent.streamFunction;
	let compactionCallsUsed = 0;
	let compactionHaltedForRun = false;
	let lastRawMessages: AgentMessage[] = [];
	let lastSentMessages: AgentMessage[] = [];
	let lastAnchorFp: AnchorFingerprint | undefined;
	let lastTrailingViewsChars = 0;
	const priorFoldedIds = deps.priorFoldedIds ?? new Set<string>();
	const ephemeralSourceMap = new WeakMap<AgentMessage, MessageSourceInfo>();

	const projectSlice = (
		msgs: readonly AgentMessage[],
		purpose: "view" | "compaction",
		srcResolver?: (message: AgentMessage) => MessageSourceInfo | undefined,
	) => {
		const effectiveResolveSource = srcResolver ?? resolveMessageSource;
		if (!projectMessageForView) {
			return {
				messages: msgs,
				refFn: resolveRef,
				sourceFn: (m: AgentMessage) => ephemeralSourceMap.get(m) ?? effectiveResolveSource?.(m),
				projectedChanged: false,
			};
		}
		const projectedRefMap = new WeakMap<AgentMessage, ToolResultRefInfo>();
		const projectedSourceMap = new WeakMap<AgentMessage, MessageSourceInfo>();
		let projectedChanged = false;
		const projected = msgs.map((m) => {
			const src = ephemeralSourceMap.get(m) ?? effectiveResolveSource?.(m);
			const next = projectMessageForView(m, purpose, src);
			if (next !== m) projectedChanged = true;
			const ref = resolveRef(m);
			if (ref) projectedRefMap.set(next, ref);
			if (src) projectedSourceMap.set(next, src);
			return next;
		});
		return {
			messages: projected,
			refFn: (m: AgentMessage) => projectedRefMap.get(m) ?? resolveRef(m),
			sourceFn: (m: AgentMessage) =>
				projectedSourceMap.get(m) ?? ephemeralSourceMap.get(m) ?? effectiveResolveSource?.(m),
			projectedChanged,
		};
	};

	const computeInvalidationReason = (fp: AnchorFingerprint): UsageAnchorInvalidationReason => {
		if (fp.projectedChanged) return "projected";
		if (!lastAnchorFp) {
			return fp.summaryRev > 0 ? "summary_applied" : "none";
		}
		if (fp.summaryRev !== lastAnchorFp.summaryRev || fp.summaryCoveredUpTo !== lastAnchorFp.summaryCoveredUpTo) {
			return "summary_changed";
		}
		if (fp.viewHash !== lastAnchorFp.viewHash) return "view_changed";
		if (fp.toolsHash !== lastAnchorFp.toolsHash) return "tools_changed";
		return "none";
	};

	const renderView = (
		rawMessages: readonly AgentMessage[],
		pressureOverride?: "pressure" | "tight",
		options?: { silent?: boolean },
	) => {
		const stripped = stripHistoricalToolImages(rawMessages);
		const safeResolveRef = (m: AgentMessage) => resolveRef(stripped.replacedFrom.get(m) ?? m);
		const safeResolveSource = resolveMessageSource
			? (m: AgentMessage) => resolveMessageSource(stripped.replacedFrom.get(m) ?? m)
			: undefined;
		const summary = getSummary();
		const withSummary = applySummaryToMessages(stripped.messages, safeResolveRef, summary, (sm) => {
			ephemeralSourceMap.set(sm, { sourceKind: "context_summary" });
		});
		const {
			messages: projected,
			refFn,
			sourceFn,
			projectedChanged,
		} = projectSlice(withSummary, "view", safeResolveSource);
		const finalRefFn = (m: AgentMessage) => refFn(m) ?? safeResolveRef(m);
		const finalSourceFn = (m: AgentMessage) => sourceFn(m) ?? safeResolveSource?.(m);
		const { prefixViews, timeViews, trailingViews } = partitionEphemeralViews(getInjectedViewMessages?.() ?? []);
		const {
			messages: withView,
			injectedViews,
			prefixInjectedViews,
		} = prefixViews.length > 0 || timeViews.length > 0 || trailingViews.length > 0
			? insertEventTimeViews(projected, prefixViews, timeViews, finalSourceFn, {
					keepOnlyLatest: pressureOverride === "tight",
					trailingViews,
					appendSingleBoundaryTrailingAtEnd: deps.role === "worker",
				})
			: {
					messages: projected,
					injectedViews: [] as AgentMessage[],
					prefixInjectedViews: [] as AgentMessage[],
				};
		for (const vm of injectedViews) {
			ephemeralSourceMap.set(vm, { sourceKind: "ephemeral_view" });
		}
		const messagesHaveSystemLead = withView[0]?.role === "system";
		const messagesHaveToolsInSystem = withView.some(
			(m) => m.role === "system" && Array.isArray(m.toolsAdded) && m.toolsAdded.length > 0,
		);
		const overhead = computeOverheadBudget({
			systemPrompt: agent.state.systemPrompt,
			tools: agent.state.tools,
			messagesHaveSystemLead,
			messagesHaveToolsInSystem,
		});
		const viewHash =
			prefixInjectedViews.length > 0 ? computeContentHash(JSON.stringify(prefixInjectedViews)) : "empty";
		const toolsHash =
			agent.state.tools && agent.state.tools.length > 0
				? computeContentHash(
						JSON.stringify(agent.state.tools.map((t) => ({ name: t.name, parameters: t.parameters ?? {} }))),
					)
				: "empty";
		const currentFp: AnchorFingerprint = {
			summaryRev: summary?.revision ?? 0,
			summaryCoveredUpTo: summary?.coveredUpToMessageId ?? 0,
			viewHash,
			toolsHash,
			projectedChanged,
		};
		const prefixInvalidationReason = computeInvalidationReason(currentFp);
		const trailingViewsChars = trailingViews.reduce((sum, m) => sum + JSON.stringify(m).length, 0);
		const trailingViewsCharDelta = lastAnchorFp ? Math.max(0, trailingViewsChars - lastTrailingViewsChars) : 0;
		const result = contextStrategy.transform({
			sessionId: deps.sessionId,
			role: deps.role,
			messages: withView,
			model: modelBudgetInfo,
			pressureOverride,
			priorFoldedIds,
			canRecall,
			overhead,
			trailingViewsCharDelta,
			prefixInvalidationReason,
			resolveMessageSource: finalSourceFn,
			resolveToolResultRef: finalRefFn,
		});
		for (const id of result.newlyFoldedIds ?? []) {
			priorFoldedIds.add(id);
		}
		if (
			!options?.silent &&
			((result.stats.recallFoldedUnderPressureCount ?? 0) > 0 || (result.stats.recallBudgetFittedCount ?? 0) > 0)
		) {
			emit("context.recall_budget_pressure", {
				count: result.stats.recallFoldedUnderPressureCount ?? 0,
				fittedCount: result.stats.recallBudgetFittedCount ?? 0,
				deferredCount: result.stats.recallFoldedUnderPressureCount ?? 0,
				...(result.deferredRecallRefs && result.deferredRecallRefs.length > 0
					? { deferredRefs: result.deferredRecallRefs }
					: {}),
				level: result.budget?.level ?? "tight",
				maxInputTokens: result.budget?.maxInputTokens,
				estimatedInputTokens: result.budget?.estimatedInputTokens,
			});
		}
		return { result, currentFp, trailingViewsChars };
	};

	const tryCompact = async (
		rawMessages: readonly AgentMessage[],
		model: Model<any>,
		signal: AbortSignal | undefined,
		trigger: "budget" | "overflow",
		prevRenderedSize?: { chars: number; utf8Bytes: number },
	): Promise<{ compacted: boolean; reason: string; summary?: SessionSummaryState }> => {
		if (signal?.aborted || isCancelled() || !isCurrentEpoch()) {
			return { compacted: false, reason: "cancelled_or_stale" };
		}
		if (compactionCallsUsed >= maxCompactions) {
			return { compacted: false, reason: "compaction_limit_reached" };
		}
		if (!canChargeBudgetTurn()) {
			return { compacted: false, reason: "turn_budget_exhausted" };
		}
		const sumModel = deps.summarizerModel ?? model;
		const sumStreamFn = deps.summarizerStreamFn ?? baseStreamFn;
		const prev = getSummary();
		const sumMaxTokens =
			typeof sumModel.maxTokens === "number" && sumModel.maxTokens > 0
				? sumModel.maxTokens
				: modelBudgetInfo.maxTokens;
		const sumContextWindow =
			typeof sumModel.contextWindow === "number" && sumModel.contextWindow > 0
				? sumModel.contextWindow
				: modelBudgetInfo.contextWindow;
		const outputReserve =
			typeof sumMaxTokens === "number" && sumMaxTokens > 0
				? Math.min(DEFAULT_COMPACTION_MAX_OUTPUT_TOKENS, sumMaxTokens)
				: DEFAULT_COMPACTION_MAX_OUTPUT_TOKENS;
		const maxChunkInputChars =
			typeof sumContextWindow === "number" && sumContextWindow > 0
				? Math.max(1_000, Math.min(DEFAULT_MAX_CHUNK_INPUT_CHARS, Math.floor(sumContextWindow * 1.5)))
				: DEFAULT_MAX_CHUNK_INPUT_CHARS;

		const {
			messages: compactMsgs,
			refFn: compactRefFn,
			sourceFn: compactSourceFn,
		} = projectSlice(rawMessages, "compaction");
		const keepRecentMessages = trigger === "overflow" ? 1 : DEFAULT_KEEP_RECENT_MESSAGES;
		// Proactive budget compaction requires a meaningfully large new slice to prevent
		// re-compacting tiny 300-char deltas on every single turn across tight windows.
		const minSliceChars =
			trigger === "overflow"
				? DEFAULT_MIN_COMPACTION_SLICE_CHARS
				: Math.max(
						600,
						typeof modelBudgetInfo.contextWindow === "number" && modelBudgetInfo.contextWindow > 0
							? Math.min(2_400, Math.floor(modelBudgetInfo.contextWindow * 0.2))
							: 800,
					);

		let plan = planIncrementalCompaction({
			messages: compactMsgs,
			resolveRef: compactRefFn,
			resolveMessageSource: compactSourceFn,
			previousSummary: prev,
			keepRecentMessages,
			maxChunkInputChars,
			minSliceChars,
		});
		if (!plan) {
			if (trigger === "budget") compactionHaltedForRun = true;
			return { compacted: false, reason: "no_compressible_slice" };
		}

		let summaryContext = normalizeContext({
			messages: [{ role: "user", content: [{ type: "text", text: plan.summaryPrompt }], timestamp: now() }],
		});
		let effectiveOutputTokens = clampMaxTokensToContext(sumModel, summaryContext, outputReserve);
		if (effectiveOutputTokens < MIN_COMPACTION_OUTPUT_TOKENS && maxChunkInputChars > 1_000) {
			const shrunkChunkChars = Math.max(1_000, Math.floor(maxChunkInputChars * 0.5));
			const shrunkPlan = planIncrementalCompaction({
				messages: compactMsgs,
				resolveRef: compactRefFn,
				resolveMessageSource: compactSourceFn,
				previousSummary: prev,
				keepRecentMessages,
				maxChunkInputChars: shrunkChunkChars,
				minSliceChars,
			});
			if (shrunkPlan) {
				const shrunkContext = normalizeContext({
					messages: [
						{ role: "user", content: [{ type: "text", text: shrunkPlan.summaryPrompt }], timestamp: now() },
					],
				});
				const shrunkOutputTokens = clampMaxTokensToContext(sumModel, shrunkContext, outputReserve);
				if (shrunkOutputTokens >= MIN_COMPACTION_OUTPUT_TOKENS) {
					plan = shrunkPlan;
					summaryContext = shrunkContext;
					effectiveOutputTokens = shrunkOutputTokens;
				}
			}
		}
		if (effectiveOutputTokens < MIN_COMPACTION_OUTPUT_TOKENS) {
			if (trigger === "budget") compactionHaltedForRun = true;
			emit("context.compaction_skipped", {
				trigger,
				reason: "summary_budget_insufficient",
				effectiveOutputTokens,
				minOutputTokens: MIN_COMPACTION_OUTPUT_TOKENS,
			});
			return { compacted: false, reason: "summary_budget_insufficient" };
		}

		chargeBudgetTurn();
		compactionCallsUsed++;
		let resultMsg: AssistantMessage;
		try {
			const stream = await sumStreamFn(sumModel, summaryContext, {
				maxTokens: outputReserve,
				signal,
			});
			resultMsg = await stream.result();
		} catch {
			emit("context.compaction_skipped", { trigger, reason: "summary_request_failed" });
			return { compacted: false, reason: "summary_request_failed" };
		}

		if (signal?.aborted || isCancelled() || !isCurrentEpoch()) {
			emit("context.compaction_skipped", { trigger, reason: "cancelled_or_stale" });
			return { compacted: false, reason: "cancelled_or_stale" };
		}
		if (resultMsg.stopReason === "error" || resultMsg.stopReason === "aborted") {
			emit("context.compaction_skipped", { trigger, reason: "summary_response_error" });
			return { compacted: false, reason: "summary_response_error" };
		}
		if (resultMsg.stopReason === "length") {
			emit("context.compaction_skipped", { trigger, reason: "summary_truncated" });
			return { compacted: false, reason: "summary_truncated" };
		}
		if (resultMsg.stopReason !== "stop") {
			emit("context.compaction_skipped", { trigger, reason: "summary_incomplete_stop" });
			return { compacted: false, reason: "summary_incomplete_stop" };
		}

		const rawText = redactor.text(extractStreamText(resultMsg));
		const validated = validateCompactionResult({
			rawSummaryText: rawText,
			coveredSliceChars: plan.coveredSliceChars,
			maxSummaryChars: DEFAULT_MAX_SUMMARY_CHARS,
		});
		if (!validated.ok) {
			if (trigger === "budget") compactionHaltedForRun = true;
			emit("context.compaction_skipped", { trigger, reason: validated.reason });
			return { compacted: false, reason: validated.reason };
		}

		const nextState: SessionSummaryState = {
			summaryText: validated.summaryText,
			coveredUpToMessageId: plan.coveredUpToMessageId,
			sourceModel: `${model.provider}/${model.id}`,
			inputAnchors: plan.inputAnchors,
			evidenceRefs: plan.evidenceRefs,
			meta: plan.meta,
			revision: plan.previousRevision + 1,
			updatedAt: now(),
		};
		const saved = saveSummary(nextState);
		if (!saved) {
			emit("context.compaction_skipped", { trigger, reason: "persist_rejected" });
			return { compacted: false, reason: "persist_rejected" };
		}
		const afterRendered = prevRenderedSize ? renderView(rawMessages, undefined, { silent: true }).result : undefined;
		const afterSize = afterRendered ? serializedSize(afterRendered.messages) : undefined;
		emit("context.compacted", {
			trigger,
			revision: nextState.revision,
			coveredUpToMessageId: nextState.coveredUpToMessageId,
			coveredMessageCount: plan.coveredMessageCount,
			coveredSliceChars: plan.coveredSliceChars,
			summaryChars: nextState.summaryText.length,
			summaryInputChars: plan.summaryPrompt.length,
			excerptedMessageCount: plan.excerptedMessageCount,
			userAnchorCount: nextState.inputAnchors.length,
			evidenceRefCount: nextState.evidenceRefs.length,
			noticeCount: nextState.meta.noticeCount ?? 0,
			scheduledCount: nextState.meta.scheduledCount ?? 0,
			...(prevRenderedSize && afterSize
				? {
						netSavedChars: prevRenderedSize.chars - afterSize.chars,
						netSavedBytes: prevRenderedSize.utf8Bytes - afterSize.utf8Bytes,
					}
				: {}),
			compactionCallsUsed,
		});
		return { compacted: true, reason: "ok", summary: nextState };
	};

	agent.transformContext = async (messages, signal) => {
		if (signal?.aborted) return messages;
		lastRawMessages = messages;
		let rendered = renderView(messages);
		while (
			!compactionHaltedForRun &&
			rendered.result.budget?.level === "over_budget_irreducible" &&
			rendered.result.budget.overBudget &&
			compactionCallsUsed < maxCompactions &&
			canChargeBudgetTurn() &&
			!isCancelled() &&
			isCurrentEpoch()
		) {
			const beforeSize = serializedSize(rendered.result.messages);
			const beforeCovered = getSummary()?.coveredUpToMessageId ?? 0;
			const compacted = await tryCompact(messages, agent.state.model, signal, "budget", beforeSize);
			if (!compacted.compacted) break;
			const afterCovered = compacted.summary?.coveredUpToMessageId ?? beforeCovered;
			if (afterCovered <= beforeCovered) break;
			const nextRendered = renderView(messages);
			const afterSize = serializedSize(nextRendered.result.messages);
			rendered = nextRendered;
			// Stop looping if compaction didn't materially shrink the outbound request.
			if (beforeSize.chars - afterSize.chars < 150) {
				compactionHaltedForRun = true;
				break;
			}
		}
		lastSentMessages = rendered.result.messages;
		lastAnchorFp = rendered.result.stats.foldedCount === 0 ? rendered.currentFp : undefined;
		lastTrailingViewsChars = rendered.trailingViewsChars;
		return rendered.result.messages;
	};

	agent.streamFunction = (model, llmContext, options) => {
		const out = createAssistantMessageEventStream();
		void (async () => {
			const emitPump = async (src: ReturnType<StreamFn>, isRetryAttempt: boolean): Promise<void> => {
				let bufferedStart: AssistantMessageEvent | undefined;
				let hasEmittedContent = false;
				const resolved = await src;
				for await (const ev of resolved) {
					if (ev.type === "start") {
						if (!hasEmittedContent) {
							bufferedStart = ev;
							continue;
						}
						out.push(ev);
						continue;
					}
					if (ev.type === "error") {
						const rawErr = ev.error;
						const aborted = options?.signal?.aborted || isCancelled() || rawErr.stopReason === "aborted";
						const overflow = !hasEmittedContent && !aborted && isContextOverflow(rawErr, model.contextWindow);
						if (!overflow) {
							if (bufferedStart) out.push(bufferedStart);
							out.push(ev);
							out.end(rawErr);
							return;
						}
						if (isRetryAttempt) {
							emit("context.overflow_unrecoverable", { reason: "retry_overflowed" });
							const safe = makeSafeOverflowAssistant(
								rawErr,
								SAFE_CONTEXT_OVERFLOW_ERRORS.RETRY_EXHAUSTED,
								now(),
							);
							out.push({ type: "error", reason: "error", error: safe });
							out.end(safe);
							return;
						}

						const prevSize = serializedSize(lastSentMessages);
						let rendered = renderView(lastRawMessages, "tight");
						let candidate = rendered.result;
						let nextSize = serializedSize(candidate.messages);
						let savedChars = prevSize.chars - nextSize.chars;
						let minSaving = Math.max(400, Math.ceil(prevSize.chars * 0.05));
						let strategyUsed: "fold" | "compaction" = "fold";

						if (savedChars < minSaving || savedChars <= 0) {
							const comp = await tryCompact(lastRawMessages, model, options?.signal, "overflow", prevSize);
							if (options?.signal?.aborted || isCancelled()) {
								const abortedMsg: AssistantMessage = {
									...makeSafeOverflowAssistant(rawErr, "Aborted", now()),
									stopReason: "aborted",
								};
								out.push({ type: "error", reason: "aborted", error: abortedMsg });
								out.end(abortedMsg);
								return;
							}
							if (comp.compacted) {
								rendered = renderView(lastRawMessages, "tight");
								candidate = rendered.result;
								nextSize = serializedSize(candidate.messages);
								savedChars = prevSize.chars - nextSize.chars;
								minSaving = Math.max(150, Math.ceil(prevSize.chars * 0.05));
								strategyUsed = "compaction";
							}
						}

						if (savedChars < minSaving || savedChars <= 0) {
							emit("context.overflow_unrecoverable", {
								reason: "no_material_reduction",
								savedChars,
								savedUtf8Bytes: prevSize.utf8Bytes - nextSize.utf8Bytes,
							});
							const safe = makeSafeOverflowAssistant(rawErr, SAFE_CONTEXT_OVERFLOW_ERRORS.NO_REDUCTION, now());
							out.push({ type: "error", reason: "error", error: safe });
							out.end(safe);
							return;
						}

						lastSentMessages = candidate.messages;
						lastAnchorFp = undefined;
						emit("context.overflow_retry", {
							attempt: 1,
							strategy: strategyUsed,
							level: candidate.budget?.level ?? "tight",
							savedChars,
							savedUtf8Bytes: prevSize.utf8Bytes - nextSize.utf8Bytes,
						});
						const retryLlmMessages = await agent.convertToLlm(candidate.messages);
						const retryContext = normalizeContext({ messages: retryLlmMessages });
						await emitPump(baseStreamFn(model, retryContext, options), true);
						return;
					}
					if (bufferedStart) {
						out.push(bufferedStart);
						bufferedStart = undefined;
					}
					if (ev.type !== "done") {
						hasEmittedContent = true;
						out.push(ev);
					} else {
						out.push(ev);
						out.end(ev.message);
						return;
					}
				}
				const finalMsg = await resolved.result();
				out.end(finalMsg);
			};

			try {
				await emitPump(baseStreamFn(model, llmContext, options), false);
			} catch (error) {
				const safe: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: "" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: options?.signal?.aborted ? "aborted" : "error",
					errorMessage: error instanceof Error ? error.message : String(error),
					timestamp: now(),
				};
				out.push({ type: "error", reason: safe.stopReason === "aborted" ? "aborted" : "error", error: safe });
				out.end(safe);
			}
		})();
		return out;
	};
}
