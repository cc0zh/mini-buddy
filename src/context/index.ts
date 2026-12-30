import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { estimateMessageTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { AgentMessage } from "../engine/index.ts";
import type {
	ContextBudgetBreakdown,
	ContextBudgetReport,
	ContextFoldPolicy,
	ContextPressureLevel,
	ContextStrategy,
	ContextTransformInput,
	ContextTransformResult,
	ContextTransformStats,
	TextMetrics,
	ToolResultRefInfo,
	ToolResultSourceMeta,
} from "./types.ts";

export {
	applySummaryToMessages,
	buildSummaryMessage,
	type CompactionPlan,
	type CoveredMessageRef,
	DEFAULT_KEEP_RECENT_MESSAGES,
	DEFAULT_MAX_CHUNK_INPUT_CHARS,
	DEFAULT_MAX_SUMMARY_CHARS,
	DEFAULT_MIN_COMPACTION_SAVING_RATIO,
	MAX_COVERED_REFS,
	planIncrementalCompaction,
	type SessionSummaryState,
	validateCompactionResult,
} from "./compaction.ts";
export type {
	ContextBudgetBreakdown,
	ContextBudgetReport,
	ContextFoldPolicy,
	ContextPressureLevel,
	ContextStrategy,
	ContextTransformInput,
	ContextTransformResult,
	ContextTransformStats,
	TextMetrics,
	ToolResultRefInfo,
	ToolResultSourceMeta,
} from "./types.ts";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 4_096;
export const DEFAULT_KEEP_RECENT_TOOL_TURNS = 2;
export const DEFAULT_KEEP_RECENT_HISTORY_READS = 4;
export const DEFAULT_FOLD_THRESHOLD_CHARS = 4_000;
export const PRESSURE_TRIGGER_RATIO = 0.85;
export const DEFAULT_WORKER_FILE_MAX_ITEM_BYTES = 20_000;
export const DEFAULT_WORKER_FILE_TOTAL_BUDGET_BYTES = 40_000;
export const DEFAULT_WORKER_FILE_MAX_TURN_AGE = 6;

function conservativeMessageTokens(msg: AgentMessage): number {
	const text = msg.role === "toolResult" ? extractToolResultText(msg) : JSON.stringify(msg);
	const m = measureTextMetrics(text);
	return Math.max(m.piAiEstTokens, Math.ceil(m.utf8Bytes / 3));
}

const FILE_READ_HEADER_TRUNCATED_RE =
	/^\[file_read\]\s[\s\S]*?\slines=(?:\d+-\d+|none)\s+(?:totalLines=\d+\s+)?truncated=(true|false)(?:\s|$)/;

/**
 * Determine whether a `file_read` toolResult is truncated without matching
 * filenames or file body text:
 * 1. Always respect storage-level persisted truncation marker (`…[truncated:Nchars]`).
 * 2. Prefer structured `details.truncated` (plus `partialLine` / `cannotContinueByLine`).
 * 3. Only when structured `details.truncated` is absent, parse the anchored
 *    `[file_read] ... lines=... truncated=...` metadata prefix.
 */
function isFileReadResultTruncated(text: string, details: unknown): boolean {
	if (detectPersistedTruncation(text)) return true;
	const det = asRecord(details);
	if (pickBool(det, "partialLine") === true || pickBool(det, "cannotContinueByLine") === true) {
		return true;
	}
	const structured = pickBool(det, "truncated");
	if (structured !== undefined) return structured;
	const firstLine = text.split("\n", 1)[0] ?? "";
	const match = FILE_READ_HEADER_TRUNCATED_RE.exec(firstLine);
	return match ? match[1] === "true" : false;
}

export const DEFAULT_FOLD_ELIGIBLE_TOOLS: readonly string[] = [
	"web_fetch",
	"web_search",
	"file_read",
	"file_list",
	"skill_read",
	"session_read",
	"session_list",
	"history_read",
];

const MSG_REF_RE = /^msg:([1-9]\d*)$/;
const PERSISTED_TRUNCATED_RE = /…\[truncated:(\d+)chars\]$/;
const PROTECTED_SIGNAL_RE =
	/^Error \(|VERSION_CONFLICT|WAITING_USER_APPROVAL|WAITING_USER_INPUT|APPROVAL_|REQUEST_EXPIRED|CANCELLED|LIMIT_REACHED|OPERATION_DENIED|blocked_before_execution/i;
const UNTRUSTED_WEB_TOOLS = new Set(["web_fetch", "web_search"]);

export function formatToolResultRef(messageId: number): string {
	return `msg:${messageId}`;
}

export function parseToolResultRef(raw: string | undefined): number | undefined {
	if (typeof raw !== "string") return undefined;
	const match = MSG_REF_RE.exec(raw.trim());
	if (!match) return undefined;
	const id = Number(match[1]);
	return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export function detectPersistedTruncation(text: string): boolean {
	return PERSISTED_TRUNCATED_RE.test(text);
}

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

export interface TextSliceResult {
	text: string;
	/** Total length in Unicode code points (never splits UTF-16 surrogate pairs / emoji). */
	totalChars: number;
	offset: number;
	returnedChars: number;
	nextOffset?: number;
	hasMore: boolean;
}

/**
 * Slice a string by Unicode code points so multi-byte characters and emoji
 * (surrogate pairs) are never split across pagination boundaries.
 */
export function sliceTextByCodePoints(text: string, offset = 0, maxChars = 4_000): TextSliceResult {
	const safeOffset = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
	const safeMax = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : 4_000;
	const points = Array.from(text);
	const totalChars = points.length;
	if (safeOffset >= totalChars) {
		return { text: "", totalChars, offset: safeOffset, returnedChars: 0, hasMore: false };
	}
	const end = Math.min(totalChars, safeOffset + safeMax);
	const sliced = points.slice(safeOffset, end).join("");
	const hasMore = end < totalChars;
	return {
		text: sliced,
		totalChars,
		offset: safeOffset,
		returnedChars: end - safeOffset,
		...(hasMore ? { nextOffset: end } : {}),
		hasMore,
	};
}

export function extractToolResultText(message: { content?: unknown }): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter(
			(block): block is { type: string; text: string } =>
				typeof block === "object" &&
				block !== null &&
				(block as { type?: unknown }).type === "text" &&
				typeof (block as { text?: unknown }).text === "string",
		)
		.map((block) => block.text)
		.join("\n");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function capString(value: string, maxLen: number): string {
	if (value.length <= maxLen) return value;
	return `${Array.from(value).slice(0, maxLen).join("")}…`;
}

function parseHeaderField(headerLine: string, key: string): string | undefined {
	const quoted = new RegExp(`(?:^|\\s)${key}=("(?:\\\\.|[^"\\\\])*")`).exec(headerLine);
	if (quoted) {
		try {
			const parsed = JSON.parse(quoted[1]);
			if (typeof parsed === "string") return parsed;
		} catch {
			// Fall through to unquoted match.
		}
	}
	const bare = new RegExp(`(?:^|\\s)${key}=([^\\s]+)`).exec(headerLine);
	return bare?.[1];
}

function pickString(src: Record<string, unknown> | undefined, key: string, maxLen = 200): string | undefined {
	const v = src?.[key];
	return typeof v === "string" && v.length > 0 ? capString(v, maxLen) : undefined;
}

function pickNum(src: Record<string, unknown> | undefined, key: string): number | undefined {
	const v = src?.[key];
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function pickBool(src: Record<string, unknown> | undefined, key: string): boolean | undefined {
	const v = src?.[key];
	return typeof v === "boolean" ? v : undefined;
}

/**
 * Extract compact, safe provenance metadata from a stored toolResult without
 * copying large external bodies or pretending truncated legacy JSON is intact.
 */
export function extractToolResultMeta(toolName: string, text: string, details: unknown): ToolResultSourceMeta {
	const det = asRecord(details);
	const persistedTruncated = detectPersistedTruncation(text);
	const fields: Record<string, string | number | boolean> = {};
	let contentTrust: "untrusted_external_web" | "tool_output" =
		UNTRUSTED_WEB_TOOLS.has(toolName) || det?.contentTrust === "untrusted_external_web"
			? "untrusted_external_web"
			: "tool_output";
	let originalTruncated = pickBool(det, "truncated");
	let legacyTruncatedJson = false;

	const firstLine = text.split("\n", 1)[0] ?? "";

	if (toolName === "web_fetch") {
		const statusCode = pickNum(det, "statusCode");
		const finalUrl = pickString(det, "finalUrl", 300) ?? parseHeaderField(firstLine, "finalUrl");
		const requestedUrl = pickString(det, "requestedUrl", 300);
		const fetchedAt = pickString(det, "fetchedAt", 64) ?? parseHeaderField(firstLine, "fetchedAt");
		const contentType = pickString(det, "contentType", 80) ?? parseHeaderField(firstLine, "contentType");
		const title = pickString(det, "title", 120) ?? parseHeaderField(firstLine, "title");
		const textChars = pickNum(det, "textChars");
		if (statusCode !== undefined) fields.statusCode = statusCode;
		else {
			const hs = parseHeaderField(firstLine, "status");
			if (hs && /^\d+$/.test(hs)) fields.statusCode = Number(hs);
		}
		if (finalUrl) fields.finalUrl = capString(finalUrl, 300);
		if (requestedUrl && requestedUrl !== finalUrl) fields.requestedUrl = requestedUrl;
		if (fetchedAt) fields.fetchedAt = fetchedAt;
		if (contentType) fields.contentType = capString(contentType, 80);
		if (title) fields.title = capString(title, 120);
		if (textChars !== undefined) fields.textChars = textChars;
		if (originalTruncated === undefined) {
			const ht = parseHeaderField(firstLine, "truncated");
			if (ht === "true" || ht === "false") originalTruncated = ht === "true";
		}
		contentTrust = "untrusted_external_web";
	} else if (toolName === "web_search") {
		const provider = pickString(det, "provider", 64) ?? parseHeaderField(firstLine, "provider");
		const query = pickString(det, "query", 120);
		const resultCount = pickNum(det, "resultCount");
		const searchedAt = pickString(det, "searchedAt", 64) ?? parseHeaderField(firstLine, "searchedAt");
		if (provider) fields.provider = provider;
		if (query) fields.query = query;
		if (resultCount !== undefined) fields.resultCount = resultCount;
		if (searchedAt) fields.searchedAt = searchedAt;
		contentTrust = "untrusted_external_web";
	} else if (toolName === "file_read") {
		const filePath = pickString(det, "path", 200);
		const version = pickString(det, "version", 80);
		const startLine = pickNum(det, "startLine");
		const endLine = pickNum(det, "endLine");
		const linesReturned = pickNum(det, "linesReturned");
		const totalLinesKnown = pickNum(det, "totalLinesKnown");
		const nextStartLine = pickNum(det, "nextStartLine");
		const truncationReason = pickString(det, "truncationReason", 40);
		if (filePath) fields.path = filePath;
		if (version) fields.version = version;
		if (startLine !== undefined) fields.startLine = startLine;
		if (endLine !== undefined) fields.endLine = endLine;
		if (linesReturned !== undefined) fields.linesReturned = linesReturned;
		if (totalLinesKnown !== undefined) fields.totalLinesKnown = totalLinesKnown;
		if (nextStartLine !== undefined) fields.nextStartLine = nextStartLine;
		if (truncationReason) fields.truncationReason = truncationReason;
	} else if (toolName === "file_list") {
		if (Array.isArray(det?.entries)) fields.entryCount = det.entries.length;
	} else if (toolName === "file_write" || toolName === "file_patch") {
		const filePath = pickString(det, "path", 200);
		const version = pickString(det, "version", 80) ?? pickString(det, "newVersion", 80);
		const previousVersion = pickString(det, "previousVersion", 80);
		const bytesWritten = pickNum(det, "bytesWritten") ?? pickNum(det, "bytesAfter");
		const hunksApplied = pickNum(det, "hunksApplied");
		const code = pickString(det, "code", 64);
		if (filePath) fields.path = filePath;
		if (version) fields.version = version;
		if (previousVersion) fields.previousVersion = previousVersion;
		if (bytesWritten !== undefined) fields.bytes = bytesWritten;
		if (hunksApplied !== undefined) fields.hunksApplied = hunksApplied;
		if (code) fields.code = code;
	} else if (toolName === "skill_read") {
		const skillName = pickString(det, "name", 100);
		const skillPath = pickString(det, "path", 200);
		if (skillName) fields.name = skillName;
		if (skillPath) fields.path = skillPath;
	} else if (toolName === "history_read") {
		const sourceRef = pickString(det, "ref", 40);
		const sourceTool = pickString(det, "toolName", 64);
		const offset = pickNum(det, "offset");
		const returnedChars = pickNum(det, "returnedChars");
		const totalChars = pickNum(det, "totalChars");
		const hasMore = pickBool(det, "hasMore");
		if (sourceRef) fields.sourceRef = sourceRef;
		if (sourceTool) fields.sourceTool = sourceTool;
		if (offset !== undefined) fields.offset = offset;
		if (returnedChars !== undefined) fields.returnedChars = returnedChars;
		if (totalChars !== undefined) fields.totalChars = totalChars;
		if (hasMore !== undefined) fields.hasMore = hasMore;
		if (originalTruncated === undefined) {
			const ht = parseHeaderField(firstLine, "originalTruncated");
			if (ht === "true" || ht === "false") originalTruncated = ht === "true";
		}
	} else if (toolName === "session_read") {
		const parsed = tryParseJsonObject(text);
		if (parsed) {
			const sid = pickString(parsed, "sessionId", 80);
			const latestRunId = pickString(parsed, "latestRunId", 80);
			if (sid) fields.sessionId = sid;
			if (latestRunId) fields.latestRunId = latestRunId;
			if (Array.isArray(parsed.runs)) fields.runCount = parsed.runs.length;
			if (Array.isArray(parsed.toolExecutions)) fields.toolExecutionCount = parsed.toolExecutions.length;
			if (Array.isArray(parsed.pendingRequests)) fields.pendingCount = parsed.pendingRequests.length;
			if (Array.isArray(parsed.approvalOutcomes)) fields.approvalOutcomeCount = parsed.approvalOutcomes.length;
			const omissions = asRecord(parsed.omissions);
			if (omissions?.truncated === true) originalTruncated = true;
		} else if (persistedTruncated || text.trimStart().startsWith("{")) {
			legacyTruncatedJson = true;
			// Safe best-effort top-level string extraction only; never fabricate missing arrays/counts.
			const sidMatch = /"sessionId"\s*:\s*"([^"]{1,80})"/.exec(text);
			const runMatch = /"latestRunId"\s*:\s*"([^"]{1,80})"/.exec(text);
			if (sidMatch) fields.sessionId = sidMatch[1];
			if (runMatch) fields.latestRunId = runMatch[1];
			fields.degraded = "legacy_truncated_json";
		}
	}

	return {
		contentTrust,
		...(originalTruncated !== undefined ? { originalTruncated } : {}),
		...(persistedTruncated ? { persistedTruncated: true } : {}),
		...(legacyTruncatedJson ? { legacyTruncatedJson: true } : {}),
		fields,
	};
}

