import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { AgentMessage } from "../engine/index.ts";
import type {
	ContextFoldPolicy,
	ContextStrategy,
	ContextTransformInput,
	ContextTransformResult,
	ContextTransformStats,
	TextMetrics,
	ToolResultRefInfo,
	ToolResultSourceMeta,
} from "./types.ts";

export type {
	ContextFoldPolicy,
	ContextStrategy,
	ContextTransformInput,
	ContextTransformResult,
	ContextTransformStats,
	TextMetrics,
	ToolResultRefInfo,
	ToolResultSourceMeta,
} from "./types.ts";

export const DEFAULT_KEEP_RECENT_TOOL_TURNS = 2;
export const DEFAULT_KEEP_RECENT_HISTORY_READS = 2;
export const DEFAULT_FOLD_THRESHOLD_CHARS = 1_200;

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
	// Secretary cannot call history_read on its own msg:<id>; omit unreachable msg ref on session_* snapshots.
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
export function createReadOnlyFoldStrategy(policy: ContextFoldPolicy = {}): ContextStrategy {
	const enabled = policy.enabled !== false;
	const keepRecentToolTurns = normalizeNonNegativeInt(policy.keepRecentToolTurns, DEFAULT_KEEP_RECENT_TOOL_TURNS);
	const keepRecentHistoryReads = normalizeNonNegativeInt(
		policy.keepRecentHistoryReads,
		DEFAULT_KEEP_RECENT_HISTORY_READS,
	);
	const foldThresholdChars = normalizeNonNegativeInt(policy.foldThresholdChars, DEFAULT_FOLD_THRESHOLD_CHARS);
	const eligibleSet = new Set(policy.eligibleTools ?? DEFAULT_FOLD_ELIGIBLE_TOOLS);

	return {
		name: "read-only-fold-v1",
		transform(input: ContextTransformInput): ContextTransformResult {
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
				for (const msg of src) {
					if (msg.role === "toolResult") {
						const m = measureTextMetrics(extractToolResultText(msg));
						stats.originalChars += m.chars;
						stats.transformedChars += m.chars;
						stats.originalUtf8Bytes += m.utf8Bytes;
						stats.transformedUtf8Bytes += m.utf8Bytes;
					}
				}
				return { messages: src.slice(), stats };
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
			if (keepRecentToolTurns > 0) {
				for (const group of turnGroups.slice(-keepRecentToolTurns)) {
					for (const idx of group) protectedIndices.add(idx);
				}
			}
			if (keepRecentHistoryReads > 0) {
				for (const idx of historyReadIndices.slice(-keepRecentHistoryReads)) {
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
				if (origMetrics.chars <= foldThresholdChars) {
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

			return { messages: out, stats };
		},
	};
}
