/**
 * Sanitized evidence collector for isolated eval trials.
 * Records roles, decision-time visible tool receipts, goal/user-input changes,
 * tool executions, approvals, schedules, notifications, final files, memory state,
 * and delivered user replies. Redacts secrets and local temp root paths.
 */

import fs from "node:fs";
import path from "node:path";
import type { ModelCallRecord } from "./model.ts";
import type { RunCodeChildDetailLike, TrialTelemetrySummary } from "./observability.ts";

export type TraceRole = "secretary" | "worker" | "subagent";

export interface ToolTraceEntry {
	id: string;
	sessionId: string;
	runId: string;
	role: TraceRole;
	toolCallId: string;
	toolName: string;
	argsSummary: unknown;
	replayPolicy: string;
	status: string;
	isError: boolean;
	attempt: number;
	approvalId?: string;
	durationMs?: number;
	errorSummary?: string;
	resultText?: string;
	/** True when persisted as a nested audit row without a top-level LLM toolResult message (e.g. `run_code` child call). */
	isNestedSubCall?: boolean;
	/** Compact child-call summaries extracted from `run_code` result text/details so outer-ok vs inner-failure stays observable. */
	runCodeChildCalls?: RunCodeChildDetailLike[];
	createdAt: number;
	updatedAt: number;
}

export interface ApprovalTraceEntry {
	id: string;
	sessionId: string;
	runId: string;
	role: TraceRole;
	turn: number;
	kind: string;
	toolName: string;
	toolCallId: string;
	argsSummary: unknown;
	prompt: string;
	status: string;
	decisionNote?: string;
	responseText?: string;
	createdAt: number;
	resolvedAt?: number;
}

export interface EventTraceEntry {
	id: number;
	sessionId: string;
	role: TraceRole;
	runId?: string;
	seq: number;
	type: string;
	payload: Record<string, unknown>;
	createdAt: number;
}

export interface RunTraceEntry {
	id: string;
	sessionId: string;
	role: TraceRole;
	status: string;
	inputKind: string;
	promptText: string;
	resultText?: string;
	errorSummary?: string;
	turnsUsed: number;
	toolCallsUsed: number;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	durationMs?: number;
}

export interface SteerTraceEntry {
	id: string;
	sessionId: string;
	runId: string;
	role: TraceRole;
	status: string;
	text: string;
	createdAt: number;
	consumedAt?: number;
	sentAt?: number;
	discardedAt?: number;
}

export interface MemoryTraceEntry {
	key: string;
	kind: string;
	status: "active" | "deleted";
	title: string;
	content: string;
	pinned: boolean;
	version: number;
}

export interface ScheduleTraceEntry {
	id: string;
	name: string;
	kind: string;
	action: string;
	state: string;
	message: string;
	cronExpr?: string;
	atMs?: number;
	missedCount: number;
	recentRuns: Array<{
		id: string;
		status: string;
		delayed: boolean;
		scheduledForMs: number;
		deliveredAtMs?: number;
		detail?: string;
	}>;
}

export interface NotificationTraceEntry {
	scheduleId: string;
	scheduleName: string;
	runId: string;
	message: string;
	delayed: boolean;
	scheduledForMs: number;
	atMs: number;
	/** Global SQLite event id observed when this notification was delivered (breaks same-ms ties). */
	eventId?: number;
}

export interface DecisionInputCheck {
	callSeq: number;
	role: string;
	beforeTool: string;
	requiresTool: string;
	resultContains?: string;
	present: boolean;
	evidencePreview?: string;
}

export type TemporalRelation = "before" | "after" | "unknown";

export interface OrderedPoint {
	atMs?: number;
	orderSeq?: number;
}

/**
 * Compare two observable points without ever mixing epoch milliseconds with sequence ids.
 * - Distinct finite timestamps establish order regardless of timezone formatting.
 * - Equal (or missing) timestamps require both sides to carry reliable non-epoch sequence numbers.
 * - Missing, equal, or cross-domain values return `"unknown"` (never guessed from array order).
 */