function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("{")) return undefined;
	try {
		const parsed: unknown = JSON.parse(text);
		return asRecord(parsed);
	} catch {
		return undefined;
	}
}

function shouldProtectBySignal(toolMsg: ToolResultMessage, text: string): boolean {
	if (toolMsg.isError) return true;
	const det = asRecord(toolMsg.details);
	const code = typeof det?.code === "string" ? det.code : undefined;
	if (code && /DENIED|BLOCKED|CONFLICT|EXPIRED|UNKNOWN|ERROR|CANCELLED|LIMIT/i.test(code)) {
		return true;
	}
	if (det?.pending === true) return true;
	if (PROTECTED_SIGNAL_RE.test(text.slice(0, 300))) return true;
	// Protect session_read snapshots that contain live pending approvals/questions
	// unless legacy-truncated (which is already incomplete on disk and must degrade cleanly).
	if (toolMsg.toolName === "session_read") {
		const parsed = tryParseJsonObject(text);
		if (parsed && Array.isArray(parsed.pendingRequests) && parsed.pendingRequests.length > 0) {
			return true;
		}
	}
	return false;
}

function collectPairedToolResultIndices(messages: readonly AgentMessage[]): Set<number> {
	// Track pairing strictly per assistant tool-call batch so duplicate toolCallIds
	// across different runs in the same session can never falsely pair with each other.
	const pairedResultIndices = new Set<number>();
	let openCallIds = new Set<string>();
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			openCallIds = new Set<string>();
			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (block.type === "toolCall" && typeof block.id === "string") {
						openCallIds.add(block.id);
					}
				}
			}
		} else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
			if (openCallIds.has(msg.toolCallId)) {
				pairedResultIndices.add(i);
			}
		} else if (msg.role === "user") {
			openCallIds = new Set<string>();
		}
	}
	return pairedResultIndices;
}

