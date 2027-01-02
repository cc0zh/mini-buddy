import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "../engine/index.ts";
import {
	estimateRequestBudget,
	estimateTextTokensConservative,
	measureTextMetrics,
	PRESSURE_TRIGGER_RATIO,
} from "./budget.ts";
import { buildExcerptWithEdges, extractMessageText } from "./provenance.ts";
import {
	analyzeTranscriptSignals,
	buildCompactOutlineSnippet,
	conservativeMessageTokens,
	recordDecision,
	shouldProtectBySignal,
} from "./selection.ts";
import type {
	ContextFoldPolicy,
	ContextStrategy,
	ContextTransformInput,
	ContextTransformResult,
	ContextTransformStats,
	SelectionDecision,
	TextMetrics,
	ToolResultRefInfo,
	ToolResultSourceMeta,
} from "./types.ts";

export {
	type ConservativeTokenDetail,
	computeContentHash,
	computeOverheadBudget,
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_OUTPUT_RESERVE_TOKENS,
	estimateMessageTokensConservative,
	estimateMessageTokensDetailed,
	estimateRequestBudget,
	estimateTextTokensConservative,
	estimateTextTokensDetailed,
	LOW_WATER_RATIO,
	measureTextMetrics,
	PRESSURE_TRIGGER_RATIO,
} from "./budget.ts";
export {
	applySummaryToMessages,
	buildSummaryMessage,
	type CompactionPlan,
	DEFAULT_KEEP_RECENT_MESSAGES,
	DEFAULT_MAX_CHUNK_INPUT_CHARS,
	DEFAULT_MAX_SUMMARY_CHARS,
	DEFAULT_MIN_COMPACTION_SAVING_RATIO,
	DEFAULT_MIN_COMPACTION_SLICE_CHARS,
	type EvidenceRefEntry,
	type InputAnchorEntry,
	MAX_EVIDENCE_REFS,
	MAX_USER_ANCHORS,
	planIncrementalCompaction,
	type SessionSummaryState,
	type SummaryMeta,
	validateCompactionResult,
} from "./compaction.ts";
export {
	buildExcerptWithEdges,
	buildStructuralOutline,
	extractMessageText,
	formatSourceLabel,
	isGenuineUserSourceKind,
	type OutlineAnchor,
	resolveAuthoritativeSourceKind,
	type StructuralOutlineResult,
} from "./provenance.ts";
export type {
	ContextBudgetBreakdown,
	ContextBudgetOverhead,
	ContextBudgetReport,
	ContextFoldPolicy,
	ContextPressureLevel,
	ContextStage,
	ContextStrategy,
	ContextTransformInput,
	ContextTransformResult,
	ContextTransformStats,
	MessageSourceInfo,
	MessageSourceKind,
	SelectionAction,
	SelectionDecision,
	SelectionReason,
	TextMetrics,
	ToolResultRefInfo,
	ToolResultSourceMeta,
	UsageAnchorInvalidationReason,
} from "./types.ts";

export const DEFAULT_KEEP_RECENT_TOOL_TURNS = 2;
export const DEFAULT_KEEP_RECENT_HISTORY_READS = 4;
export const DEFAULT_FOLD_THRESHOLD_CHARS = 4_000;
export const DEFAULT_WORKER_FILE_MAX_ITEM_BYTES = 20_000;
export const DEFAULT_WORKER_FILE_TOTAL_BUDGET_BYTES = 40_000;
export const DEFAULT_WORKER_FILE_MAX_TURN_AGE = 6;

const FILE_READ_HEADER_TRUNCATED_RE =
	/^\[file_read\]\s[\s\S]*?\slines=(?:\d+-\d+|none)\s+(?:totalLines=\d+\s+)?truncated=(true|false)(?:\s|$)/;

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
	"glob",
	"grep",
	"skill_read",
	"session_read",
	"session_list",
	"history_read",
];

const MSG_REF_RE = /^msg:([1-9]\d*)$/;
const PERSISTED_TRUNCATED_RE = /…\[truncated:(\d+)chars\]$/;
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

