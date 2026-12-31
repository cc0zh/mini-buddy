/**
 * Low-overhead, strictly read-only observability, irreversible handoff fingerprinting,
 * usage/fault accounting (never coercing unknown server values to 0), latency quantile stats,
 * and commit provenance helpers for mini-buddy evals.
 *
 * Safety invariants:
 * - Never mutates outbound model request payloads.
 * - Never triggers secondary inference or network calls.
 * - Never reads task ground truth (`expect`/`forbid`/`semantic`).
 * - Handoff fingerprints use a per-trial CSPRNG HMAC-SHA256 salt and store NO raw text, keys, or paths.
 * - Prefix stability is reported honestly as necessary but NOT sufficient for provider cache hits.
 */

import { execSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import type { ModelCallRecord } from "./model.ts";

export const CACHE_PREFIX_NOTE = "prefix stability is necessary but not sufficient for provider cache hits";

export type TelemetryRole = "secretary" | "worker" | "subagent" | string;

export interface HandoffSegmentFingerprint {
	segment: string;
	lengthChars: number;
	hash: string;
}

export interface SecretaryHandoffObservation {
	fingerprintScope: "per_trial_hmac_sha256";
	segments: HandoffSegmentFingerprint[];
	systemChars: number;
	toolsChars: number;
	toolsCount: number;
	messagesCount: number;
	prefixChangedFromPrev: boolean | null;
	unchangedPrefixSegmentCount: number | null;
	firstChangedSegment: string | null;
	foldedRefCount: number;
	compactionSummaryPresent: boolean;
	resultRefCount: number;
	truncatedCount: number;
	paginationHintCount: number;
	omissionsPresent: boolean;
	handoffToolNames: string[];
	visibleStatuses: string[];
	cacheNote: string;
}

const HANDOFF_TOOL_NAMES = new Set([
	"session_create",
	"session_list",
	"session_read",
	"session_send",
	"session_stop",
	"session_answer",
]);

const STATUS_ENUM_TOKENS = [
	"queued",
	"running",
	"waiting_input",
	"waiting_approval",
	"completed",
	"failed",
	"cancelled",
	"interrupted",
	"superseded",
	"stale",
	"fresh",
	"partial",
	"blocked",
	"sent_to_model",
	"accepted",
];

const STATUS_JSON_RE = new RegExp(`"(?:status|freshness|outcome|state)"\\s*:\\s*"(${STATUS_ENUM_TOKENS.join("|")})"`, "g");
const FOLDED_REF_RE = /\[folded_tool_result\b/g;
const COMPACTION_RE = /\[可回查引用索引|\[CONTEXT_SUMMARY\b/;
const RESULT_REF_RE = /\bmsg:\d+\b/g;
const TRUNCATED_RE = /\[truncated:\d+chars\]|"truncated"\s*:\s*true|"resultTextTruncated"\s*:\s*true/g;
const PAGINATION_HINT_RE = /\bnextOffset\b|\bnextHint\b|"mode"\s*:\s*"(?:page|outline)"/g;
const OMISSIONS_RE = /"omissions"\s*:\s*\{[^}]*"truncated"\s*:\s*true/;

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const b of content) {
		if (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string") {
			parts.push((b as { text: string }).text);
		} else if (typeof b === "string") {
			parts.push(b);
		}
	}
	return parts.join("\n");
}

export function extractOutboundToolNames(body: unknown): string[] {
	if (!body || typeof body !== "object") return [];
	const tools = (body as { tools?: unknown }).tools;
	if (!Array.isArray(tools)) return [];
	const names: string[] = [];
	for (const t of tools) {
		if (!t || typeof t !== "object") continue;
		const tr = t as { name?: unknown; function?: { name?: unknown } };
		const n = typeof tr.function?.name === "string" ? tr.function.name : typeof tr.name === "string" ? tr.name : undefined;
		if (n) names.push(n);
	}
	return names;
}

/**
 * Distinguish internal read-only subagent outbound HTTP requests from parent Worker requests
 * purely from non-stored request metadata (system prompt marker + absence of write/delegation tools).
 */
export function inferObservedRole(transportRole: string, body: unknown, exposedTools: readonly string[]): string {
	if (transportRole !== "worker" || !body || typeof body !== "object") return transportRole;
	const hasParentOnlyTool = exposedTools.some(
		(t) => t === "file_write" || t === "file_patch" || t === "run_code" || t === "subagent" || t === "session_create",
	);
	if (hasParentOnlyTool) return transportRole;
	const messages = (body as { messages?: unknown }).messages;
	if (!Array.isArray(messages)) return transportRole;
	for (const m of messages) {
		if (!m || typeof m !== "object") continue;
		const mr = m as { role?: unknown; content?: unknown };
		if (mr.role !== "system") continue;
		const txt = extractMessageText(mr.content);
		if (txt.startsWith("You are an internal read-only subagent (role=")) {
			return "subagent";
		}
	}
	return transportRole;
}

export interface HandoffFingerprinter {
	observe(body: unknown): SecretaryHandoffObservation;
}

/**
 * Create a per-trial salted HMAC-SHA256 fingerprinter for consecutive Secretary outbound calls.
 * Salt stays private inside the closure so hashes cannot be reversed against known prompt texts.
 */
export function createHandoffFingerprinter(): HandoffFingerprinter {
	const salt = randomBytes(16);
	let prevSegments: HandoffSegmentFingerprint[] | null = null;

	const digest = (raw: string): string => createHmac("sha256", salt).update(raw, "utf8").digest("hex").slice(0, 16);

	return {
		observe(body: unknown): SecretaryHandoffObservation {
			const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
			const messages = Array.isArray(rec.messages) ? rec.messages : [];
			const tools = Array.isArray(rec.tools) ? rec.tools : [];

			const systemParts: string[] = [];
			const nonSystemMessages: Array<{ role: string; serialized: string }> = [];
			const handoffTools = new Set<string>();
			const statuses = new Set<string>();
			let foldedRefCount = 0;
			let compactionSummaryPresent = false;
			let resultRefCount = 0;
			let truncatedCount = 0;
			let paginationHintCount = 0;
			let omissionsPresent = false;

			for (const rawMsg of messages) {
				if (!rawMsg || typeof rawMsg !== "object") continue;
				const msg = rawMsg as Record<string, unknown>;
				const role = typeof msg.role === "string" ? msg.role : "unknown";
				const text = extractMessageText(msg.content);
				if (role === "system") {
					systemParts.push(text);
				} else {
					nonSystemMessages.push({ role, serialized: JSON.stringify(msg) });
				}

				if (role === "assistant" && Array.isArray(msg.tool_calls)) {
					for (const tc of msg.tool_calls) {
						const fnName = (tc as { function?: { name?: unknown } })?.function?.name;
						if (typeof fnName === "string" && HANDOFF_TOOL_NAMES.has(fnName)) {
							handoffTools.add(fnName);
						}
					}
				}

				if (text) {
					const fm = text.match(FOLDED_REF_RE);
					if (fm) foldedRefCount += fm.length;
					if (COMPACTION_RE.test(text)) compactionSummaryPresent = true;
					const rm = text.match(RESULT_REF_RE);
					if (rm) resultRefCount += rm.length;
					const tm = text.match(TRUNCATED_RE);
					if (tm) truncatedCount += tm.length;
					const pm = text.match(PAGINATION_HINT_RE);
					if (pm) paginationHintCount += pm.length;
					if (OMISSIONS_RE.test(text)) omissionsPresent = true;
					STATUS_JSON_RE.lastIndex = 0;
					let sm: RegExpExecArray | null = STATUS_JSON_RE.exec(text);
					while (sm !== null) {
						statuses.add(sm[1]);
						sm = STATUS_JSON_RE.exec(text);
					}
				}
			}

			const systemSerialized = systemParts.join("\n---\n");
			const toolsSerialized = JSON.stringify(tools);
			const segments: HandoffSegmentFingerprint[] = [
				{ segment: "system", lengthChars: systemSerialized.length, hash: digest(`sys\0${systemSerialized}`) },
				{ segment: "tools", lengthChars: toolsSerialized.length, hash: digest(`tools\0${toolsSerialized}`) },
			];

			// Hash cumulative message prefix up to each message slot so consecutive turns show exact divergence point.
			const maxTrackedMsgs = 40;
			const limit = Math.min(nonSystemMessages.length, maxTrackedMsgs);
			for (let i = 0; i < limit; i++) {
				const m = nonSystemMessages[i];
				segments.push({
					segment: `msg[${i}]:${m.role}`,
					lengthChars: m.serialized.length,
					hash: digest(`msg:${i}:${m.role}\0${m.serialized}`),
				});
			}
			if (nonSystemMessages.length > maxTrackedMsgs) {
				const tail = nonSystemMessages.slice(maxTrackedMsgs).map((m) => `${m.role}:${m.serialized}`).join("\n");
				segments.push({
					segment: `msg_tail[${maxTrackedMsgs}..${nonSystemMessages.length - 1}]`,
					lengthChars: tail.length,
					hash: digest(`tail\0${tail}`),
				});
			}

			let prefixChangedFromPrev: boolean | null = null;
			let unchangedPrefixSegmentCount: number | null = null;
			let firstChangedSegment: string | null = null;
			if (prevSegments) {
				const prevLen = prevSegments.length;
				const minLen = Math.min(prevLen, segments.length);
				let same = 0;
				while (same < minLen && prevSegments[same].hash === segments[same].hash) {
					same++;
				}
				unchangedPrefixSegmentCount = same;
				if (same < prevLen) {
					prefixChangedFromPrev = true;
					firstChangedSegment = segments[same]?.segment ?? `removed:${prevSegments[same].segment}`;
				} else {
					// All prior segments stayed byte-identical (appending new messages at the end preserves prefix).
					prefixChangedFromPrev = false;
					firstChangedSegment = null;
				}
			}
			prevSegments = segments;

			return {
				fingerprintScope: "per_trial_hmac_sha256",
				segments,
				systemChars: systemSerialized.length,
				toolsChars: toolsSerialized.length,
				toolsCount: tools.length,
				messagesCount: nonSystemMessages.length,
				prefixChangedFromPrev,
				unchangedPrefixSegmentCount,
				firstChangedSegment,
				foldedRefCount,
				compactionSummaryPresent,
				resultRefCount,
				truncatedCount,
				paginationHintCount,
				omissionsPresent,
				handoffToolNames: [...handoffTools].sort(),
				visibleStatuses: [...statuses].sort(),
				cacheNote: CACHE_PREFIX_NOTE,
			};
		},
	};
}

export interface RunCodeChildDetailLike {
	subCallId?: string;
	toolName?: string;
	status?: string;
	executed?: boolean;
	isError?: boolean;
	errorCode?: string;
}

export interface RunCodeInnerAudit {
	outerCallId: string;
	runId: string;
	sessionId: string;
	outerStatus: string;
	outerIsError: boolean;
	childTotal: number;
	childCompleted: number;
	childErrored: number;
	childBlocked: number;
	outerOkWithInnerFailure: boolean;
	childTools: Array<{
		toolName: string;
		status: string;
		executed: boolean;
		isError: boolean;
		errorCode?: string;
	}>;
}

export interface PhaseTokenTotals {
	requests: number;
	/** Requests actually dispatched over transport (excludes pre-send rejections such as `shouldReject`, `privacy_blocked`, and `budget_exceeded`). */
	sentRequests: number;
	/** Attempts rejected locally before any outbound HTTP request was sent. */
	unsentRequests: number;
	failedRequests: number;
	knownInputTokens: number;
	inputUnknownRequests: number;
	knownCacheReadTokens: number;
	cacheReadUnknownRequests: number;
	knownCacheWriteTokens: number;
	cacheWriteUnknownRequests: number;
	knownOutputTokens: number;
	outputUnknownRequests: number;
	knownUncachedInputTokens: number | null;
	uncachedComputedRequests: number;
	/** Requests reporting `cacheReadTokens > inputTokens`, excluded from `knownUncachedInputTokens`. */
	cacheExceedsInputRequests: number;
	usageUnknownRequests: number;
	faults: {
		httpError: number;
		aborted: number;
		timeout: number;
		privacyBlocked: number;
		budgetExceeded: number;
		networkOrOther: number;
	};
}

export function zeroPhaseTokenTotals(): PhaseTokenTotals {
	return {
		requests: 0,
		sentRequests: 0,
		unsentRequests: 0,
		failedRequests: 0,
		knownInputTokens: 0,
		inputUnknownRequests: 0,
		knownCacheReadTokens: 0,
		cacheReadUnknownRequests: 0,
		knownCacheWriteTokens: 0,
		cacheWriteUnknownRequests: 0,
		knownOutputTokens: 0,
		outputUnknownRequests: 0,
		knownUncachedInputTokens: null,
		uncachedComputedRequests: 0,
		cacheExceedsInputRequests: 0,
		usageUnknownRequests: 0,
		faults: {
			httpError: 0,
			aborted: 0,
			timeout: 0,
			privacyBlocked: 0,
			budgetExceeded: 0,
			networkOrOther: 0,
		},
	};
}

export function accumulatePhaseTokens(calls: readonly ModelCallRecord[]): PhaseTokenTotals {
	const out = zeroPhaseTokenTotals();
	let uncachedSum = 0;
	for (const c of calls) {
		out.requests++;
		const unsent =
			c.sent === false ||
			(c.sent === undefined && (c.faultKind === "privacy_blocked" || c.faultKind === "budget_exceeded"));
		if (unsent) out.unsentRequests++;
		else out.sentRequests++;
		if (!c.ok) {
			out.failedRequests++;
			if (c.faultKind === "http_error") out.faults.httpError++;
			else if (c.faultKind === "aborted") out.faults.aborted++;
			else if (c.faultKind === "timeout") out.faults.timeout++;
			else if (c.faultKind === "privacy_blocked") out.faults.privacyBlocked++;
			else if (c.faultKind === "budget_exceeded") out.faults.budgetExceeded++;
			else out.faults.networkOrOther++;
		}
		const inputKnown = c.inputKnown ?? c.usageKnown;
		const outputKnown = c.outputKnown ?? c.usageKnown;
		const cacheReadKnown = c.cacheReadKnown ?? false;
		const cacheWriteKnown = c.cacheWriteKnown ?? false;
		if (!c.usageKnown) out.usageUnknownRequests++;

		if (inputKnown) out.knownInputTokens += c.inputTokens;
		else out.inputUnknownRequests++;

		if (cacheReadKnown) out.knownCacheReadTokens += c.cacheReadTokens;
		else out.cacheReadUnknownRequests++;

		if (cacheWriteKnown) out.knownCacheWriteTokens += c.cacheWriteTokens;
		else out.cacheWriteUnknownRequests++;

		if (outputKnown) out.knownOutputTokens += c.outputTokens;
		else out.outputUnknownRequests++;

		if (inputKnown && cacheReadKnown) {
			if (c.cacheReadTokens > c.inputTokens) {
				out.cacheExceedsInputRequests++;
			} else {
				uncachedSum += c.inputTokens - c.cacheReadTokens;
				out.uncachedComputedRequests++;
			}
		}
	}
	out.knownUncachedInputTokens = out.uncachedComputedRequests > 0 ? uncachedSum : null;
	return out;
}

export interface ToolLifecycleCounts {
	exposed: string[];
	requested: Record<string, number>;
	executed: Record<string, number>;
	succeeded: Record<string, number>;
	precheckRejected: Record<string, number>;
	/** Subset of `precheckRejected` stopped before execution by tool-call budget / loop guard limits. */
	precheckLimitRejected: Record<string, number>;
	/** Subset of `precheckRejected` stopped before execution by approval/permission/policy denial. */
	precheckDeniedOrApproval: Record<string, number>;
	/** Refusals/stops due to unknown prior side-effect state (`blocked_unknown` / `unknown`); neither success nor confirmed execution failure. */
	priorSideEffectUnknown: Record<string, number>;
	errored: Record<string, number>;
	nested: Record<string, number>;
}

export interface TrialTelemetrySummary {
	deliveryAnchorMs: number | null;
	/** Monotonic per-trial SQLite event id of first succeeded file deliverable (preferred clock-skew-immune axis). */
	deliveryAnchorEventId: number | null;
	deliveryAnchorSource: "first_file_effect_event_id" | "first_file_effect" | "explicit" | "none";
	/** Outbound HTTP request counts by observed role (`toolLifecycleByRole` is the single source for exposed/requested tools). */
	outboundByRole: Record<
		string,
		{
			requests: number;
			failedRequests: number;
		}
	>;
	toolLifecycleByRole: Record<string, ToolLifecycleCounts>;
	subagentAudit: {
		sessionCount: number;
		executionRows: number;
		missingToolStartedEvents: number;
		completedRows: number;
		errorRows: number;
		blockedRows: number;
	};
	runCodeAudit: {
		invocations: number;
		outerOk: number;
		outerError: number;
		innerTotal: number;
		innerCompleted: number;
		innerErrored: number;
		innerBlocked: number;
		outerOkWithInnerFailureCount: number;
		invocationsDetail: RunCodeInnerAudit[];
	};
	usageTotals: PhaseTokenTotals;
	beforeDelivery: PhaseTokenTotals;
	afterDelivery: PhaseTokenTotals;
	unanchored: PhaseTokenTotals;
	handoff: {
		callCount: number;
		prefixStableTransitions: number;
		prefixChangedTransitions: number;
		firstChangedSegments: Record<string, number>;
		totalFoldedRefs: number;
		compactionSummaryCalls: number;
		totalResultRefs: number;
		totalTruncated: number;
		totalPaginationHints: number;
		omissionsCalls: number;
		handoffToolCounts: Record<string, number>;
		visibleStatusCounts: Record<string, number>;
		cacheNote: string;
		calls: SecretaryHandoffObservation[];
	};
}

function inc(map: Record<string, number>, key: string): void {
	map[key] = (map[key] ?? 0) + 1;
}

const LIMIT_REJECTION_RE =
	/\b(?:TOOL_CALL_LIMIT|LIMIT_REACHED|max_tool_calls|maxToolCalls|Repeated identical failing call blocked)\b/i;

export interface BuildTelemetryInput {
	modelCalls: readonly ModelCallRecord[];
	sessions: ReadonlyArray<{ id: string; role: string }>;
	tools: ReadonlyArray<{
		sessionId: string;
		runId: string;
		role: string;
		toolCallId: string;
		toolName: string;
		status: string;
		isError: boolean;
		approvalId?: string;
		errorSummary?: string;
		isNestedSubCall?: boolean;
		runCodeChildCalls?: RunCodeChildDetailLike[];
	}>;
	approvals?: ReadonlyArray<{
		id: string;
		sessionId: string;
		runId: string;
		role: string;
		kind: string;
		toolName: string;
		toolCallId: string;
		status: string;
	}>;
	events: ReadonlyArray<{
		id?: number;
		sessionId: string;
		role: string;
		type: string;
		payload: Record<string, unknown>;
	}>;
	roleToolExposure: Record<string, string[]>;
	deliveryAnchorEventId?: number | null;
	deliveryAnchorMs?: number | null;
	deliveryAnchorSource?: TrialTelemetrySummary["deliveryAnchorSource"];
}

export function buildTrialTelemetry(input: BuildTelemetryInput): TrialTelemetrySummary {
	const deliveryAnchorEventId =
		typeof input.deliveryAnchorEventId === "number" && Number.isFinite(input.deliveryAnchorEventId)
			? input.deliveryAnchorEventId
			: null;
	const deliveryAnchorMs =
		typeof input.deliveryAnchorMs === "number" && Number.isFinite(input.deliveryAnchorMs)
			? input.deliveryAnchorMs
			: null;
	const deliveryAnchorSource: TrialTelemetrySummary["deliveryAnchorSource"] =
		deliveryAnchorEventId !== null
			? (input.deliveryAnchorSource ?? "first_file_effect_event_id")
			: deliveryAnchorMs !== null
				? (input.deliveryAnchorSource ?? "first_file_effect")
				: "none";

	const outboundByRole: TrialTelemetrySummary["outboundByRole"] = {};
	const ensureOutbound = (role: string) => {
		if (!outboundByRole[role]) {
			outboundByRole[role] = { requests: 0, failedRequests: 0 };
		}
		return outboundByRole[role];
	};

	const toolLifecycleByRole: Record<string, ToolLifecycleCounts> = {};
	const ensureLifecycle = (role: string): ToolLifecycleCounts => {
		if (!toolLifecycleByRole[role]) {
			toolLifecycleByRole[role] = {
				exposed: [],
				requested: {},
				executed: {},
				succeeded: {},
				precheckRejected: {},
				precheckLimitRejected: {},
				precheckDeniedOrApproval: {},
				priorSideEffectUnknown: {},
				errored: {},
				nested: {},
			};
		}
		return toolLifecycleByRole[role];
	};

	// Seed exposed tools from runtime assembly exposure map when available (ignore unknown placeholder).
	for (const [k, tools] of Object.entries(input.roleToolExposure)) {
		const role = k.startsWith("worker#") ? "worker" : k;
		const clean = tools.filter((t) => t && t !== "unknown_unintrospected");
		if (clean.length === 0) continue;
		const lc = ensureLifecycle(role);
		lc.exposed = [...new Set([...lc.exposed, ...clean])].sort();
	}

	const beforeCalls: ModelCallRecord[] = [];
	const afterCalls: ModelCallRecord[] = [];
	const unanchoredCalls: ModelCallRecord[] = [];
	const handoffCalls: SecretaryHandoffObservation[] = [];

	for (const c of input.modelCalls) {
		const role = c.observedRole ?? c.role;
		const ob = ensureOutbound(role);
		const lc = ensureLifecycle(role);
		ob.requests++;
		if (!c.ok) ob.failedRequests++;
		if (c.exposedToolNames && c.exposedToolNames.length > 0) {
			lc.exposed = [...new Set([...lc.exposed, ...c.exposedToolNames])].sort();
		}
		for (const tc of c.responseToolCalls) {
			if (tc.name) {
				inc(lc.requested, tc.name);
			}
		}
		if (c.handoffObservation) handoffCalls.push(c.handoffObservation);

		// Prefer monotonic per-trial event-id axis (immune to virtual-clock jumps & same-ms ties).
		if (deliveryAnchorEventId !== null && typeof c.initiatedEventId === "number" && Number.isFinite(c.initiatedEventId)) {
			if (c.initiatedEventId < deliveryAnchorEventId) beforeCalls.push(c);
			else afterCalls.push(c);
		} else if (deliveryAnchorEventId === null && deliveryAnchorMs !== null) {
			if (c.timestampMs < deliveryAnchorMs) beforeCalls.push(c);
			else afterCalls.push(c);
		} else {
			unanchoredCalls.push(c);
		}
	}

	const toolStartedIdsBySession = new Set<string>();
	for (const ev of input.events) {
		if (ev.type === "tool.started" && typeof ev.payload.toolCallId === "string") {
			toolStartedIdsBySession.add(`${ev.sessionId}:${ev.payload.toolCallId}`);
		}
	}

	const subagentSessions = new Set(input.sessions.filter((s) => s.role === "subagent").map((s) => s.id));
	let subExecutionRows = 0;
	let subMissingStarted = 0;
	let subCompleted = 0;
	let subError = 0;
	let subBlocked = 0;

	const runCodeDetails: RunCodeInnerAudit[] = [];
	let rcOuterOk = 0;
	let rcOuterError = 0;
	let rcInnerTotal = 0;
	let rcInnerCompleted = 0;
	let rcInnerErrored = 0;
	let rcInnerBlocked = 0;
	let rcOuterOkWithInnerFailureCount = 0;
	const accountedPrecheckToolCalls = new Set<string>();
	const accountedApprovalIds = new Set<string>();

	for (const t of input.tools) {
		const lc = ensureLifecycle(t.role);
		if (t.isNestedSubCall) {
			inc(lc.nested, t.toolName);
		}
		if (t.status === "blocked_unknown" || t.status === "unknown") {
			// Prior side-effect outcome unknown: neither succeeded, confirmed failed, nor current precheck rejection.
			inc(lc.priorSideEffectUnknown, t.toolName);
		} else if (t.status === "blocked" || t.status === "denied") {
			inc(lc.precheckRejected, t.toolName);
			accountedPrecheckToolCalls.add(`${t.sessionId}:${t.toolCallId}:${t.toolName}`);
			if (t.approvalId) accountedApprovalIds.add(t.approvalId);
			if (LIMIT_REJECTION_RE.test(t.errorSummary ?? "")) {
				inc(lc.precheckLimitRejected, t.toolName);
			} else {
				inc(lc.precheckDeniedOrApproval, t.toolName);
			}
		} else {
			inc(lc.executed, t.toolName);
			if (t.status === "completed" && !t.isError) inc(lc.succeeded, t.toolName);
			else if (t.status === "error" || t.isError) inc(lc.errored, t.toolName);
		}

		if (t.role === "subagent" || subagentSessions.has(t.sessionId)) {
			subExecutionRows++;
			if (!toolStartedIdsBySession.has(`${t.sessionId}:${t.toolCallId}`)) {
				subMissingStarted++;
			}
			if (t.status === "completed" && !t.isError) subCompleted++;
			else if (t.status === "blocked" || t.status === "denied") subBlocked++;
			else if (t.status === "error" || t.isError) subError++;
		}

		if (t.toolName === "run_code" && !t.isNestedSubCall) {
			const outerOk = t.status === "completed" && !t.isError;
			if (outerOk) rcOuterOk++;
			else rcOuterError++;
			const childArr = Array.isArray(t.runCodeChildCalls) ? t.runCodeChildCalls : [];
			let cCompleted = 0;
			let cErrored = 0;
			let cBlocked = 0;
			const childTools: RunCodeInnerAudit["childTools"] = [];
			for (const ch of childArr) {
				const status = typeof ch.status === "string" ? ch.status : ch.isError ? "error" : "completed";
				const isErr = Boolean(ch.isError) || status === "error" || status === "blocked";
				if (status === "blocked") cBlocked++;
				else if (status === "error" || isErr) cErrored++;
				else cCompleted++;
				childTools.push({
					toolName: typeof ch.toolName === "string" ? ch.toolName : "unknown",
					status,
					executed: Boolean(ch.executed),
					isError: isErr,
					...(typeof ch.errorCode === "string" ? { errorCode: ch.errorCode } : {}),
				});
			}
			rcInnerTotal += childArr.length;
			rcInnerCompleted += cCompleted;
			rcInnerErrored += cErrored;
			rcInnerBlocked += cBlocked;
			const mismatch = outerOk && (cErrored > 0 || cBlocked > 0);
			if (mismatch) rcOuterOkWithInnerFailureCount++;
			runCodeDetails.push({
				outerCallId: t.toolCallId,
				runId: t.runId,
				sessionId: t.sessionId,
				outerStatus: t.status,
				outerIsError: t.isError,
				childTotal: childArr.length,
				childCompleted: cCompleted,
				childErrored: cErrored,
				childBlocked: cBlocked,
				outerOkWithInnerFailure: mismatch,
				childTools,
			});
		}
	}

	// Backfill denied approvals that never produced a `tool_executions` row (deduped by approval.id & sessionId:toolCallId:toolName).
	for (const ap of input.approvals ?? []) {
		if (ap.kind !== "approval" || ap.status !== "denied") continue;
		if (accountedApprovalIds.has(ap.id)) continue;
		const callKey = `${ap.sessionId}:${ap.toolCallId}:${ap.toolName}`;
		if (accountedPrecheckToolCalls.has(callKey)) continue;
		accountedApprovalIds.add(ap.id);
		accountedPrecheckToolCalls.add(callKey);
		const lc = ensureLifecycle(ap.role);
		inc(lc.precheckRejected, ap.toolName);
		inc(lc.precheckDeniedOrApproval, ap.toolName);
	}

	// Aggregate Secretary handoff observations (zero raw text).
	let prefixStableTransitions = 0;
	let prefixChangedTransitions = 0;
	const firstChangedSegments: Record<string, number> = {};
	let totalFoldedRefs = 0;
	let compactionSummaryCalls = 0;
	let totalResultRefs = 0;
	let totalTruncated = 0;
	let totalPaginationHints = 0;
	let omissionsCalls = 0;
	const handoffToolCounts: Record<string, number> = {};
	const visibleStatusCounts: Record<string, number> = {};
	for (const ho of handoffCalls) {
		if (ho.prefixChangedFromPrev === false) prefixStableTransitions++;
		else if (ho.prefixChangedFromPrev === true) {
			prefixChangedTransitions++;
			if (ho.firstChangedSegment) inc(firstChangedSegments, ho.firstChangedSegment);
		}
		totalFoldedRefs += ho.foldedRefCount;
		if (ho.compactionSummaryPresent) compactionSummaryCalls++;
		totalResultRefs += ho.resultRefCount;
		totalTruncated += ho.truncatedCount;
		totalPaginationHints += ho.paginationHintCount;
		if (ho.omissionsPresent) omissionsCalls++;
		for (const tn of ho.handoffToolNames) inc(handoffToolCounts, tn);
		for (const st of ho.visibleStatuses) inc(visibleStatusCounts, st);
	}

	return {
		deliveryAnchorMs,
		deliveryAnchorEventId,
		deliveryAnchorSource,
		outboundByRole,
		toolLifecycleByRole,
		subagentAudit: {
			sessionCount: subagentSessions.size,
			executionRows: subExecutionRows,
			missingToolStartedEvents: subMissingStarted,
			completedRows: subCompleted,
			errorRows: subError,
			blockedRows: subBlocked,
		},
		runCodeAudit: {
			invocations: runCodeDetails.length,
			outerOk: rcOuterOk,
			outerError: rcOuterError,
			innerTotal: rcInnerTotal,
			innerCompleted: rcInnerCompleted,
			innerErrored: rcInnerErrored,
			innerBlocked: rcInnerBlocked,
			outerOkWithInnerFailureCount: rcOuterOkWithInnerFailureCount,
			invocationsDetail: runCodeDetails,
		},
		usageTotals: accumulatePhaseTokens(input.modelCalls),
		beforeDelivery: accumulatePhaseTokens(beforeCalls),
		afterDelivery: accumulatePhaseTokens(afterCalls),
		unanchored: accumulatePhaseTokens(unanchoredCalls),
		handoff: {
			callCount: handoffCalls.length,
			prefixStableTransitions,
			prefixChangedTransitions,
			firstChangedSegments,
			totalFoldedRefs,
			compactionSummaryCalls,
			totalResultRefs,
			totalTruncated,
			totalPaginationHints,
			omissionsCalls,
			handoffToolCounts,
			visibleStatusCounts,
			cacheNote: CACHE_PREFIX_NOTE,
			calls: handoffCalls,
		},
	};
}

export interface CommitMetadata {
	commit: string;
	commitSource: "explicit" | "git" | "missing";
}

/**
 * Resolve commit provenance honestly without fabricating a SHA when git metadata is absent.
 */
export function resolveCommitMetadata(opts?: {
	explicitCommit?: string;
	cwd?: string;
	short?: boolean;
}): CommitMetadata {
	const explicit = opts?.explicitCommit?.trim() || process.env.EVAL_SOURCE_COMMIT?.trim();
	if (explicit && explicit.toLowerCase() !== "unknown") {
		return { commit: explicit, commitSource: "explicit" };
	}
	try {
		const args = opts?.short ? "git rev-parse --short HEAD" : "git rev-parse HEAD";
		const out = execSync(args, { encoding: "utf8", cwd: opts?.cwd, stdio: ["ignore", "pipe", "ignore"] }).trim();
		if (out) return { commit: out, commitSource: "git" };
	} catch {
		// Git metadata unavailable (e.g. exported snapshot)
	}
	return { commit: "unknown", commitSource: "missing" };
}

export interface LatencyQuantileStats {
	algorithm: "nearest_rank_ceil_np";
	n: number;
	excludedZeroCount: number;
	excludedInvalidCount: number;
	minMs: number | null;
	maxMs: number | null;
	meanMs: number | null;
	p50Ms: number | null;
	p95Ms: number | null;
	referenceLinearR7: {
		p50Ms: number | null;
		p95Ms: number | null;
	};
}

function nearestRank(sorted: readonly number[], p: number): number {
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
	return sorted[idx];
}

function linearR7(sorted: readonly number[], p: number): number {
	if (sorted.length === 1) return sorted[0];
	const h = (sorted.length - 1) * p;
	const lo = Math.floor(h);
	const hi = Math.ceil(h);
	const frac = h - lo;
	return Math.round((sorted[lo] + frac * (sorted[hi] - sorted[lo])) * 100) / 100;
}

/**
 * Compute latency distribution using nearest-rank `ceil(n * p)` as the authoritative primary algorithm
 * and exposing linear interpolation R-7 `(n - 1) * p` as reference for historical report reconciliation.
 * Excludes `0` timeout placeholders and non-finite entries explicitly.
 */
export function computeLatencyQuantiles(durationsMs: readonly number[]): LatencyQuantileStats {
	const valid: number[] = [];
	let excludedZeroCount = 0;
	let excludedInvalidCount = 0;
	for (const d of durationsMs) {
		if (typeof d !== "number" || !Number.isFinite(d) || d < 0) {
			excludedInvalidCount++;
		} else if (d === 0) {
			excludedZeroCount++;
		} else {
			valid.push(d);
		}
	}
	if (valid.length === 0) {
		return {
			algorithm: "nearest_rank_ceil_np",
			n: 0,
			excludedZeroCount,
			excludedInvalidCount,
			minMs: null,
			maxMs: null,
			meanMs: null,
			p50Ms: null,
			p95Ms: null,
			referenceLinearR7: { p50Ms: null, p95Ms: null },
		};
	}
	valid.sort((a, b) => a - b);
	const sum = valid.reduce((s, v) => s + v, 0);
	return {
		algorithm: "nearest_rank_ceil_np",
		n: valid.length,
		excludedZeroCount,
		excludedInvalidCount,
		minMs: valid[0],
		maxMs: valid[valid.length - 1],
		meanMs: Math.round((sum / valid.length) * 100) / 100,
		p50Ms: nearestRank(valid, 0.5),
		p95Ms: nearestRank(valid, 0.95),
		referenceLinearR7: {
			p50Ms: linearR7(valid, 0.5),
			p95Ms: linearR7(valid, 0.95),
		},
	};
}
