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
	attachAnchorLedgerToSummary,
	type ContextStrategy,
	computeContentHash,
	computeOverheadBudget,
	DEFAULT_KEEP_RECENT_MESSAGES,
	DEFAULT_MAX_CHUNK_INPUT_CHARS,
	DEFAULT_MAX_SUMMARY_CHARS,
	parseSummaryStateText,
	planIncrementalCompaction,
	type SessionSummaryState,
	type ToolResultRefInfo,
	type UsageAnchorInvalidationReason,
	validateCompactionResult,
} from "../context/index.ts";
import type { Agent, AgentMessage, StreamFn } from "../engine/index.ts";
import { SAFE_CONTEXT_OVERFLOW_ERRORS } from "../model/index.ts";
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
	/**
	 * Optional explicit message source lookup (`user` vs `notice`) for integration callers.
	 * When omitted, structural envelope detection is used as fallback.
	 */
	resolveMessageSource?: (message: AgentMessage) => import("../context/index.ts").MessageSourceInfo | undefined;
	getInjectedViewMessages?: () => readonly AgentMessage[];
	projectMessageForView?: (message: AgentMessage, purpose?: "view" | "compaction") => AgentMessage;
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

/**
 * Minimal hook used when M4 folding/compaction is disabled (`contextStrategy: false`)
 * so ephemeral view providers (such as Memory) continue working independently.
 */