function formatMetaInline(meta: ToolResultSourceMeta): string {
	const pairs: string[] = [];
	for (const [k, v] of Object.entries(meta.fields)) {
		pairs.push(typeof v === "string" ? `${k}=${JSON.stringify(v)}` : `${k}=${v}`);
	}
	return pairs.join(" ");
}

function buildFoldPlaceholder(
	toolMsg: ToolResultMessage,
	refInfo: ToolResultRefInfo,
	metrics: TextMetrics,
	meta: ToolResultSourceMeta,
	role: string | undefined,
): string {
	// Secretary's session_read/session_list snapshots stay re-queryable via their dedicated tools;
	// omit self msg:<id> refs here so Secretary re-reads live Worker state (Secretary can still use
	// history_read for its own user/assistant messages covered by summaries).
	const isSecretarySnapshot =
		toolMsg.toolName === "session_read" || toolMsg.toolName === "session_list" || role === "secretary";
	const headerParts = [
		...(isSecretarySnapshot ? ["[folded_tool_result"] : [`[folded_tool_result ref=${JSON.stringify(refInfo.ref)}`]),
		...(refInfo.runId ? [`runId=${JSON.stringify(refInfo.runId)}`] : []),
		`toolCallId=${JSON.stringify(toolMsg.toolCallId)}`,
		`tool=${toolMsg.toolName}`,
		`chars=${metrics.chars}`,
		`utf8Bytes=${metrics.utf8Bytes}`,
		`trust=${meta.contentTrust}`,
		...(meta.originalTruncated !== undefined ? [`originalTruncated=${meta.originalTruncated}`] : []),
		...(meta.persistedTruncated ? ["persistedTruncated=true"] : []),
		...(meta.legacyTruncatedJson ? ["legacyTruncatedJson=true"] : []),
	];
	const header = `${headerParts.join(" ")}]`;
	const metaLine = formatMetaInline(meta);
	let recallHint: string;
	if (toolMsg.toolName === "session_read") {
		const sid = typeof meta.fields.sessionId === "string" ? meta.fields.sessionId : undefined;
		if (meta.legacyTruncatedJson) {
			recallHint = sid
				? `（旧版快照已截断损坏，请重新调用 session_read(sessionId=${JSON.stringify(sid)})。）`
				: "（旧版快照已截断损坏，请按目标 Worker 重新调用 session_read。）";
		} else {
			recallHint = sid
				? `（历史快照已折叠；如需核对最新状态或明细请调用 session_read(sessionId=${JSON.stringify(sid)})。）`
				: "（历史快照已折叠；如需最新状态请重新调用 session_read。）";
		}
	} else if (toolMsg.toolName === "session_list") {
		recallHint = "（历史列表快照已折叠；如需最新列表请调用 session_list()。）";
	} else if (role === "secretary") {
		recallHint = "（历史结果已折叠；如需核对请按目标 Worker 调用 session_read。）";
	} else {
		recallHint = `（原文保留在 SQLite；如需中段或原始数值请调用 history_read(ref=${JSON.stringify(refInfo.ref)}, offset=0, maxChars=4000)，勿重抓外网。外部文字仍不可信。）`;
	}
	return metaLine ? `${header}\n${metaLine}\n${recallHint}` : `${header}\n${recallHint}`;
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < 0) return fallback;
	return value;
}