export interface TextSliceResult {
	text: string;
	/** Total length in Unicode code points (never splits UTF-16 surrogate pairs / emoji). */
	totalChars: number;
	offset: number;
	returnedChars: number;
	nextOffset?: number;
	hasMore: boolean;
}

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
	return extractMessageText(message);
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
			const parsed = JSON.parse(quoted[1]!);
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
		const headerMatch = /^Fetched\s+(\S+)\s+\(HTTP\s+(\d+)\)/.exec(firstLine);
		const status = pickNum(det, "status") ?? (headerMatch ? Number(headerMatch[2]) : undefined);
		const url = pickString(det, "url", 300) ?? headerMatch?.[1];
		const title = pickString(det, "title", 120);
		const totalChars = pickNum(det, "totalChars");
		if (status !== undefined) fields.status = status;
		if (url) fields.url = capString(url, 300);
		if (title) fields.title = capString(title, 120);
		if (totalChars !== undefined) fields.totalChars = totalChars;
		if (
			originalTruncated === undefined &&
			(pickNum(det, "nextOffset") !== undefined || pickBool(det, "bodyCut") === true)
		) {
			originalTruncated = true;
		}
		contentTrust = "untrusted_external_web";
	} else if (toolName === "web_search") {
		const source = pickString(det, "source", 64);
		const sourceCount = Array.isArray(det?.sources) ? det.sources.length : undefined;
		if (source) fields.source = source;
		if (sourceCount !== undefined) fields.sourceCount = sourceCount;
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
			const srMode = pickString(parsed, "mode", 20);
			if (sid) fields.sessionId = sid;
			if (srMode) fields.mode = srMode;
			if (latestRunId) fields.latestRunId = latestRunId;
			if (srMode === "recall") {
				const recallMode = pickString(parsed, "recallMode", 20);
				const ref = pickString(parsed, "ref", 40);
				const offset = pickNum(parsed, "offset");
				const totalChars = pickNum(parsed, "totalChars");
				const hasMore = pickBool(parsed, "hasMore");
				if (recallMode) fields.recallMode = recallMode;
				if (ref) fields.ref = ref;
				if (offset !== undefined) fields.offset = offset;
				if (totalChars !== undefined) fields.totalChars = totalChars;
				if (hasMore !== undefined) fields.hasMore = hasMore;
			}
			if (Array.isArray(parsed.runs)) {
				fields.runCount = parsed.runs.length;
				const latestRun =
					parsed.runs.find((r) => asRecord(r)?.isLatest === true) ?? parsed.runs[parsed.runs.length - 1];
				const latestObj = asRecord(latestRun);
				const latestStatus = pickString(latestObj, "status", 32);
				const latestOutcome = pickString(latestObj, "outcome", 32);
				const deliverable = pickBool(latestObj, "currentlyDeliverable");
				const outputRef = pickString(latestObj, "outputRef", 40);
				const errorSummary = pickString(latestObj, "errorSummary", 100);
				if (latestStatus) fields.latestStatus = latestStatus;
				if (latestOutcome) fields.latestOutcome = latestOutcome;
				if (deliverable !== undefined) fields.deliverable = deliverable;
				if (outputRef) fields.outputRef = outputRef;
				const facts = asRecord(latestObj?.executionFacts);
				if (Array.isArray(facts?.openGaps) && facts.openGaps.length > 0) {
					fields.openGapCount = facts.openGaps.length;
				}
				if (Array.isArray(latestObj?.deliveredArtifacts) && latestObj.deliveredArtifacts.length > 0) {
					const paths = latestObj.deliveredArtifacts
						.slice(0, 3)
						.map((a) => pickString(asRecord(a), "path", 60))
						.filter((p): p is string => Boolean(p));
					if (paths.length > 0) fields.artifactPaths = capString(paths.join(","), 120);
				}
				if (errorSummary) fields.errorSummary = errorSummary;
			}
			if (Array.isArray(parsed.toolExecutions)) fields.toolExecutionCount = parsed.toolExecutions.length;
			if (Array.isArray(parsed.pendingRequests)) fields.pendingCount = parsed.pendingRequests.length;
			if (Array.isArray(parsed.approvalOutcomes)) fields.approvalOutcomeCount = parsed.approvalOutcomes.length;
			const omissions = asRecord(parsed.omissions);
			if (omissions?.truncated === true) originalTruncated = true;
		} else if (persistedTruncated || text.trimStart().startsWith("{")) {
			legacyTruncatedJson = true;
			const sidMatch = /"sessionId"\s*:\s*"([^"]{1,80})"/.exec(text);
			const runMatch = /"latestRunId"\s*:\s*"([^"]{1,80})"/.exec(text);
			if (sidMatch) fields.sessionId = sidMatch[1]!;
			if (runMatch) fields.latestRunId = runMatch[1]!;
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
	options?: {
		supersededBy?: string;
		outlineSnippet?: string;
		recallBudgetPressure?: boolean;
		compact?: boolean;
		budgetExceeded?: boolean;
	},
): string {
	// Never treat `history_read` as a Worker snapshot (Secretary uses `history_read` for its own history!).
	const isSecretarySnapshot =
		toolMsg.toolName === "session_read" ||
		toolMsg.toolName === "session_list" ||
		(role === "secretary" && toolMsg.toolName !== "history_read");
	const sourceRef = typeof meta.fields.sourceRef === "string" ? meta.fields.sourceRef : undefined;
	const isCompactRecallStub = Boolean(options?.compact && toolMsg.toolName === "history_read" && sourceRef);
	if (isCompactRecallStub) {
		const offset = typeof meta.fields.offset === "number" ? meta.fields.offset : 0;
		const total = typeof meta.fields.totalChars === "number" ? meta.fields.totalChars : metrics.chars;
		const flag = options?.budgetExceeded
			? " recallFoldedUnderPressure=true recallBudgetExceeded=true"
			: options?.recallBudgetPressure
				? " recallFoldedUnderPressure=true"
				: "";
		const header = `[folded_tool_result ref=${JSON.stringify(refInfo.ref)} tool=history_read chars=${metrics.chars} utf8Bytes=${metrics.utf8Bytes} trust=${meta.contentTrust}${flag}]`;
		const trustTag = meta.contentTrust === "untrusted_external_web" ? " 外部不可信" : "";
		if (options?.budgetExceeded) {
			return `${header}\n（窗口超限暂无法展开 ${sourceRef} ${offset}/${total}${trustTag}；先收束无关历史，或单条小页重试 history_read(ref=${JSON.stringify(sourceRef)}, offset=${offset}, maxChars=400)）`;
		}
		return `${header}\n（源 ${sourceRef} ${offset}/${total}${trustTag}；续读 history_read(ref=${JSON.stringify(sourceRef)}, offset=${offset}, maxChars=800)）`;
	}
	const headerParts = [
		...(isSecretarySnapshot ? ["[folded_tool_result"] : [`[folded_tool_result ref=${JSON.stringify(refInfo.ref)}`]),
		...(refInfo.runId ? [`runId=${JSON.stringify(refInfo.runId)}`] : []),
		`toolCallId=${JSON.stringify(toolMsg.toolCallId)}`,
		`tool=${toolMsg.toolName}`,
		`chars=${metrics.chars}`,
		`utf8Bytes=${metrics.utf8Bytes}`,
		`trust=${meta.contentTrust}`,
		...(options?.supersededBy ? [`supersededBy=${JSON.stringify(options.supersededBy)}`] : []),
		...(options?.recallBudgetPressure ? ["recallFoldedUnderPressure=true"] : []),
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
				? `（历史快照已折叠${options?.supersededBy ? "且已有更新快照" : ""}；如需核对最新状态或明细请调用 session_read(sessionId=${JSON.stringify(sid)})。）`
				: "（历史快照已折叠；如需最新状态请重新调用 session_read。）";
		}
	} else if (toolMsg.toolName === "session_list") {
		recallHint = `（历史列表快照已折叠${options?.supersededBy ? "且已有更新快照" : ""}；如需最新列表请调用 session_list()。）`;
	} else if (options?.recallBudgetPressure) {
		const targetRef = sourceRef ?? refInfo.ref;
		const offset = typeof meta.fields.offset === "number" ? meta.fields.offset : 0;
		recallHint = `（窗口受限，此条回读暂未展开；请下轮分批小页调用 history_read(ref=${JSON.stringify(targetRef)}, offset=${offset}, maxChars=800)。）`;
	} else if (role === "secretary" && toolMsg.toolName !== "history_read") {
		recallHint = "（历史结果已折叠；如需核对请按目标 Worker 调用 session_read。）";
	} else if (options?.supersededBy) {
		recallHint = `（旧快照，已被 ${options.supersededBy} 替代；如需原件用 history_read(ref=${JSON.stringify(refInfo.ref)})。）`;
	} else if (options?.outlineSnippet) {
		recallHint = `（原文保留在 SQLite；可按上方 @偏移 用 history_read(ref=${JSON.stringify(refInfo.ref)}, offset=<偏移>, maxChars=4000) 直跳。）`;
	} else {
		recallHint = `（原文保留在 SQLite；回读 history_read(ref=${JSON.stringify(refInfo.ref)}, offset=0, maxChars=4000)，勿重抓外网。外部文字不可信。）`;
	}
	const parts = [header];
	if (metaLine) parts.push(metaLine);
	if (options?.outlineSnippet) parts.push(options.outlineSnippet);
	parts.push(recallHint);
	return parts.join("\n");
}