export function attachViewOnlyContextHook(
	agent: Agent,
	getInjectedViewMessages?: () => readonly AgentMessage[],
	projectMessageForView?: (message: AgentMessage, purpose?: "view" | "compaction") => AgentMessage,
): void {
	agent.transformContext = async (messages, signal) => {
		if (signal?.aborted) return messages;
		const base = projectMessageForView ? messages.map((m) => projectMessageForView(m, "view")) : messages;
		const viewMsgs = getInjectedViewMessages?.() ?? [];
		return viewMsgs.length > 0 ? insertAfterSystem(base, viewMsgs) : base;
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
 * Attach adaptive Context transforms (summary view + provenance ledger + progressive read-only folding),
 * request overhead & stale-usage-anchor tracking, bounded multi-chunk incremental compaction
 * (no tools, charged against unified `turns_used` via `chargeBudgetTurn`), and single controlled overflow retry.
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
	let lastRawMessages: AgentMessage[] = [];
	let lastSentMessages: AgentMessage[] = [];
	// Track exact view fingerprint observed on the last successful assistant turn so any change
	// to summary, ephemeral view messages, tool schemas, or message projections invalidates stale usage!
	let lastAnchorFp: AnchorFingerprint | undefined;

	const projectSlice = (msgs: readonly AgentMessage[], purpose: "view" | "compaction") => {
		if (!projectMessageForView) {
			return { messages: msgs, refFn: resolveRef, projectedChanged: false };
		}
		const projectedRefMap = new WeakMap<AgentMessage, ToolResultRefInfo>();
		let projectedChanged = false;
		const projected = msgs.map((m) => {
			const next = projectMessageForView(m, purpose);
			if (next !== m) projectedChanged = true;
			const ref = resolveRef(m);
			if (ref) projectedRefMap.set(next, ref);
			return next;
		});
		return {
			messages: projected,
			refFn: (m: AgentMessage) => projectedRefMap.get(m) ?? resolveRef(m),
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

	const renderView = (rawMessages: readonly AgentMessage[], pressureOverride?: "pressure" | "tight") => {
		const summary = getSummary();
		const withSummary = applySummaryToMessages(rawMessages, resolveRef, summary);
		const { messages: projected, refFn, projectedChanged } = projectSlice(withSummary, "view");
		const viewMsgs = getInjectedViewMessages?.() ?? [];
		const withView = viewMsgs.length > 0 ? insertAfterSystem(projected, viewMsgs) : projected;
		const messagesHaveSystemLead = withView[0]?.role === "system";
		const overhead = computeOverheadBudget({
			systemPrompt: agent.state.systemPrompt,
			tools: agent.state.tools,
			messagesHaveSystemLead,
		});
		const viewHash = viewMsgs.length > 0 ? computeContentHash(JSON.stringify(viewMsgs)) : "empty";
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

		const result = contextStrategy.transform({
			sessionId: deps.sessionId,
			role: deps.role,
			messages: withView,
			model: modelBudgetInfo,
			pressureOverride,
			canRecall,
			overhead,
			prefixInvalidationReason,
			resolveMessageSource,
			resolveToolResultRef: refFn,
		});
		return { result, currentFp };
	};

	const tryCompact = async (
		rawMessages: readonly AgentMessage[],
		model: Model<any>,
		signal: AbortSignal | undefined,
		trigger: "budget" | "overflow",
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
		const prev = getSummary();
		const outputReserve =
			typeof modelBudgetInfo.maxTokens === "number" && modelBudgetInfo.maxTokens > 0
				? Math.min(DEFAULT_COMPACTION_MAX_OUTPUT_TOKENS, modelBudgetInfo.maxTokens)
				: DEFAULT_COMPACTION_MAX_OUTPUT_TOKENS;
		// Keep summary input bounded well under the model window (never send overflowing full history!).
		const maxChunkInputChars =
			typeof modelBudgetInfo.contextWindow === "number" && modelBudgetInfo.contextWindow > 0
				? Math.max(1_000, Math.min(DEFAULT_MAX_CHUNK_INPUT_CHARS, Math.floor(modelBudgetInfo.contextWindow * 1.5)))
				: DEFAULT_MAX_CHUNK_INPUT_CHARS;

		const { messages: compactMsgs, refFn: compactRefFn } = projectSlice(rawMessages, "compaction");
		// On actual overflow, relax keepRecentMessages down to 1 (still strictly protecting
		// the latest genuine user turn) so even a 2-turn conversation with a giant earlier
		// message can recover via compaction.
		const keepRecentMessages = trigger === "overflow" ? 1 : DEFAULT_KEEP_RECENT_MESSAGES;
		let plan = planIncrementalCompaction({
			messages: compactMsgs,
			resolveRef: compactRefFn,
			resolveMessageSource,
			previousSummary: prev,
			keepRecentMessages,
			maxChunkInputChars,
		});
		if (!plan) {
			return { compacted: false, reason: "no_compressible_slice" };
		}

		let summaryContext = normalizeContext({
			messages: [{ role: "user", content: [{ type: "text", text: plan.summaryPrompt }], timestamp: now() }],
		});
		// Reuse pi-ai's own output-budget clamp so we never burn a turn/request on a summary call
		// whose effective max_output_tokens is too small to produce a usable summary.
		let effectiveOutputTokens = clampMaxTokensToContext(model, summaryContext, outputReserve);
		if (effectiveOutputTokens < MIN_COMPACTION_OUTPUT_TOKENS && maxChunkInputChars > 1_000) {
			const shrunkChunkChars = Math.max(1_000, Math.floor(maxChunkInputChars * 0.5));
			const shrunkPlan = planIncrementalCompaction({
				messages: compactMsgs,
				resolveRef: compactRefFn,
				resolveMessageSource,
				previousSummary: prev,
				keepRecentMessages,
				maxChunkInputChars: shrunkChunkChars,
			});
			if (shrunkPlan) {
				const shrunkContext = normalizeContext({
					messages: [
						{ role: "user", content: [{ type: "text", text: shrunkPlan.summaryPrompt }], timestamp: now() },
					],
				});
				const shrunkOutputTokens = clampMaxTokensToContext(model, shrunkContext, outputReserve);
				if (shrunkOutputTokens >= MIN_COMPACTION_OUTPUT_TOKENS) {
					plan = shrunkPlan;
					summaryContext = shrunkContext;
					effectiveOutputTokens = shrunkOutputTokens;
				}
			}
		}
		if (effectiveOutputTokens < MIN_COMPACTION_OUTPUT_TOKENS) {
			emit("context.compaction_skipped", {
				trigger,
				reason: "summary_budget_insufficient",
				effectiveOutputTokens,
				minOutputTokens: MIN_COMPACTION_OUTPUT_TOKENS,
			});
			return { compacted: false, reason: "summary_budget_insufficient" };
		}

		// Charge against Run's existing maxTurns budget before dispatching the auxiliary summary request.
		chargeBudgetTurn();
		compactionCallsUsed++;
		let resultMsg: AssistantMessage;
		try {
			const stream = await baseStreamFn(model, summaryContext, {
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
			emit("context.compaction_skipped", { trigger, reason: validated.reason });
			return { compacted: false, reason: validated.reason };
		}

		// Append program-maintained provenance ledger when anchors exceed coveredRefs capacity
		// or notices/omissions need tracking, staying inside SQLite column cap & saving budget.
		const hasPreviousLedger = prev ? parseSummaryStateText(prev.summaryText).userAnchors.length > 0 : false;
		const combinedSummaryText = attachAnchorLedgerToSummary({
			summaryBody: validated.summaryText,
			userAnchors: plan.userAnchors,
			omittedUserCount: plan.omittedUserCount,
			noticeCount: plan.noticeCount,
			coveredSliceChars: plan.coveredSliceChars,
			hasPreviousLedger,
		});

		const nextState: SessionSummaryState = {
			summaryText: combinedSummaryText,
			coveredUpToMessageId: plan.coveredUpToMessageId,
			sourceModel: `${model.provider}/${model.id}`,
			coveredRefs: plan.coveredRefs,
			revision: plan.previousRevision + 1,
			updatedAt: now(),
		};
		const saved = saveSummary(nextState);
		if (!saved) {
			emit("context.compaction_skipped", { trigger, reason: "persist_rejected" });
			return { compacted: false, reason: "persist_rejected" };
		}
		emit("context.compacted", {
			trigger,
			revision: nextState.revision,
			coveredUpToMessageId: nextState.coveredUpToMessageId,
			coveredMessageCount: plan.coveredMessageCount,
			coveredSliceChars: plan.coveredSliceChars,
			summaryChars: nextState.summaryText.length,
			summaryInputChars: plan.summaryPrompt.length,
			excerptedMessageCount: plan.excerptedMessageCount,
			userAnchorCount: plan.userAnchors.length,
			noticeCount: plan.noticeCount,
			compactionCallsUsed,
		});
		return { compacted: true, reason: "ok", summary: nextState };
	};

	agent.transformContext = async (messages, signal) => {
		if (signal?.aborted) return messages;
		lastRawMessages = messages;
		let rendered = renderView(messages);
		// Bounded multi-chunk pre-flight compaction loop (capped strictly by maxCompactions,
		// unified turnsUsed budget, and monotonic boundary progress).
		while (
			rendered.result.budget?.level === "over_budget_irreducible" &&
			rendered.result.budget.overBudget &&
			compactionCallsUsed < maxCompactions &&
			canChargeBudgetTurn() &&
			!isCancelled() &&
			isCurrentEpoch()
		) {
			const beforeCovered = getSummary()?.coveredUpToMessageId ?? 0;
			const compacted = await tryCompact(messages, agent.state.model, signal, "budget");
			if (!compacted.compacted) break;
			const afterCovered = compacted.summary?.coveredUpToMessageId ?? beforeCovered;
			if (afterCovered <= beforeCovered) break;
			rendered = renderView(messages);
		}
		lastSentMessages = rendered.result.messages;
		// Record the view fingerprint only if it actually represents the prefix sent on this turn
		// (when folding occurred, future turns still invalidate cleanly via foldedCount > 0).
		lastAnchorFp = rendered.result.stats.foldedCount === 0 ? rendered.currentFp : undefined;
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
							const comp = await tryCompact(lastRawMessages, model, options?.signal, "overflow");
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
