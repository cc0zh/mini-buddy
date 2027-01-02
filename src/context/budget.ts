import { estimateMessageTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { AgentMessage } from "../engine/index.ts";
import { extractMessageText } from "./provenance.ts";
import type {
	ContextBudgetBreakdown,
	ContextBudgetOverhead,
	ContextBudgetReport,
	ContextPressureLevel,
	TextMetrics,
	UsageAnchorInvalidationReason,
} from "./types.ts";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 4_096;
/** High-watermark trigger ratio: escalate folding tier only when estimated input exceeds this share. */
export const PRESSURE_TRIGGER_RATIO = 0.85;
/** Low-watermark target ratio: once triggered, stop folding oldest items once <= this share. */
export const LOW_WATER_RATIO = 0.65;

const MESSAGE_FRAMING_TOKENS = 4;
const IMAGE_BLOCK_EST_TOKENS = 1_200;

// CJK Unified Ideographs + Extensions + Hiragana/Katakana + Hangul + fullwidth forms.
const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/g;
// Dense JSON/code punctuation tokens that split frequently in BPE tokenizers.
const DENSE_PUNCT_RE = /[{}[\](),;:"'\\/<>=:+*&|!?`~^%$#@]/g;

/**
 * Measure UTF-8 bytes, UTF-16 chars (`string.length`), and `pi-ai`'s built-in
 * heuristic token estimate (`Math.ceil(chars / 3.5)`) without conflating units.
 */
export function measureTextMetrics(text: string): TextMetrics {
	return {
		utf8Bytes: Buffer.byteLength(text, "utf8"),
		chars: text.length,
		piAiEstTokens: estimateTextTokens(text),
	};
}

export interface ConservativeTokenDetail {
	tokens: number;
	piAiEstTokens: number;
	utf8Bytes: number;
	chars: number;
	cjkChars: number;
	densePunctChars: number;
}

/**
 * Calibrated local token estimator for mixed CJK, English, and dense JSON:
 * - CJK / fullwidth chars: ~0.72 tok/char (closer to typical BPE 0.6–0.75 vs old utf8Bytes/3 = 1.0+ overshoot,
 *   while still ~2.5× safer than pi-ai's optimistic chars/3.5).
 * - Dense structural punctuation (JSON keys/escapes): ~0.45 tok/char.
 * - Remaining chars: ~0.3 tok/char.
 * - Never drops below `pi-ai`'s `estimateTextTokens(text)`.
 */
export function estimateTextTokensDetailed(text: string): ConservativeTokenDetail {
	if (text.length === 0) {
		return { tokens: 0, piAiEstTokens: 0, utf8Bytes: 0, chars: 0, cjkChars: 0, densePunctChars: 0 };
	}
	const m = measureTextMetrics(text);
	const cjkMatches = text.match(CJK_RE);
	const cjkChars = cjkMatches ? cjkMatches.length : 0;
	const punctMatches = text.match(DENSE_PUNCT_RE);
	const densePunctChars = punctMatches ? punctMatches.length : 0;
	const otherChars = Math.max(0, m.chars - cjkChars - densePunctChars);
	const weighted = Math.ceil(cjkChars * 0.72 + densePunctChars * 0.45 + otherChars * 0.3);
	const tokens = Math.max(m.piAiEstTokens, weighted);
	return {
		tokens,
		piAiEstTokens: m.piAiEstTokens,
		utf8Bytes: m.utf8Bytes,
		chars: m.chars,
		cjkChars,
		densePunctChars,
	};
}

export function estimateTextTokensConservative(text: string): number {
	return estimateTextTokensDetailed(text).tokens;
}

export function estimateMessageTokensDetailed(msg: AgentMessage): ConservativeTokenDetail {
	let text: string;
	let imageCount = 0;
	if (msg.role === "system") {
		const toolsPart =
			(msg.toolsAdded ? JSON.stringify(msg.toolsAdded) : "") +
			(msg.toolsRemoved ? JSON.stringify(msg.toolsRemoved) : "");
		const body = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
		text = toolsPart ? `${body}\n${toolsPart}` : body;
	} else if (msg.role === "user" || msg.role === "toolResult") {
		text = extractMessageText(msg);
		if (Array.isArray(msg.content)) {
			for (const b of msg.content) {
				if (typeof b === "object" && b !== null && (b as { type?: unknown }).type === "image") {
					imageCount++;
				}
			}
		}
	} else if (msg.role === "assistant" && Array.isArray(msg.content)) {
		const parts: string[] = [];
		for (const block of msg.content) {
			if (block.type === "text") parts.push(block.text);
			else if (block.type === "thinking") parts.push(block.thinking);
			else if (block.type === "toolCall") {
				parts.push(`${block.name}(${JSON.stringify(block.arguments ?? {})})`);
			}
		}
		text = parts.join("\n");
	} else {
		text = JSON.stringify(msg);
	}
	const d = estimateTextTokensDetailed(text);
	const piAiMsgTok = estimateMessageTokens(msg);
	// pi-ai's `estimateMessageTokens` already charges ESTIMATED_IMAGE_CHARS/3.5 (~1372 tok) per image block.
	// Count each image strictly once: compare our CJK-aware text+image estimate against pi-ai's combined estimate.
	const textPlusImageTokens = d.tokens + imageCount * IMAGE_BLOCK_EST_TOKENS;
	return {
		...d,
		piAiEstTokens: Math.max(d.piAiEstTokens, piAiMsgTok),
		tokens: Math.max(textPlusImageTokens, piAiMsgTok) + MESSAGE_FRAMING_TOKENS,
	};
}

export function estimateMessageTokensConservative(msg: AgentMessage): number {
	return estimateMessageTokensDetailed(msg).tokens;
}

export function messageApproxChars(msg: AgentMessage): number {
	if (msg.role === "system") {
		const toolsLen =
			(msg.toolsAdded ? JSON.stringify(msg.toolsAdded).length : 0) +
			(msg.toolsRemoved ? JSON.stringify(msg.toolsRemoved).length : 0);
		const contentLen =
			typeof msg.content === "string" ? msg.content.length : JSON.stringify(msg.content ?? "").length;
		return contentLen + toolsLen;
	}
	if (msg.role === "user" || msg.role === "toolResult") {
		return extractMessageText(msg).length;
	}
	if (msg.role === "assistant" && Array.isArray(msg.content)) {
		let sum = 0;
		for (const block of msg.content) {
			if (block.type === "text") sum += block.text.length;
			else if (block.type === "thinking") sum += block.thinking.length;
			else if (block.type === "toolCall") {
				sum += block.name.length + JSON.stringify(block.arguments ?? {}).length;
			}
		}
		return sum;
	}
	return JSON.stringify(msg).length;
}

/**
 * Compute fast, deterministic content fingerprint (FNV-1a 64-bit hex) for detecting
 * view/tools/summary changes between turns without extra crypto overhead.
 */
export function computeContentHash(text: string): string {
	let hash = 0xcbf29ce484222325n;
	const prime = 0x100000001b3n;
	const mask = 0xffffffffffffffffn;
	for (let i = 0; i < text.length; i++) {
		hash ^= BigInt(text.charCodeAt(i));
		hash = (hash * prime) & mask;
	}
	return hash.toString(16).padStart(16, "0");
}

/**
 * Compute request-level overhead from out-of-band `systemPrompt` and serialized tool schemas.
 */
export function computeOverheadBudget(params: {
	systemPrompt?: string;
	tools?: readonly { name: string; description?: string; parameters?: unknown }[];
	messagesHaveSystemLead: boolean;
	/** True when `messages` already contains a `system` message with `toolsAdded` (avoids double-counting!). */
	messagesHaveToolsInSystem?: boolean;
}): ContextBudgetOverhead {
	const outOfBandSystem = !params.messagesHaveSystemLead && params.systemPrompt ? params.systemPrompt : "";
	const sysDetail = outOfBandSystem ? estimateTextTokensDetailed(outOfBandSystem) : undefined;
	const serializedTools =
		!params.messagesHaveToolsInSystem && params.tools && params.tools.length > 0
			? JSON.stringify(
					params.tools.map((t) => ({
						name: t.name,
						description: t.description ?? "",
						parameters: t.parameters ?? {},
					})),
				)
			: "";
	const toolsDetail = serializedTools ? estimateTextTokensDetailed(serializedTools) : undefined;
	return {
		systemPromptChars: sysDetail?.chars ?? 0,
		systemPromptUtf8Bytes: sysDetail?.utf8Bytes ?? 0,
		systemPromptTokens: sysDetail?.tokens ?? 0,
		toolsChars: toolsDetail?.chars ?? 0,
		toolsUtf8Bytes: toolsDetail?.utf8Bytes ?? 0,
		toolsTokens: toolsDetail?.tokens ?? 0,
		toolCount: params.tools?.length ?? 0,
	};
}

/**
 * Compute an explainable request-level budget report distinguishing:
 * - actual `model.contextWindow` vs fallback `DEFAULT_CONTEXT_WINDOW`
 * - `outputReserveTokens`, `safetyMarginTokens`, and `lowWaterTokens`
 * - out-of-band `systemPrompt` + `tools` schema overhead
 * - `usage_anchored` (real non-error assistant input usage ONLY when prefix is unmodified)
 *   vs `local_estimate` (calibrated CJK + dense JSON aware estimate)
 * - exact reason when `usage_anchored` was invalidated
 */
export function estimateRequestBudget(
	messages: readonly AgentMessage[],
	model: { contextWindow?: number; maxTokens?: number } | undefined,
	options: {
		foldedCount: number;
		nonFoldableToolResults: number;
		level: ContextPressureLevel;
		disableUsageAnchor?: boolean;
		prefixInvalidationReason?: UsageAnchorInvalidationReason;
		overhead?: ContextBudgetOverhead;
		trailingViewsCharDelta?: number;
		irreducibleRecallGap?: boolean;
	},
): ContextBudgetReport {
	const hasModelWindow =
		typeof model?.contextWindow === "number" && Number.isFinite(model.contextWindow) && model.contextWindow > 0;
	const contextWindow = hasModelWindow ? Math.floor(model!.contextWindow!) : DEFAULT_CONTEXT_WINDOW;
	const outputReserveTokens =
		typeof model?.maxTokens === "number" && Number.isFinite(model.maxTokens) && model.maxTokens > 0
			? Math.min(Math.floor(model.maxTokens), Math.max(1, Math.floor(contextWindow / 2)))
			: Math.min(DEFAULT_OUTPUT_RESERVE_TOKENS, Math.max(1, Math.floor(contextWindow / 2)));
	const safetyMarginTokens = Math.min(4_096, Math.max(512, Math.floor(contextWindow * 0.1)));
	const maxInputTokens = Math.max(1, contextWindow - outputReserveTokens - safetyMarginTokens);
	const lowWaterTokens = Math.max(1, Math.floor(maxInputTokens * LOW_WATER_RATIO));

	const overheadChars = (options.overhead?.systemPromptChars ?? 0) + (options.overhead?.toolsChars ?? 0);
	const overheadBytes = (options.overhead?.systemPromptUtf8Bytes ?? 0) + (options.overhead?.toolsUtf8Bytes ?? 0);
	const overheadTokens = (options.overhead?.systemPromptTokens ?? 0) + (options.overhead?.toolsTokens ?? 0);

	const breakdown: ContextBudgetBreakdown = {
		systemAndToolsChars: overheadChars,
		userChars: 0,
		assistantChars: 0,
		toolResultChars: 0,
		nonFoldableToolResults: options.nonFoldableToolResults,
	};
	let totalChars = overheadChars;
	let totalUtf8Bytes = overheadBytes;
	let localTokens = overheadTokens;
	let cjkChars = 0;
	let densePunctChars = 0;

	let latestPrefixTs = Number.NEGATIVE_INFINITY;
	let anchoredIdx: number | undefined;
	let anchoredInputTokens = 0;

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]!;
		const chars = messageApproxChars(msg);
		totalChars += chars;
		const serialized = JSON.stringify(msg);
		totalUtf8Bytes += Buffer.byteLength(serialized, "utf8");
		const detail = estimateMessageTokensDetailed(msg);
		localTokens += detail.tokens;
		cjkChars += detail.cjkChars;
		densePunctChars += detail.densePunctChars;

		if (msg.role === "system") breakdown.systemAndToolsChars += chars;
		else if (msg.role === "user") breakdown.userChars += chars;
		else if (msg.role === "assistant") {
			breakdown.assistantChars += chars;
			const ts = typeof msg.timestamp === "number" ? msg.timestamp : Number.NEGATIVE_INFINITY;
			const inputOnly = (msg.usage?.input ?? 0) + (msg.usage?.cacheRead ?? 0) + (msg.usage?.cacheWrite ?? 0);
			if (ts >= latestPrefixTs && msg.stopReason !== "error" && msg.stopReason !== "aborted" && inputOnly > 0) {
				anchoredIdx = i;
				anchoredInputTokens = inputOnly;
			}
		} else if (msg.role === "toolResult") {
			breakdown.toolResultChars += chars;
		}
		if ("timestamp" in msg && typeof msg.timestamp === "number") {
			latestPrefixTs = Math.max(latestPrefixTs, msg.timestamp);
		}
	}

	let invalidationReason: UsageAnchorInvalidationReason = "none";
	if (options.disableUsageAnchor) {
		invalidationReason =
			options.prefixInvalidationReason && options.prefixInvalidationReason !== "none"
				? options.prefixInvalidationReason
				: "disabled";
	} else if (options.prefixInvalidationReason && options.prefixInvalidationReason !== "none") {
		invalidationReason = options.prefixInvalidationReason;
	} else if (options.foldedCount > 0) {
		invalidationReason = "folded";
	} else if (anchoredIdx === undefined) {
		invalidationReason = "no_anchor";
	}

	let estimateSource: "usage_anchored" | "local_estimate" = "local_estimate";
	let estimatedInputTokens = localTokens;
	let anchoredUsageTokens: number | undefined;
	if (invalidationReason === "none" && anchoredIdx !== undefined) {
		let trailingTokens = 0;
		for (let i = anchoredIdx + 1; i < messages.length; i++) {
			trailingTokens += estimateMessageTokensConservative(messages[i]!);
		}
		estimateSource = "usage_anchored";
		anchoredUsageTokens = anchoredInputTokens;
		const trailingDeltaTokens =
			typeof options.trailingViewsCharDelta === "number" && options.trailingViewsCharDelta > 0
				? Math.ceil(options.trailingViewsCharDelta / 2.5)
				: 0;
		estimatedInputTokens = anchoredInputTokens + trailingTokens + trailingDeltaTokens;
	}

	const overBudget = estimatedInputTokens > maxInputTokens;
	return {
		level: overBudget && options.level === "tight" ? "over_budget_irreducible" : options.level,
		contextWindow,
		windowSource: hasModelWindow ? "model" : "fallback",
		outputReserveTokens,
		safetyMarginTokens,
		maxInputTokens,
		lowWaterTokens,
		estimatedInputTokens,
		estimateSource,
		...(anchoredUsageTokens !== undefined ? { anchoredUsageTokens } : {}),
		...(estimateSource === "local_estimate" && invalidationReason !== "none"
			? { usageAnchorInvalidatedReason: invalidationReason }
			: {}),
		conservativeEstimateTokens: localTokens,
		...(overheadTokens > 0 ? { systemAndToolsTokens: overheadTokens } : {}),
		...(options.irreducibleRecallGap ? { irreducibleRecallGap: true } : {}),
		cjkChars,
		densePunctChars,
		totalChars,
		totalUtf8Bytes,
		overBudget,
		breakdown,
	};
}