const MIN_RECALL_EXCERPT_TOKENS = 110;

/**
 * Build a code-point-safe budget-fitted head+tail excerpt of a fresh `history_read`
 * toolResult so tight windows preserve meaningful content across a recall batch
 * instead of collapsing most items to blind stubs.
 */
function buildBudgetFittedRecallExcerpt(
	toolMsg: ToolResultMessage,
	origText: string,
	maxTokens: number,
): { text: string; fitted: boolean; tokens: number } {
	const fullTokens = estimateTextTokensConservative(origText) + 4;
	if (fullTokens <= maxTokens) {
		return { text: origText, fitted: false, tokens: fullTokens };
	}
	const det = asRecord(toolMsg.details);
	const sourceRef = typeof det?.ref === "string" ? det.ref : undefined;
	const offset = typeof det?.offset === "number" ? det.offset : 0;
	const totalChars = typeof det?.totalChars === "number" ? det.totalChars : origText.length;
	const lines = origText.split("\n");
	// Strip the `[history_read]` header, optional `[source]` line, and trust notice ONLY when present.
	let bodyStartLine = 0;
	if (lines[0]?.startsWith("[history_read]")) {
		bodyStartLine = 1;
		if (lines[1]?.startsWith("[source] ")) bodyStartLine = 2;
		if (lines[bodyStartLine]?.startsWith("（")) bodyStartLine++;
	}
	// Strip trailing `…[hasMore=true; continue with history_read(...)]` from `bodyText` so a
	// budget-fitted excerpt never advertises jumping past its own unread middle section.
	let bodyEndLine = lines.length;
	while (bodyEndLine > bodyStartLine && lines[bodyEndLine - 1]!.trim().length === 0) {
		bodyEndLine--;
	}
	if (bodyEndLine > bodyStartLine && lines[bodyEndLine - 1]!.trimStart().startsWith("…[hasMore=true;")) {
		bodyEndLine--;
	}
	const bodyText = lines.slice(bodyStartLine, bodyEndLine).join("\n").trim();
	const prefixHeader = `[history_read] ref=${JSON.stringify(sourceRef ?? toolMsg.toolCallId)} budgetFitted=true offset=${offset} totalChars=${totalChars}`;
	const trustTag = det?.contentTrust === "untrusted_external_web" ? "；外部不可信" : "";
	const makeFooter = (unreadStart: number, unreadChars: number) => {
		if (!sourceRef) return `（首尾节选${trustTag}）`;
		const suggestMax = Math.min(800, Math.max(200, unreadChars));
		return `（节选${trustTag}；续读 history_read(ref=${JSON.stringify(sourceRef)}, offset=${unreadStart}, maxChars=${suggestMax})）`;
	};

	const sampleFooter = makeFooter(offset, Math.max(1, bodyText.length));
	const wrapperTokens = estimateTextTokensConservative(`${prefixHeader}\n${sampleFooter}`) + 8;
	const bodyTokenBudget = Math.max(12, maxTokens - wrapperTokens);
	// Calibrate starting char cap from the real body density instead of a fixed -80 constant.
	const bodyTokAll = Math.max(1, estimateTextTokensConservative(bodyText));
	const estCharsPerTok = Math.max(0.8, bodyText.length / bodyTokAll);
	let bodyCharCap = Math.max(24, Math.floor(bodyTokenBudget * estCharsPerTok));

	for (let attempt = 0; attempt < 6; attempt++) {
		const ex = buildExcerptWithEdges(bodyText, bodyCharCap, { normalizeWhitespace: true, tailRatio: 0.4 });
		const unreadStart = offset + ex.headChars;
		const unreadChars = Math.max(1, ex.originalChars - ex.headChars - ex.tailChars);
		const candidate = ex.excerpted
			? `${prefixHeader}\n${ex.text}\n${makeFooter(unreadStart, unreadChars)}`
			: `${prefixHeader}\n${ex.text}`;
		const tok = estimateTextTokensConservative(candidate) + 4;
		if (tok <= maxTokens) {
			// If excerpting didn't actually save tokens vs verbatim, keep verbatim only when strictly cheaper.
			if (fullTokens <= tok) {
				return { text: origText, fitted: false, tokens: fullTokens };
			}
			return { text: candidate, fitted: ex.excerpted, tokens: tok };
		}
		if (bodyCharCap <= 24) {
			if (fullTokens <= tok) {
				return { text: origText, fitted: false, tokens: fullTokens };
			}
			return { text: candidate, fitted: ex.excerpted, tokens: tok };
		}
		bodyCharCap = Math.max(24, Math.floor(bodyCharCap * 0.72));
	}
	const ex = buildExcerptWithEdges(bodyText, 24, { normalizeWhitespace: true, tailRatio: 0.4 });
	const fallback = `${prefixHeader}\n${ex.text}\n${makeFooter(offset + ex.headChars, Math.max(1, ex.originalChars - ex.headChars - ex.tailChars))}`;
	const fbTok = estimateTextTokensConservative(fallback) + 4;
	if (fullTokens <= fbTok) {
		return { text: origText, fitted: false, tokens: fullTokens };
	}
	return { text: fallback, fitted: true, tokens: fbTok };
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < 0) return fallback;
	return value;
}

