/**
 * Sanitized evidence collector for isolated eval trials.
 * Records roles, decision-time visible tool receipts, goal/user-input changes,
 * tool executions, approvals, schedules, notifications, final files, memory state,
 * and delivered user replies. Redacts secrets and local temp root paths.
 */

import fs from "node:fs";
import path from "node:path";
import type { ModelCallRecord } from "./model.ts";

export interface ToolTraceEntry {
	id: string;
	sessionId: string;
	runId: string;
	role: "secretary" | "worker";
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
	createdAt: number;
	updatedAt: number;
}

export interface ApprovalTraceEntry {
	id: string;
	sessionId: string;
	runId: string;
	role: "secretary" | "worker";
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
	role: "secretary" | "worker";
	runId?: string;
	seq: number;
	type: string;
	payload: Record<string, unknown>;
	createdAt: number;
}

export interface RunTraceEntry {
	id: string;
	sessionId: string;
	role: "secretary" | "worker";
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
	role: "secretary" | "worker";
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
	sessions: Array<{ id: string; role: "secretary" | "worker"; parentSessionId?: string }>;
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