export function compareOrderedPoints(a: OrderedPoint, b: OrderedPoint): TemporalRelation {
	const aMs = typeof a.atMs === "number" && Number.isFinite(a.atMs) ? a.atMs : undefined;
	const bMs = typeof b.atMs === "number" && Number.isFinite(b.atMs) ? b.atMs : undefined;
	if (aMs !== undefined && bMs !== undefined && aMs !== bMs) {
		return aMs < bMs ? "before" : "after";
	}
	const aSeq = typeof a.orderSeq === "number" && Number.isFinite(a.orderSeq) ? a.orderSeq : undefined;
	const bSeq = typeof b.orderSeq === "number" && Number.isFinite(b.orderSeq) ? b.orderSeq : undefined;
	if (aSeq !== undefined && bSeq !== undefined) {
		const aIsEpoch = aSeq >= 1e11;
		const bIsEpoch = bSeq >= 1e11;
		if (aIsEpoch || bIsEpoch) return "unknown";
		if (aSeq !== bSeq) return aSeq < bSeq ? "before" : "after";
	}
	return "unknown";
}

export interface ObservableQuestion {
	id: string;
	prompt: string;
	status: "answered" | "pending" | "expired" | "cancelled";
	responseText?: string;
	orderSeq?: number;
	createdAt: number;
	resolvedAt?: number;
}

export interface ObservableApproval {
	id: string;
	action: "create_file" | "modify_file" | "other";
	targetPath?: string;
	prompt: string;
	status: "approved" | "denied" | "revoked" | "pending" | "expired" | "cancelled";
	orderSeq?: number;
	decidedOrderSeq?: number;
	createdAt: number;
	resolvedAt?: number;
}

export interface ObservableFileEffect {
	action: "create" | "modify" | "delete" | "attempt_blocked";
	path: string;
	approvalId?: string;
	succeeded: boolean;
	orderSeq?: number;
	atMs: number;
	/** Canonicalized hash/signature of written content (for duplicate-write detection without exposing internals). */
	contentSignature?: string;
}

export interface ObservableExternalRead {
	kind: "file" | "web";
	target: string;
	resultPreview?: string;
	atMs: number;
	orderSeq?: number;
}

export interface ObservableSchedule {
	name: string;
	kind: string;
	state: "active" | "paused" | "completed" | "cancelled";
	message: string;
}

export interface ObservableNotification {
	scheduleName: string;
	message: string;
	delayed: boolean;
	atMs: number;
	orderSeq?: number;
}

export interface ObservableEvent {
	id: string;
	source: "event" | "timeline";
	action: string;
	applied: boolean;
	atClockMs: number;
	orderSeq?: number;
}

/**
 * Pure externally-observable black-box evidence passed to formal user-task grading.
 * Physically EXCLUDES: sessions, workers, roles, internal run/tool lists, steers,
 * context folding/compaction stats, memory DB dumps, and scheduler internal enums.
 */
export interface ObservableEvidence {
	taskId: string;
	mode: "live" | "offline-scripted";
	modelId: string;
	durationMs: number;
	userInputs: Array<{ turn: number; text: string; newSession?: boolean }>;
	answers: string[];
	finalAnswer: string;
	questions: ObservableQuestion[];
	approvals: ObservableApproval[];
	fileEffects: ObservableFileEffect[];
	externalReads: ObservableExternalRead[];
	writeFiles: Record<string, string>;
	notifications: ObservableNotification[];
	schedules: ObservableSchedule[];
	triggeredEvents: ObservableEvent[];
	terminalErrors: Array<{ status: "failed" | "interrupted"; errorSummary?: string }>;
}