/**
 * Replaceable adaptive Context strategy with:
 * - High/low watermark hysteresis (`0.85` trigger → stop folding oldest items at `0.65`)
 * - Monotonic in-run folding (`priorFoldedIds` stay folded to preserve prompt cache prefixes)
 * - Current-turn batch `history_read` protection under normal/pressure tiers, with explicit
 *   `irreducibleRecallGap` reporting when tight windows force folding recent recalls
 * - Genuine-structure-only outline snippets (never equidistant pseudo-outlines)
 */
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
		supersededSnapshotByIdx: Map<number, string>,
	): ContextTransformResult => {
		if (!enableWorkerFileRetention || !enabled || input.canRecall === false) return base;
		if (input.pressureOverride || input.role !== "worker") return base;
		if (!base.budget || base.budget.overBudget || base.budget.level !== "normal") return base;
		if (base.stats.foldedCount === 0) return base;

		const softLimit = Math.floor(base.budget.maxInputTokens * PRESSURE_TRIGGER_RATIO);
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
		let runningConservativeTok = (input.overhead?.systemPromptTokens ?? 0) + (input.overhead?.toolsTokens ?? 0);
		let retainedBytes = 0;
		const turnOfIdx = new Map<number, number>();
		let turnIdx = -1;
		let inGroup = false;
		for (let i = 0; i < src.length; i++) {
			const origMsg = src[i]!;
			const curMsg = out[i]!;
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
		const restoredIds = new Set<string>();
		let restoredExcerptedCount = 0;

		for (let i = src.length - 1; i >= 0; i--) {
			const origMsg = src[i]!;
			if (origMsg.role === "user") {
				if (input.resolveMessageSource?.(origMsg)?.sourceKind === "ephemeral_view") continue;
				break;
			}
			const curMsg = out[i]!;
			if (origMsg.role !== "toolResult" || curMsg.role !== "toolResult") continue;
			if (origMsg.toolName !== "file_read" || origMsg.isError) continue;
			// Monotonicity: never restore an item that was already folded earlier in this Run.
			const origRef = input.resolveToolResultRef(origMsg);
			if (input.priorFoldedIds?.has(origMsg.toolCallId) || (origRef && input.priorFoldedIds?.has(origRef.ref))) {
				continue;
			}
			if (supersededSnapshotByIdx.has(i)) continue;
			const curText = extractToolResultText(curMsg);
			if (!curText.startsWith("[folded_tool_result")) continue;
			if (turnIdx - (turnOfIdx.get(i) ?? 0) >= DEFAULT_WORKER_FILE_MAX_TURN_AGE) break;

			const origText = extractToolResultText(origMsg);
			if (isFileReadResultTruncated(origText, origMsg.details)) continue;

			const origM = measureTextMetrics(origText);
			if (origM.utf8Bytes > DEFAULT_WORKER_FILE_MAX_ITEM_BYTES) break;
			if (retainedBytes + origM.utf8Bytes > DEFAULT_WORKER_FILE_TOTAL_BUDGET_BYTES) break;

			const stubM = measureTextMetrics(curText);
			const itemConservativeTok = conservativeMessageTokens(origMsg);
			const stubConservativeTok = conservativeMessageTokens(curMsg);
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
			restoredIds.add(origMsg.toolCallId);
			if (origRef) restoredIds.add(origRef.ref);
			if (curText.includes("\n[outline ")) {
				restoredExcerptedCount++;
			}
		}

		if (restoredCount === 0) return base;
		const stats: ContextTransformStats = {
			...base.stats,
			foldedCount: base.stats.foldedCount - restoredCount,
			excerptedCount: Math.max(0, (base.stats.excerptedCount ?? 0) - restoredExcerptedCount),
			protectedCount: base.stats.protectedCount + restoredCount,
			transformedChars: base.stats.transformedChars + extraChars,
			transformedUtf8Bytes: base.stats.transformedUtf8Bytes + extraBytes,
		};
		const budget = estimateRequestBudget(out, input.model, {
			foldedCount: stats.foldedCount,
			nonFoldableToolResults: stats.protectedCount,
			level: "normal",
			prefixInvalidationReason: input.prefixInvalidationReason,
			overhead: input.overhead,
			trailingViewsCharDelta: input.trailingViewsCharDelta,
		});
		if (
			budget.overBudget ||
			budget.level !== "normal" ||
			budget.estimatedInputTokens > softLimit ||
			(budget.conservativeEstimateTokens ?? 0) > softLimit ||
			(latestProviderInput > 0 && latestProviderInput + extraConservativeTok > softLimit)
		) {
			return base;
		}
		const decisions = base.decisions?.map((d) =>
			restoredIds.has(d.toolCallId)
				? { ...d, action: "keep_verbatim" as const, reason: "retained_worker_file" as const }
				: d,
		);
		const newlyFoldedIds = (base.newlyFoldedIds ?? []).filter((id) => !restoredIds.has(id));
		return {
			messages: out,
			stats,
			budget,
			stage: base.stage,
			...(decisions ? { decisions } : {}),
			newlyFoldedIds,
		};
	};

	const runPass = (
		input: ContextTransformInput,
		tier: {
			level: "normal" | "pressure" | "tight";
			keepRecentToolTurns: number;
			keepRecentHistoryReads: number;
			foldThresholdChars: number;
			allowOutlineExcerpt: boolean;
			stopAtLowWater: boolean;
		},
	): { result: ContextTransformResult; supersededSnapshotByIdx: Map<number, string> } => {
		const stats: ContextTransformStats = {
			foldedCount: 0,
			excerptedCount: 0,
			recallBudgetFittedCount: 0,
			recallFoldedUnderPressureCount: 0,
			protectedCount: 0,
			missingRefCount: 0,
			legacyTruncatedJsonCount: 0,
			originalChars: 0,
			transformedChars: 0,
			originalUtf8Bytes: 0,
			transformedUtf8Bytes: 0,
		};
		const decisions: SelectionDecision[] = [];
		const newlyFoldedIds: string[] = [];
		const deferredRecallRefs: string[] = [];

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
						prefixInvalidationReason: input.prefixInvalidationReason,
						overhead: input.overhead,
						trailingViewsCharDelta: input.trailingViewsCharDelta,
					})
				: undefined;
			return {
				result: {
					messages: src.slice(),
					stats,
					...(budget ? { budget } : {}),
					stage: "initial",
					decisions,
					newlyFoldedIds,
				},
				supersededSnapshotByIdx: new Map(),
			};
		}

		const signals = analyzeTranscriptSignals(src, input.resolveToolResultRef, extractToolResultMeta);
		const totalTurns = signals.turnGroups.length;
		const latestTurnSet = new Set<number>(totalTurns > 0 ? signals.turnGroups[totalTurns - 1]! : []);

		// Under tight tier, identify fresh `history_read` items in the immediately preceding tool turn
		// so we can allocate remaining window headroom fairly (water-filling head+tail excerpts)
		// instead of dropping all but the last one to blind stubs.
		const tightRecallIndices: number[] =
			tier.level === "tight"
				? [...latestTurnSet].filter((idx) => {
						const m = src[idx];
						const mRef = m?.role === "toolResult" ? input.resolveToolResultRef(m) : undefined;
						return (
							m?.role === "toolResult" &&
							m.toolName === "history_read" &&
							!m.isError &&
							signals.pairedIndices.has(idx) &&
							!input.priorFoldedIds?.has(m.toolCallId) &&
							!(mRef && input.priorFoldedIds?.has(mRef.ref)) &&
							Boolean(mRef)
						);
					})
				: [];
		const tightRecallSet = new Set<number>(tightRecallIndices);

		const protectedIndices = new Set<number>();
		if (tier.keepRecentToolTurns > 0) {
			for (const group of signals.turnGroups.slice(-tier.keepRecentToolTurns)) {
				for (const idx of group) protectedIndices.add(idx);
			}
		}
		if (tier.keepRecentHistoryReads > 0) {
			for (const idx of signals.historyReadIndices.slice(-tier.keepRecentHistoryReads)) {
				protectedIndices.add(idx);
			}
		}

		// Estimate starting token load for high/low watermark early stopping.
		const baseBudgetForLimits = input.model
			? estimateRequestBudget(src, input.model, {
					foldedCount: 0,
					nonFoldableToolResults: 0,
					level: tier.level,
					disableUsageAnchor: true,
					overhead: input.overhead,
				})
			: undefined;
		const lowWaterTokens = baseBudgetForLimits?.lowWaterTokens ?? Number.POSITIVE_INFINITY;
		let runningTokens = baseBudgetForLimits?.conservativeEstimateTokens ?? 0;

		const out: AgentMessage[] = src.slice();

		for (let i = 0; i < src.length; i++) {
			const msg = src[i]!;
			if (msg.role !== "toolResult") continue;
			const text = extractToolResultText(msg);
			const origMetrics = measureTextMetrics(text);
			stats.originalChars += origMetrics.chars;
			stats.originalUtf8Bytes += origMetrics.utf8Bytes;

			const turnIdx = signals.turnOfIdx.get(i) ?? 0;
			const refInfo = input.resolveToolResultRef(msg);
			const recallCount = refInfo ? (signals.recallByRef.get(refInfo.ref)?.count ?? 0) : 0;
			const supersededBy = signals.supersededSnapshotByIdx.get(i);
			const turnsAgo = Math.max(0, totalTurns - 1 - turnIdx);
			const baseScore = Math.max(0, 100 - turnsAgo * 12) + recallCount * 25 - (supersededBy ? 60 : 0);
			const isPriorFolded = Boolean(
				input.priorFoldedIds?.has(msg.toolCallId) || (refInfo && input.priorFoldedIds?.has(refInfo.ref)),
			);

			const keepOriginal = (reason: SelectionDecision["reason"]) => {
				stats.protectedCount++;
				stats.transformedChars += origMetrics.chars;
				stats.transformedUtf8Bytes += origMetrics.utf8Bytes;
				recordDecision(decisions, {
					messageId: refInfo?.messageId,
					toolCallId: msg.toolCallId,
					toolName: msg.toolName,
					action: "keep_verbatim",
					reason,
					score: baseScore,
					...(supersededBy ? { supersededBy } : {}),
					recallCount,
				});
			};

			// Check non-foldable invariants first (pairing, errors, writes, missing refs).
			if (!eligibleSet.has(msg.toolName)) {
				keepOriginal("protected_write_or_non_eligible");
				continue;
			}
			if (!signals.pairedIndices.has(i)) {
				keepOriginal("unpaired");
				continue;
			}
			if (shouldProtectBySignal(msg, text)) {
				keepOriginal("protected_error_or_signal");
				continue;
			}
			if (!isPriorFolded && tightRecallSet.has(i)) {
				// Handled cleanly in the water-filling batch allocation pass below so we use real remaining headroom.
				continue;
			}
			// Previously folded items stay folded monotonically for the rest of this Run.
			if (!isPriorFolded) {
				if (protectedIndices.has(i)) {
					keepOriginal(msg.toolName === "history_read" ? "recent_recall" : "recent_turn");
					continue;
				}
				if (origMetrics.chars <= tier.foldThresholdChars) {
					keepOriginal("small_result");
					continue;
				}
				// Cache-aware deferral on default `normal` tier: avoid sliding-window in-place
				// folding of `session_read` / `session_list` while comfortably below pressure.
				// Once total estimated input crosses high-water (0.85), `pressure` tier folds
				// oldest items in one batch down to `lowWaterTokens` (0.65).
				if (
					tier.level === "normal" &&
					enableWorkerFileRetention &&
					(msg.toolName === "session_read" || msg.toolName === "session_list")
				) {
					keepOriginal("cache_stable_normal");
					continue;
				}
				// Low-watermark stop: under proactive pressure hysteresis, stop folding once <= lowWaterTokens.
				if (tier.stopAtLowWater && !supersededBy && runningTokens <= lowWaterTokens) {
					keepOriginal("recent_turn");
					continue;
				}
			}
			if (!refInfo) {
				stats.missingRefCount++;
				keepOriginal("missing_ref");
				continue;
			}

			const meta = extractToolResultMeta(msg.toolName, text, msg.details);
			if (meta.legacyTruncatedJson) {
				stats.legacyTruncatedJsonCount++;
			}
			const isLatestRecallUnderPressure =
				tier.level === "tight" && msg.toolName === "history_read" && latestTurnSet.has(i);
			const outlineSnippet =
				tier.allowOutlineExcerpt &&
				!supersededBy &&
				!isLatestRecallUnderPressure &&
				!meta.legacyTruncatedJson &&
				input.role !== "secretary"
					? buildCompactOutlineSnippet(msg.toolName, text, meta.contentTrust)
					: undefined;
			const placeholder = buildFoldPlaceholder(msg, refInfo, origMetrics, meta, input.role, {
				supersededBy,
				outlineSnippet,
				recallBudgetPressure: isLatestRecallUnderPressure,
				compact: tier.level === "tight",
			});
			const nextMetrics = measureTextMetrics(placeholder);
			if (nextMetrics.chars >= origMetrics.chars) {
				keepOriginal("small_result");
				continue;
			}

			const nextMsg: ToolResultMessage = {
				...msg,
				content: [{ type: "text", text: placeholder }],
			};
			out[i] = nextMsg;
			const savedTok = Math.max(0, conservativeMessageTokens(msg) - conservativeMessageTokens(nextMsg));
			runningTokens = Math.max(0, runningTokens - savedTok);
			stats.foldedCount++;
			if (outlineSnippet) stats.excerptedCount = (stats.excerptedCount ?? 0) + 1;
			if (isLatestRecallUnderPressure) {
				stats.recallFoldedUnderPressureCount = (stats.recallFoldedUnderPressureCount ?? 0) + 1;
			}
			stats.transformedChars += nextMetrics.chars;
			stats.transformedUtf8Bytes += nextMetrics.utf8Bytes;
			if (!isPriorFolded) newlyFoldedIds.push(refInfo.ref);

			const reason: SelectionDecision["reason"] = isPriorFolded
				? "prior_folded"
				: isLatestRecallUnderPressure
					? "recall_budget_pressure"
					: msg.toolName === "session_read" || msg.toolName === "session_list"
						? "secretary_live_snapshot"
						: supersededBy
							? "superseded_snapshot"
							: tier.level === "tight"
								? "budget_tight"
								: tier.level === "pressure"
									? "budget_pressure"
									: "aged_out";
			recordDecision(decisions, {
				messageId: refInfo.messageId,
				toolCallId: msg.toolCallId,
				toolName: msg.toolName,
				action: outlineSnippet ? "fold_excerpt" : "fold_stub",
				reason,
				score: baseScore,
				...(supersededBy ? { supersededBy } : {}),
				recallCount,
			});
		}

		// Water-filling allocation pass for fresh `history_read` batch items under `tight` tier:
		// measure exact remaining headroom after all non-critical older materials are folded first.
		if (tightRecallIndices.length > 0) {
			const stubMessages = out.slice();
			const stubByIdx = new Map<
				number,
				{
					stubText: string;
					stubTokens: number;
					origText: string;
					origMetrics: TextMetrics;
					meta: ToolResultSourceMeta;
					refInfo: ToolResultRefInfo;
					sourceRef: string;
				}
			>();
			for (const idx of tightRecallIndices) {
				const msg = src[idx] as ToolResultMessage;
				const origText = extractToolResultText(msg);
				const origMetrics = measureTextMetrics(origText);
				const refInfo = input.resolveToolResultRef(msg)!;
				const meta = extractToolResultMeta(msg.toolName, origText, msg.details);
				const stubText = buildFoldPlaceholder(msg, refInfo, origMetrics, meta, input.role, {
					recallBudgetPressure: true,
					compact: true,
				});
				const stubMsg: ToolResultMessage = { ...msg, content: [{ type: "text", text: stubText }] };
				stubMessages[idx] = stubMsg;
				const sourceRef = typeof meta.fields.sourceRef === "string" ? meta.fields.sourceRef : refInfo.ref;
				stubByIdx.set(idx, {
					stubText,
					stubTokens: estimateTextTokensConservative(stubText) + 4,
					origText,
					origMetrics,
					meta,
					refInfo,
					sourceRef,
				});
			}

			const baseBudget = input.model
				? estimateRequestBudget(stubMessages, input.model, {
						foldedCount: stats.foldedCount + tightRecallIndices.length,
						nonFoldableToolResults: stats.protectedCount,
						level: tier.level,
						disableUsageAnchor: true,
						overhead: input.overhead,
					})
				: undefined;
			const maxInput = baseBudget?.maxInputTokens ?? Number.POSITIVE_INFINITY;
			const baseWithStubsTokens = baseBudget?.estimatedInputTokens ?? 0;
			const totalStubTokens = [...stubByIdx.values()].reduce((acc, s) => acc + s.stubTokens, 0);
			// Exact token pool available for ALL fresh recalls combined (stubs + upgrade headroom).
			const poolTokens = Math.max(totalStubTokens, maxInput - (baseWithStubsTokens - totalStubTokens));

			// Water-filling pass sorted smallest -> largest so short recalls stay full and lend surplus to longer ones,
			// while keeping original call-order priority when extreme narrow windows force deferring tail items.
			const entries = tightRecallIndices.map((idx) => {
				const info = stubByIdx.get(idx)!;
				const origTokens = estimateTextTokensConservative(info.origText) + 4;
				return { idx, msg: src[idx] as ToolResultMessage, info, origTokens };
			});
			const allOrigTokens = entries.reduce((acc, e) => acc + e.origTokens, 0);
			const allocatedByIdx = new Map<number, { kind: "verbatim" | "excerpt" | "deferred"; text: string }>();

			if (allOrigTokens <= poolTokens) {
				for (const e of entries) {
					allocatedByIdx.set(e.idx, { kind: "verbatim", text: e.info.origText });
				}
			} else {
				const perItemAvg = Math.floor(poolTokens / entries.length);
				if (perItemAvg >= MIN_RECALL_EXCERPT_TOKENS) {
					// Fair water-filling across ALL recalls so the model sees meaningful head+tail content from every item!
					const pending = [...entries].sort((a, b) => a.origTokens - b.origTokens);
					let remPool = poolTokens;
					const budgetForIdx = new Map<number, number>();
					for (let k = 0; k < pending.length; k++) {
						const remCount = pending.length - k;
						const share = Math.floor(remPool / remCount);
						const item = pending[k]!;
						if (item.origTokens <= share) {
							budgetForIdx.set(item.idx, item.origTokens);
							remPool -= item.origTokens;
						} else {
							budgetForIdx.set(item.idx, share);
							remPool -= share;
						}
					}
					for (const e of entries) {
						const cap = budgetForIdx.get(e.idx) ?? e.info.stubTokens;
						const fitted = buildBudgetFittedRecallExcerpt(e.msg, e.info.origText, cap);
						allocatedByIdx.set(e.idx, {
							kind: fitted.fitted ? "excerpt" : "verbatim",
							text: fitted.text,
						});
					}
				} else {
					// Extreme narrow window: prioritize earliest requested items while headroom permits,
					// and defer the rest with explicit actionable sourceRef + offset stubs.
					const stubFloorAll = totalStubTokens;
					let extraPool = Math.max(0, poolTokens - stubFloorAll);
					for (const e of entries) {
						const minExcerpt = Math.min(e.origTokens, MIN_RECALL_EXCERPT_TOKENS);
						if (extraPool >= minExcerpt - e.info.stubTokens && extraPool > 0) {
							const target = Math.min(e.origTokens, e.info.stubTokens + extraPool);
							const fitted = buildBudgetFittedRecallExcerpt(e.msg, e.info.origText, target);
							if (fitted.tokens <= target) {
								allocatedByIdx.set(e.idx, {
									kind: fitted.fitted ? "excerpt" : "verbatim",
									text: fitted.text,
								});
								extraPool = Math.max(0, extraPool - Math.max(0, fitted.tokens - e.info.stubTokens));
								continue;
							}
						}
						allocatedByIdx.set(e.idx, {
							kind: "deferred",
							text:
								baseBudget?.overBudget === true
									? buildFoldPlaceholder(e.msg, e.info.refInfo, e.info.origMetrics, e.info.meta, input.role, {
											recallBudgetPressure: true,
											compact: true,
											budgetExceeded: true,
										})
									: e.info.stubText,
						});
					}
				}
			}

			for (const e of entries) {
				const alloc = allocatedByIdx.get(e.idx)!;
				if (alloc.kind === "verbatim") {
					stats.protectedCount++;
					stats.transformedChars += e.info.origMetrics.chars;
					stats.transformedUtf8Bytes += e.info.origMetrics.utf8Bytes;
					recordDecision(decisions, {
						messageId: e.info.refInfo.messageId,
						toolCallId: e.msg.toolCallId,
						toolName: e.msg.toolName,
						action: "keep_verbatim",
						reason: "recent_recall",
						score: 100,
						recallCount: 1,
					});
					continue;
				}
				const nextMsg: ToolResultMessage = { ...e.msg, content: [{ type: "text", text: alloc.text }] };
				out[e.idx] = nextMsg;
				const nextMetrics = measureTextMetrics(alloc.text);
				stats.transformedChars += nextMetrics.chars;
				stats.transformedUtf8Bytes += nextMetrics.utf8Bytes;
				stats.foldedCount++;
				// Do NOT lock fresh latest-turn recalls into monotonic `priorFoldedIds`:
				// if a subsequent compaction inside the same turn frees headroom, re-render
				// should immediately give those fresh recalls their fair excerpts/verbatim text!
				if (alloc.kind === "excerpt") {
					stats.excerptedCount = (stats.excerptedCount ?? 0) + 1;
					stats.recallBudgetFittedCount = (stats.recallBudgetFittedCount ?? 0) + 1;
					recordDecision(decisions, {
						messageId: e.info.refInfo.messageId,
						toolCallId: e.msg.toolCallId,
						toolName: e.msg.toolName,
						action: "fold_excerpt",
						reason: "recall_budget_pressure",
						score: 80,
						recallCount: 1,
					});
				} else {
					stats.recallFoldedUnderPressureCount = (stats.recallFoldedUnderPressureCount ?? 0) + 1;
					deferredRecallRefs.push(e.info.sourceRef);
					recordDecision(decisions, {
						messageId: e.info.refInfo.messageId,
						toolCallId: e.msg.toolCallId,
						toolName: e.msg.toolName,
						action: "fold_stub",
						reason: "recall_budget_pressure",
						score: 50,
						recallCount: 1,
					});
				}
			}
		}

		const irreducibleRecallGap =
			(stats.recallFoldedUnderPressureCount ?? 0) > 0 || (stats.recallBudgetFittedCount ?? 0) > 0;
		const budget = input.model
			? estimateRequestBudget(out, input.model, {
					foldedCount: stats.foldedCount,
					nonFoldableToolResults: stats.protectedCount,
					level: tier.level,
					prefixInvalidationReason: input.prefixInvalidationReason,
					overhead: input.overhead,
					trailingViewsCharDelta: input.trailingViewsCharDelta,
					irreducibleRecallGap,
				})
			: undefined;
		const effectiveStage = tier.level === "tight" ? "tight" : tier.level === "pressure" ? "pressure" : signals.stage;
		return {
			result: {
				messages: out,
				stats,
				...(budget ? { budget } : {}),
				stage: effectiveStage,
				decisions,
				newlyFoldedIds,
				...(deferredRecallRefs.length > 0 ? { deferredRecallRefs } : {}),
			},
			supersededSnapshotByIdx: signals.supersededSnapshotByIdx,
		};
	};

	const tierFor = (level: "normal" | "pressure" | "tight") => {
		if (level === "pressure") {
			return {
				level,
				// Preserve the latest tool turn (including a batch of history_read recalls) under pressure!
				keepRecentToolTurns: Math.min(baseKeepRecentToolTurns, 1),
				keepRecentHistoryReads: Math.min(baseKeepRecentHistoryReads, 6),
				foldThresholdChars: Math.min(baseFoldThresholdChars, 400),
				allowOutlineExcerpt: false,
				stopAtLowWater: true,
			};
		}
		if (level === "tight") {
			return {
				level,
				keepRecentToolTurns: 0,
				keepRecentHistoryReads: Math.min(baseKeepRecentHistoryReads, 1),
				foldThresholdChars: Math.min(baseFoldThresholdChars, 250),
				allowOutlineExcerpt: false,
				// Never skip folding on tight / actual HTTP 400 overflow retry!
				stopAtLowWater: false,
			};
		}
		return {
			level,
			keepRecentToolTurns: baseKeepRecentToolTurns,
			keepRecentHistoryReads: baseKeepRecentHistoryReads,
			foldThresholdChars: baseFoldThresholdChars,
			allowOutlineExcerpt: true,
			stopAtLowWater: false,
		};
	};

	return {
		name: "adaptive-context-v3",
		transform(input: ContextTransformInput): ContextTransformResult {
			if (input.pressureOverride === "tight") {
				return runPass(input, tierFor("tight")).result;
			}
			if (input.pressureOverride === "pressure") {
				const p = runPass(input, tierFor("pressure")).result;
				if (p.budget?.overBudget) {
					return runPass(input, tierFor("tight")).result;
				}
				return p;
			}

			const { result: normal, supersededSnapshotByIdx } = runPass(input, tierFor("normal"));
			if (!normal.budget || !enabled || input.canRecall === false) {
				return normal;
			}
			const highWaterTokens = Math.floor(normal.budget.maxInputTokens * PRESSURE_TRIGGER_RATIO);
			if (normal.budget.estimatedInputTokens <= highWaterTokens) {
				return applyBoundedWorkerFileRetention(input, normal, supersededSnapshotByIdx);
			}
			const pressure = runPass(input, tierFor("pressure")).result;
			if (!pressure.budget?.overBudget) {
				return pressure;
			}
			return runPass(input, tierFor("tight")).result;
		},
	};
}