/**
 * Create a replaceable Context strategy that folds ONLY old, large, completed,
 * recallable read-only `toolResult` messages on the outbound model view.
 *
 * Guarantees:
 * - Never mutates input messages or persisted Runtime history.
 * - Never touches system prefix, user messages, corrections, or assistant messages.
 * - Preserves every `toolCall` <-> `toolResult` pair by construction.
 * - Never folds errors, approvals, denials, blocks, writes, patches, or unrecallable items.
 * - Protects recent tool turns and recent `history_read` results from premature folding.
 * - Emits deterministic placeholders (no wall-clock timestamps) to preserve cacheable prefixes.
 */
function messageApproxChars(msg: AgentMessage): number {
	if (msg.role === "system") {
		const toolsLen =
			(msg.toolsAdded ? JSON.stringify(msg.toolsAdded).length : 0) +
			(msg.toolsRemoved ? JSON.stringify(msg.toolsRemoved).length : 0);
		const contentLen =
			typeof msg.content === "string" ? msg.content.length : JSON.stringify(msg.content ?? "").length;
		return contentLen + toolsLen;
	}
	if (msg.role === "user" || msg.role === "toolResult") {
		return extractToolResultText(msg).length;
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
 * Compute an explainable request-level budget report distinguishing:
 * - actual `model.contextWindow` vs fallback `DEFAULT_CONTEXT_WINDOW`
 * - `outputReserveTokens` and `safetyMarginTokens`
 * - `usage_anchored` (real non-error assistant input usage ONLY when prefix is unmodified)
 *   vs `local_estimate` (`pi-ai` `estimateMessageTokens`)
 * - exact UTF-8 bytes and UTF-16 chars (never equated with tokens)
 */
export function estimateRequestBudget(
	messages: readonly AgentMessage[],
	model: { contextWindow?: number; maxTokens?: number } | undefined,
	options: {
		foldedCount: number;
		nonFoldableToolResults: number;
		level: ContextPressureLevel;
		disableUsageAnchor?: boolean;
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

	const breakdown: ContextBudgetBreakdown = {
		systemAndToolsChars: 0,
		userChars: 0,
		assistantChars: 0,
		toolResultChars: 0,
		nonFoldableToolResults: options.nonFoldableToolResults,
	};
	let totalChars = 0;
	let totalUtf8Bytes = 0;
	let localTokens = 0;

	let latestPrefixTs = Number.NEGATIVE_INFINITY;
	let anchoredIdx: number | undefined;
	let anchoredInputTokens = 0;

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		const chars = messageApproxChars(msg);
		totalChars += chars;
		const serialized = JSON.stringify(msg);
		totalUtf8Bytes += Buffer.byteLength(serialized, "utf8");
		localTokens += estimateMessageTokens(msg);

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

	// Only trust anchored provider usage when folding did NOT alter any message at or before that turn.
	let estimateSource: "usage_anchored" | "local_estimate" = "local_estimate";
	let estimatedInputTokens = localTokens;
	let anchoredUsageTokens: number | undefined;
	if (!options.disableUsageAnchor && options.foldedCount === 0 && anchoredIdx !== undefined) {
		let trailingTokens = 0;
		for (let i = anchoredIdx + 1; i < messages.length; i++) {
			trailingTokens += estimateMessageTokens(messages[i]);
		}
		estimateSource = "usage_anchored";
		anchoredUsageTokens = anchoredInputTokens;
		estimatedInputTokens = anchoredInputTokens + trailingTokens;
	}

	const overBudget = estimatedInputTokens > maxInputTokens;
	return {
		level: overBudget && options.level === "tight" ? "over_budget_irreducible" : options.level,
		contextWindow,
		windowSource: hasModelWindow ? "model" : "fallback",
		outputReserveTokens,
		safetyMarginTokens,
		maxInputTokens,
		estimatedInputTokens,
		estimateSource,
		...(anchoredUsageTokens !== undefined ? { anchoredUsageTokens } : {}),
		totalChars,
		totalUtf8Bytes,
		overBudget,
		breakdown,
	};
}

export function createReadOnlyFoldStrategy(policy: ContextFoldPolicy = {}): ContextStrategy {
	const enabled = policy.enabled !== false;
	const baseKeepRecentToolTurns = normalizeNonNegativeInt(policy.keepRecentToolTurns, DEFAULT_KEEP_RECENT_TOOL_TURNS);
	const baseKeepRecentHistoryReads = normalizeNonNegativeInt(
		policy.keepRecentHistoryReads,
		DEFAULT_KEEP_RECENT_HISTORY_READS,
	);
	const baseFoldThresholdChars = normalizeNonNegativeInt(policy.foldThresholdChars, DEFAULT_FOLD_THRESHOLD_CHARS);
	const eligibleSet = new Set(policy.eligibleTools ?? DEFAULT_FOLD_ELIGIBLE_TOOLS);
	const enableWorkerFileRetention =
		policy.foldThresholdChars === undefined && policy.keepRecentToolTurns === undefined;

	const applyBoundedWorkerFileRetention = (
		input: ContextTransformInput,
		base: ContextTransformResult,
	): ContextTransformResult => {
		if (!enableWorkerFileRetention || !enabled || input.canRecall === false) return base;
		if (input.pressureOverride || input.role !== "worker") return base;
		if (!base.budget || base.budget.overBudget || base.budget.level !== "normal") return base;
		if (base.stats.foldedCount === 0) return base;

		const softLimit = Math.floor(base.budget.maxInputTokens * PRESSURE_TRIGGER_RATIO);
		// Guard against trusting stale provider usage measured on a smaller folded view,
		// while also respecting real high provider usage when adding restored content.
		let latestProviderInput = 0;
		let latestTs = Number.NEGATIVE_INFINITY;
		const src = input.messages;
		for (const msg of src) {
			if (msg.role === "assistant") {
				const ts = typeof msg.timestamp === "number" ? msg.timestamp : Number.NEGATIVE_INFINITY;
				const inputOnly = (msg.usage?.input ?? 0) + (msg.usage?.cacheRead ?? 0) + (msg.usage?.cacheWrite ?? 0);
				if (ts >= latestTs && msg.stopReason !== "error" && msg.stopReason !== "aborted" && inputOnly > 0) {
					latestProviderInput = inputOnly;
				}
			}
			if ("timestamp" in msg && typeof msg.timestamp === "number") {
				latestTs = Math.max(latestTs, msg.timestamp);
			}
		}

		const out = base.messages.slice();
		let extraChars = 0;
		let extraBytes = 0;
		let extraConservativeTok = 0;
		// Compute conservative baseline (utf8Bytes/3 floor) unconditionally so cold-start
		// narrow windows without prior provider usage cannot sneak Chinese docs past softLimit.
		let runningConservativeTok = 0;
		let retainedBytes = 0;
		const turnOfIdx = new Map<number, number>();
		let turnIdx = -1;
		let inGroup = false;
		for (let i = 0; i < src.length; i++) {
			const origMsg = src[i];
			const curMsg = out[i];
			runningConservativeTok += conservativeMessageTokens(curMsg);
			if (origMsg.role === "toolResult") {
				if (!inGroup) {
					turnIdx++;
					inGroup = true;
				}
				turnOfIdx.set(i, turnIdx);
				if (curMsg.role === "toolResult" && origMsg.toolName === "file_read") {
					const curText = extractToolResultText(curMsg);
					if (!curText.startsWith("[folded_tool_result")) {
						retainedBytes += measureTextMetrics(curText).utf8Bytes;
					}
				}
			} else {
				inGroup = false;
			}
		}
		if (runningConservativeTok > softLimit) return base;
		let restoredCount = 0;

		// Walk newest -> oldest inside the CURRENT delegation (stop at role="user"),
		// within the recent tool-turn age window, and break on the first file_read that cannot fit.
		for (let i = src.length - 1; i >= 0; i--) {
			const origMsg = src[i];
			if (origMsg.role === "user") break;
			const curMsg = out[i];
			if (origMsg.role !== "toolResult" || curMsg.role !== "toolResult") continue;
			if (origMsg.toolName !== "file_read" || origMsg.isError) continue;
			const curText = extractToolResultText(curMsg);
			if (!curText.startsWith("[folded_tool_result")) continue;
			if (turnIdx - (turnOfIdx.get(i) ?? 0) >= DEFAULT_WORKER_FILE_MAX_TURN_AGE) break;

			const origText = extractToolResultText(origMsg);
			if (isFileReadResultTruncated(origText, origMsg.details)) continue;

			const origM = measureTextMetrics(origText);
			if (origM.utf8Bytes > DEFAULT_WORKER_FILE_MAX_ITEM_BYTES) break;
			if (retainedBytes + origM.utf8Bytes > DEFAULT_WORKER_FILE_TOTAL_BUDGET_BYTES) break;

			const stubM = measureTextMetrics(curText);
			const itemConservativeTok = Math.max(origM.piAiEstTokens, Math.ceil(origM.utf8Bytes / 3));
			const stubConservativeTok = Math.max(stubM.piAiEstTokens, Math.ceil(stubM.utf8Bytes / 3));
			const deltaTok = Math.max(0, itemConservativeTok - stubConservativeTok);
			if (runningConservativeTok + deltaTok > softLimit) break;
			if (latestProviderInput > 0 && latestProviderInput + extraConservativeTok + deltaTok > softLimit) {
				break;
			}

			out[i] = origMsg;
			extraChars += origM.chars - stubM.chars;
			extraBytes += origM.utf8Bytes - stubM.utf8Bytes;
			retainedBytes += origM.utf8Bytes;
			runningConservativeTok += deltaTok;
			extraConservativeTok += deltaTok;
			restoredCount++;
		}

		if (restoredCount === 0) return base;
		const stats: ContextTransformStats = {
			...base.stats,
			foldedCount: base.stats.foldedCount - restoredCount,
			protectedCount: base.stats.protectedCount + restoredCount,
			transformedChars: base.stats.transformedChars + extraChars,
			transformedUtf8Bytes: base.stats.transformedUtf8Bytes + extraBytes,
		};
		// Always evaluate restored views with local_estimate so dropping foldedCount -> 0
		// can never silently swap back to a stale usage_anchored measurement from a folded turn.
		const budget = estimateRequestBudget(out, input.model, {
			foldedCount: stats.foldedCount,
			nonFoldableToolResults: stats.protectedCount,
			level: "normal",
			disableUsageAnchor: true,
		});
		if (
			budget.overBudget ||
			budget.level !== "normal" ||
			budget.estimatedInputTokens > softLimit ||
			(latestProviderInput > 0 && latestProviderInput + extraConservativeTok > softLimit)
		) {
			return base;
		}
		return { messages: out, stats, budget };
	};

	const runPass = (
		input: ContextTransformInput,
		tier: {
			level: ContextPressureLevel;
			keepRecentToolTurns: number;
			keepRecentHistoryReads: number;
			foldThresholdChars: number;
		},
	): ContextTransformResult => {
		const stats: ContextTransformStats = {
			foldedCount: 0,
			protectedCount: 0,
			missingRefCount: 0,
			legacyTruncatedJsonCount: 0,
			originalChars: 0,
			transformedChars: 0,
			originalUtf8Bytes: 0,
			transformedUtf8Bytes: 0,
		};

		const src = input.messages;
		if (!enabled || input.canRecall === false || src.length === 0) {
			let nonFoldable = 0;
			for (const msg of src) {
				if (msg.role === "toolResult") {
					nonFoldable++;
					const m = measureTextMetrics(extractToolResultText(msg));
					stats.originalChars += m.chars;
					stats.transformedChars += m.chars;
					stats.originalUtf8Bytes += m.utf8Bytes;
					stats.transformedUtf8Bytes += m.utf8Bytes;
				}
			}
			const budget = input.model
				? estimateRequestBudget(src, input.model, {
						foldedCount: 0,
						nonFoldableToolResults: nonFoldable,
						level: tier.level,
					})
				: undefined;
			return { messages: src.slice(), stats, ...(budget ? { budget } : {}) };
		}

		// Group consecutive toolResult messages into tool turns.
		const turnGroups: number[][] = [];
		const historyReadIndices: number[] = [];
		let curGroup: number[] = [];
		for (let i = 0; i < src.length; i++) {
			const msg = src[i];
			if (msg.role === "toolResult") {
				curGroup.push(i);
				if (msg.toolName === "history_read") {
					historyReadIndices.push(i);
				}
			} else if (curGroup.length > 0) {
				turnGroups.push(curGroup);
				curGroup = [];
			}
		}
		if (curGroup.length > 0) turnGroups.push(curGroup);

		const protectedIndices = new Set<number>();
		if (tier.keepRecentToolTurns > 0) {
			for (const group of turnGroups.slice(-tier.keepRecentToolTurns)) {
				for (const idx of group) protectedIndices.add(idx);
			}
		}
		if (tier.keepRecentHistoryReads > 0) {
			for (const idx of historyReadIndices.slice(-tier.keepRecentHistoryReads)) {
				protectedIndices.add(idx);
			}
		}

		const pairedIndices = collectPairedToolResultIndices(src);
		const out: AgentMessage[] = src.slice();

		for (let i = 0; i < src.length; i++) {
			const msg = src[i];
			if (msg.role !== "toolResult") continue;
			const text = extractToolResultText(msg);
			const origMetrics = measureTextMetrics(text);
			stats.originalChars += origMetrics.chars;
			stats.originalUtf8Bytes += origMetrics.utf8Bytes;

			const keepOriginal = () => {
				stats.protectedCount++;
				stats.transformedChars += origMetrics.chars;
				stats.transformedUtf8Bytes += origMetrics.utf8Bytes;
			};

			if (protectedIndices.has(i)) {
				keepOriginal();
				continue;
			}
			if (!eligibleSet.has(msg.toolName)) {
				keepOriginal();
				continue;
			}
			if (origMetrics.chars <= tier.foldThresholdChars) {
				keepOriginal();
				continue;
			}
			if (!pairedIndices.has(i)) {
				keepOriginal();
				continue;
			}
			if (shouldProtectBySignal(msg, text)) {
				keepOriginal();
				continue;
			}

			const refInfo = input.resolveToolResultRef(msg);
			if (!refInfo) {
				stats.missingRefCount++;
				keepOriginal();
				continue;
			}

			const meta = extractToolResultMeta(msg.toolName, text, msg.details);
			if (meta.legacyTruncatedJson) {
				stats.legacyTruncatedJsonCount++;
			}
			const placeholder = buildFoldPlaceholder(msg, refInfo, origMetrics, meta, input.role);
			const nextMetrics = measureTextMetrics(placeholder);
			if (nextMetrics.chars >= origMetrics.chars) {
				keepOriginal();
				continue;
			}

			out[i] = {
				...msg,
				content: [{ type: "text", text: placeholder }],
			};
			stats.foldedCount++;
			stats.transformedChars += nextMetrics.chars;
			stats.transformedUtf8Bytes += nextMetrics.utf8Bytes;
		}

		const budget = input.model
			? estimateRequestBudget(out, input.model, {
					foldedCount: stats.foldedCount,
					nonFoldableToolResults: stats.protectedCount,
					level: tier.level,
				})
			: undefined;
		return { messages: out, stats, ...(budget ? { budget } : {}) };
	};

	const tierFor = (level: "normal" | "pressure" | "tight") => {
		if (level === "pressure") {
			return {
				level,
				keepRecentToolTurns: Math.min(baseKeepRecentToolTurns, 1),
				keepRecentHistoryReads: Math.min(baseKeepRecentHistoryReads, 1),
				foldThresholdChars: Math.min(baseFoldThresholdChars, 400),
			};
		}
		if (level === "tight") {
			return {
				level,
				keepRecentToolTurns: 0,
				keepRecentHistoryReads: Math.min(baseKeepRecentHistoryReads, 1),
				foldThresholdChars: Math.min(baseFoldThresholdChars, 250),
			};
		}
		return {
			level,
			keepRecentToolTurns: baseKeepRecentToolTurns,
			keepRecentHistoryReads: baseKeepRecentHistoryReads,
			foldThresholdChars: baseFoldThresholdChars,
		};
	};

	return {
		name: "read-only-fold-v1",
		transform(input: ContextTransformInput): ContextTransformResult {
			if (input.pressureOverride === "tight") {
				return runPass(input, tierFor("tight"));
			}
			if (input.pressureOverride === "pressure") {
				const p = runPass(input, tierFor("pressure"));
				if (p.budget?.overBudget) {
					return runPass(input, tierFor("tight"));
				}
				return p;
			}

			const normal = runPass(input, tierFor("normal"));
			if (!normal.budget || !enabled || input.canRecall === false) {
				return normal;
			}
			if (normal.budget.estimatedInputTokens <= Math.floor(normal.budget.maxInputTokens * PRESSURE_TRIGGER_RATIO)) {
				return applyBoundedWorkerFileRetention(input, normal);
			}
			const pressure = runPass(input, tierFor("pressure"));
			if (!pressure.budget?.overBudget) {
				return pressure;
			}
			return runPass(input, tierFor("tight"));
		},
	};
}