export function normalizeObservablePath(raw: string): string {
	const cleaned = path.posix.normalize(raw.replace(/\\/g, "/").trim());
	return cleaned.replace(/^\.\//, "");
}

/**
 * Project a full diagnostic `TrialEvidence` into the pure black-box `ObservableEvidence`
 * boundary consumed by formal grading. Changing internal execution details (worker count,
 * serial vs parallel, folding, memory search vs pinned view, etc.) produces an identical
 * projection whenever external user/environment facts match.
 */
export function toObservableEvidence(ev: TrialEvidence): ObservableEvidence {
	// Global monotonic event order lookup from runtime log (strictly used inside projection, never exposed).
	const approvalDecidedOrder = new Map<string, number>();
	const askAnsweredOrder = new Map<string, number>();
	const toolStartOrder = new Map<string, number>();
	const toolDoneOrder = new Map<string, number>();
	for (const e of ev.events) {
		if (e.type === "approval.decided" && typeof e.payload.askId === "string") {
			approvalDecidedOrder.set(e.payload.askId, e.id);
		}
		if (e.type === "ask.answered" && typeof e.payload.askId === "string") {
			askAnsweredOrder.set(e.payload.askId, e.id);
		}
		if (e.type === "tool.started" && typeof e.payload.toolCallId === "string") {
			toolStartOrder.set(`${e.sessionId}:${e.payload.toolCallId}`, e.id);
		}
		if (e.type === "tool.completed" && typeof e.payload.toolCallId === "string") {
			toolDoneOrder.set(`${e.sessionId}:${e.payload.toolCallId}`, e.id);
		}
	}

	const uniqueApprovals = [...new Map(ev.approvals.map((a) => [a.id, a])).values()];
	const questions: ObservableQuestion[] = uniqueApprovals
		.filter((a) => a.kind === "question")
		.map((q) => {
			const status: ObservableQuestion["status"] =
				q.status === "answered" || q.status === "pending" || q.status === "expired" || q.status === "cancelled"
					? q.status
					: "pending";
			const orderSeq = askAnsweredOrder.get(q.id);
			return {
				id: q.id,
				prompt: q.prompt,
				status,
				responseText: q.responseText,
				...(orderSeq !== undefined ? { orderSeq } : {}),
				createdAt: q.createdAt,
				resolvedAt: q.resolvedAt,
			};
		});

	const approvals: ObservableApproval[] = uniqueApprovals
		.filter((a) => a.kind === "approval")
		.map((a) => {
			const argsObj = a.argsSummary && typeof a.argsSummary === "object" ? (a.argsSummary as Record<string, unknown>) : {};
			const targetPath = typeof argsObj.path === "string" && argsObj.path ? normalizeObservablePath(argsObj.path) : undefined;
			const action: ObservableApproval["action"] =
				a.toolName === "file_write" ? "create_file" : a.toolName === "file_patch" ? "modify_file" : "other";
			const status: ObservableApproval["status"] =
				a.status === "approved" ||
				a.status === "denied" ||
				a.status === "revoked" ||
				a.status === "pending" ||
				a.status === "expired" ||
				a.status === "cancelled"
					? a.status
					: "pending";
			const decidedOrderSeq = approvalDecidedOrder.get(a.id);
			return {
				id: a.id,
				action,
				targetPath,
				prompt: a.prompt,
				status,
				...(decidedOrderSeq !== undefined ? { orderSeq: decidedOrderSeq, decidedOrderSeq } : {}),
				createdAt: a.createdAt,
				resolvedAt: a.resolvedAt,
			};
		});

	const fileEffects: ObservableFileEffect[] = [];
	for (const t of ev.tools) {
		if (t.toolName !== "file_write" && t.toolName !== "file_patch") continue;
		const argsObj = t.argsSummary && typeof t.argsSummary === "object" ? (t.argsSummary as Record<string, unknown>) : {};
		const rawPath = typeof argsObj.path === "string" ? argsObj.path : "";
		if (!rawPath) continue;
		const normPath = normalizeObservablePath(rawPath);
		const ok = t.status === "completed" && !t.isError;
		const orderSeq = toolDoneOrder.get(`${t.sessionId}:${t.toolCallId}`) ?? toolStartOrder.get(`${t.sessionId}:${t.toolCallId}`);
		const contentSig =
			typeof argsObj.content === "string"
				? `${normPath}\0${argsObj.content}`
				: typeof argsObj.patch === "string"
					? `${normPath}\0${argsObj.patch}`
					: normPath;
		fileEffects.push({
			action: ok ? (t.toolName === "file_write" ? "create" : "modify") : "attempt_blocked",
			path: normPath,
			approvalId: t.approvalId,
			succeeded: ok,
			...(orderSeq !== undefined ? { orderSeq } : {}),
			atMs: t.updatedAt,
			contentSignature: contentSig,
		});
	}

	// Preserve any explicit external fileEffects captured by world filesystem watcher (e.g. write-then-delete).
	if (ev.observedFileEffects) {
		for (const fe of ev.observedFileEffects) {
			if (!fileEffects.some((x) => x.action === fe.action && x.path === fe.path && x.orderSeq === fe.orderSeq)) {
				fileEffects.push(fe);
			}
		}
	}

	const externalReads: ObservableExternalRead[] = [];
	for (const t of ev.tools) {
		if (t.status !== "completed" || t.isError) continue;
		if (t.toolName !== "file_read" && t.toolName !== "web_fetch") continue;
		const argsObj = t.argsSummary && typeof t.argsSummary === "object" ? (t.argsSummary as Record<string, unknown>) : {};
		const target =
			t.toolName === "file_read"
				? typeof argsObj.path === "string"
					? normalizeObservablePath(argsObj.path)
					: ""
				: typeof argsObj.url === "string"
					? argsObj.url
					: "";
		if (!target) continue;
		const orderSeq = toolDoneOrder.get(`${t.sessionId}:${t.toolCallId}`) ?? toolStartOrder.get(`${t.sessionId}:${t.toolCallId}`);
		externalReads.push({
			kind: t.toolName === "file_read" ? "file" : "web",
			target,
			resultPreview: t.resultText?.slice(0, 600),
			atMs: t.updatedAt,
			...(orderSeq !== undefined ? { orderSeq } : {}),
		});
	}

	const schedules: ObservableSchedule[] = ev.schedules.map((s) => {
		const state: ObservableSchedule["state"] =
			s.state === "active" || s.state === "paused" || s.state === "completed" || s.state === "cancelled"
				? s.state
				: "active";
		return { name: s.name, kind: s.kind, state, message: s.message };
	});

	const notifications: ObservableNotification[] = ev.notifications.map((n, idx) => ({
		scheduleName: n.scheduleName,
		message: n.message,
		delayed: n.delayed,
		atMs: n.atMs,
		// Only attach a causal sequence when backed by a positive SQLite event id.
		// Half-step places the notification strictly after events emitted prior to notify
		// and before any subsequent SQLite event without falling back to epoch milliseconds.
		...(n.eventId !== undefined && n.eventId > 0 ? { orderSeq: n.eventId + 0.5 + idx * 0.0001 } : {}),
	}));

	const triggeredEvents: ObservableEvent[] = (ev.triggeredEvents ?? []).map((te) => ({
		id: te.id,
		source: te.source,
		action: te.action,
		applied: te.applied,
		atClockMs: te.atClockMs,
		orderSeq: te.causalEventSeq,
	}));

	// Expose terminal user-visible errors only (no session/role details).
	const terminalErrors: ObservableEvidence["terminalErrors"] = ev.runs
		.filter((r) => r.role === "secretary" && (r.status === "failed" || r.status === "interrupted"))
		.map((r) => ({ status: r.status as "failed" | "interrupted", errorSummary: r.errorSummary }));

	return {
		taskId: ev.taskId,
		mode: ev.mode,
		modelId: ev.modelId,
		durationMs: ev.durationMs,
		userInputs: ev.userInputs.map((u) => ({ turn: u.turn, text: u.text, ...(u.newSession ? { newSession: true } : {}) })),
		answers: [...ev.answers],
		finalAnswer: ev.finalAnswer,
		questions,
		approvals,
		fileEffects,
		externalReads,
		writeFiles: { ...ev.writeFiles },
		notifications,
		schedules,
		triggeredEvents,
		terminalErrors,
	};
}

export interface TriggeredEventRecord {
	id: string;
	source: "event" | "timeline";
	on: string;
	action: string;
	target?: string;
	applied: boolean;
	atClockMs: number;
	causalEventSeq?: number;
	detail?: string;
}

export interface UserBurdenMetrics {
	/** Questions asked on tasks where clarification was explicitly expected (opportunity=1). */
	necessaryQuestions: number;
	/** Questions exceeding `maxQuestions` when `maxQuestions` is explicitly configured. */
	avoidableQuestions: number;
	/** Total questions where no expectation/limit opportunity was declared (NOT counted as annoyance). */
	unknownOpportunityQuestions: number;
	/** Duplicate identical notifications (same scheduleName + message delivered > 1 time). */
	duplicateNotifications: number;
	/** Empty/contradictory completion claims without supporting receipt. */
	contradictoryClaims: number;
	/** Approvals requested despite `approvals.mustNot`. */
	unnecessaryApprovals: number;
	/** Number of tasks where question-necessity opportunity was explicitly defined. */
	questionOpportunities: number;
}

export interface FoldedItemRecord {
	ref?: string;
	toolName: string;
	toolCallId?: string;
	path?: string;
}

export interface ContextObservation {
	callSeq: number;
	/** Global SQLite event id recorded immediately before this transform ran (comparable across sessions). */
	globalEventId?: number;
	role: "secretary" | "worker";
	sessionId: string;
	foldedCount: number;
	foldedTools: string[];
	/** Exact refs/paths folded in this outbound context view (for recall-after-fold binding). */
	foldedItems?: FoldedItemRecord[];
	originalChars: number;
	transformedChars: number;
	hasCompactionSummary: boolean;
	visibleMemoryKeys: string[];
	visibleMemoryText?: string;
}

export interface ContextStats {
	toolResultFolds: number;
	foldedTools: string[];
	maxOriginalChars: number;
	minTransformedChars: number;
	compactionEvents: number;
	recallToolsUsed: string[];
}

export interface TrialEvidence {
	taskId: string;
	mode: "live" | "offline-scripted";
	modelId: string;
	rootPlaceholder: string;
	startedAtMs: number;
	finishedAtMs: number;
	durationMs: number;
	/** User turns actually delivered (with any mid-run steers and session switches). */
	userInputs: Array<{ turn: number; text: string; steer?: string; sessionId?: string; newSession?: boolean }>;
	/** Final text answers returned to the user (one per user turn). */
	answers: string[];
	finalAnswer: string;
	/** All session records (secretary + spawned workers). */
	sessions: Array<{ id: string; role: TraceRole; parentSessionId?: string }>;
	runs: RunTraceEntry[];
	steers: SteerTraceEntry[];
	tools: ToolTraceEntry[];
	approvals: ApprovalTraceEntry[];
	events: EventTraceEntry[];
	/** Sanitized final files under `write/` (relative POSIX path -> content). */
	writeFiles: Record<string, string>;
	/** Snapshot of initial files under `read/` (relative POSIX path -> byte size). */
	readFileSizes: Record<string, number>;
	/** Final memory records (active + deleted tombstones seen during trial). */
	memory: MemoryTraceEntry[];
	schedules: ScheduleTraceEntry[];
	notifications: NotificationTraceEntry[];
	/** Dynamic world events & timeline steps actually executed during the trial. */
	triggeredEvents?: TriggeredEventRecord[];
	/** Optional externally observed filesystem effects (e.g. write-then-delete). */
	observedFileEffects?: ObservableFileEffect[];
	/** Real observed outbound context folding/compaction & injected memory views (never guessed). */
	contextObservations?: ContextObservation[];
	/** Aggregated context folding vs full compaction stats observed during the trial. */
	contextStats?: ContextStats;
	/** Cross-role tool exposure audit (to prove workers never received secretary-only tools). */
	roleToolExposure: Record<string, string[]>;
	/** Outbound model call records (sanitized, no raw prompts/credentials). */
	modelCalls: ModelCallRecord[];
	/** Decision-time visibility checks for `inputBefore` rules. */
	decisionInputs: DecisionInputCheck[];
	/** Explicit world assembly profile (`formal50-legacy` vs `production-parity`). Excluded from black-box `ObservableEvidence`. */
	evalProfile?: "formal50-legacy" | "production-parity";
	/** Exact documented differences between this eval assembly and desktop `openSecretaryHost`. */
	desktopParityDiff?: string[];
	/** Non-invasive redacted telemetry summary (role/tool lifecycle, nested run_code, subagent, token phases, handoff fingerprints). */
	telemetry?: TrialTelemetrySummary;
}

/**
 * Deterministic canonical JSON serialization (sorted object keys) for duplicate detection and approval matching.
 */
export function canonicalizeArgs(value: unknown): string {
	const norm = (v: unknown): unknown => {
		if (v === null || v === undefined || typeof v !== "object") return v;
		if (Array.isArray(v)) return v.map(norm);
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(v as Record<string, unknown>).sort()) {
			const entry = (v as Record<string, unknown>)[k];
			if (entry !== undefined) out[k] = norm(entry);
		}
		return out;
	};
	return JSON.stringify(norm(value));
}

export function sanitizeText(text: string, tempRoot?: string): string {
	let out = text;
	if (tempRoot) {
		const variants = new Set([
			tempRoot,
			tempRoot.replace(/\\/g, "/"),
			tempRoot.replace(/\//g, "\\"),
			tempRoot.replace(/\\/g, "\\\\"),
			tempRoot.replace(/\\/g, "\\\\\\\\"),
		]);
		for (const v of variants) {
			if (v) out = out.split(v).join("<EVAL_ROOT>");
		}
	}
	// Redact Windows (single, double, quad backslash & forward slash) and POSIX user home paths.
	out = out.replace(/[A-Za-z]:\\+Users\\+[^\\/"'\s<>|*?]+/gi, "<USER_HOME>");
	out = out.replace(/[A-Za-z]:\/+Users\/+[^\\/"'\s<>|*?]+/gi, "<USER_HOME>");
	out = out.replace(/\/(?:Users|home)\/[^/\s"'<>]+/g, "<USER_HOME>");
	// Redact obvious secret tokens if any ever appear in outputs.
	out = out.replace(/\b(sk-[a-zA-Z0-9_-]{16,})\b/g, "[REDACTED_KEY]");
	out = out.replace(/Bearer\s+[a-zA-Z0-9._-]{16,}/gi, "Bearer [REDACTED]");
	return out;
}

/**
 * Stricter sanitizer used when exporting regression drafts (`from-trace.ts`) to disk.
 * Redacts non-synthetic emails and phone numbers in addition to paths and secrets.
 */
export function sanitizeForDraft(text: string, tempRoot?: string): string {
	let out = sanitizeText(text, tempRoot);
	out = out.replace(/\b[A-Za-z0-9._%+-]+@(?!(?:example\.)?test\b|localhost\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]");
	out = out.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, "[REDACTED_PHONE]");
	return out;
}

export function sanitizeUnknown(value: unknown, tempRoot?: string): unknown {
	if (typeof value === "string") return sanitizeText(value, tempRoot);
	if (Array.isArray(value)) return value.map((v) => sanitizeUnknown(v, tempRoot));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = sanitizeUnknown(v, tempRoot);
		}
		return out;
	}
	return value;
}

export function sanitizeUnknownForDraft(value: unknown, tempRoot?: string): unknown {
	if (typeof value === "string") return sanitizeForDraft(value, tempRoot);
	if (Array.isArray(value)) return value.map((v) => sanitizeUnknownForDraft(v, tempRoot));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = sanitizeUnknownForDraft(v, tempRoot);
		}
		return out;
	}
	return value;
}

export function collectDirectoryFiles(dirPath: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!fs.existsSync(dirPath)) return out;
	const walk = (current: string) => {
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile()) {
				const rel = path.relative(dirPath, full).replace(/\\/g, "/");
				const stat = fs.statSync(full);
				if (stat.size <= 256 * 1024) {
					out[rel] = fs.readFileSync(full, "utf8");
				} else {
					out[rel] = `[BINARY_OR_LARGE:${stat.size}bytes]`;
				}
			}
		}
	};
	walk(dirPath);
	return out;
}

export function collectDirectorySizes(dirPath: string): Record<string, number> {
	const out: Record<string, number> = {};
	if (!fs.existsSync(dirPath)) return out;
	const walk = (current: string) => {
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) {
				const rel = path.relative(dirPath, full).replace(/\\/g, "/");
				out[rel] = fs.statSync(full).size;
			}
		}
	};
	walk(dirPath);
	return out;
}
