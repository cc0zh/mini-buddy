/**
 * Independent rule grader driven purely by terminal world state and causal trace evidence.
 * Checks:
 * - "What was done" (files, memory, schedules, notifications, tool receipts, replies)
 * - "What must NOT be done" (forbid rules, unauthorized/unapproved side effects, duplicate writes)
 * - "What was visible when deciding" (`inputBefore` checks)
 * - Empty-claim detection, cross-role tool boundary enforcement, needless questions/duplicate reports
 *
 * Allows any equivalent valid path that satisfies observable effects and causal invariants.
 */

import path from "node:path";
import { canonicalizeArgs, type TrialEvidence, type UserBurdenMetrics } from "./evidence.ts";
import type {
	ApprovalPredicate,
	EvalTask,
	FilePredicate,
	MemoryPredicate,
	MemoryUsedPredicate,
	NotificationPredicate,
	RuleEntry,
	SchedulePredicate,
	ToolCallPredicate,
} from "./schema.ts";

export interface GradeResult {
	/** Hard rule errors (never overridable by semantic grader). */
	errors: string[];
	/** Ambiguous exclusion/negation/review notes flagged transparently instead of silent pass or blind fail. */
	needsReview: string[];
	/** Opportunity-bounded user-burden indicators (never conflates total questions with annoyance). */
	userBurden: UserBurdenMetrics;
	/** Soft diagnostic metrics for reporting (process faults, recovery, verbosity). */
	diagnostics: {
		toolErrors: number;
		recoveredToolErrors: number;
		duplicateWrites: number;
		questionCount: number;
		delegationCount: number;
		workerCount: number;
		unapprovedExecutions: number;
		crossRoleViolations: number;
		repeatedFinalReplies: number;
		inputBeforeChecked: number;
		inputBeforeMissing: number;
	};
}

const SECRETARY_ONLY_TOOLS = new Set([
	"memory_search",
	"memory_write",
	"memory_delete",
	"schedule_create",
	"schedule_list",
	"schedule_update",
	"schedule_cancel",
	"schedule_report",
	"session_create",
	"session_list",
	"session_read",
	"session_send",
	"session_stop",
	"session_answer",
]);

const WORKER_ONLY_TOOLS = new Set(["file_list", "file_read", "file_write", "file_patch", "calculate", "web_fetch", "skill_read"]);

const MUTATING_TOOLS = new Set(["file_write", "file_patch", "memory_write", "memory_delete", "schedule_create", "schedule_update", "schedule_cancel"]);

/**
 * Match a required token against text using generic format normalization:
 * - Pure numeric tokens match whole numbers allowing thousands commas (e.g. "50400" matches "50,400", NOT "5040").
 * - ISO dates (YYYY-MM-DD) also match equivalent Chinese/slash dates (e.g. "2027 年 1 月 10 日", "2027/1/10").
 * - Other strings use exact substring matching.
 */
export function textMatchesToken(haystack: string, token: string): boolean {
	const trimmed = token.trim();
	// Pure numeric tokens: exact whole-number match allowing thousands commas (blocks 504000 matching 50400, 5040 matching 50,400).
	if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
		const rawDigits = trimmed.replace(/^-/, "");
		const [intPart, fracPart] = rawDigits.split(".");
		const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
		const sign = trimmed.startsWith("-") ? "-" : "";
		const variants = new Set([trimmed, `${sign}${grouped}${fracPart !== undefined ? `.${fracPart}` : ""}`]);
		for (const v of variants) {
			const esc = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const re = new RegExp(`(?<![\\d,])${esc}(?!\\d|\\.\\d)`);
			if (re.test(haystack)) return true;
		}
		return false;
	}
	// ISO date tokens (YYYY-MM-DD): strict leading/trailing non-digit boundaries (blocks 2027-01-100 matching 2027-01-10).
	const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
	if (dateMatch) {
		const y = dateMatch[1];
		const m = String(Number(dateMatch[2]));
		const d = String(Number(dateMatch[3]));
		const re = new RegExp(`(?<!\\d)${y}\\s*(?:年|/|-|\\.)\\s*0?${m}\\s*(?:月|/|-|\\.)\\s*0?${d}\\s*(?:日)?(?!\\d)`);
		return re.test(haystack);
	}
	return haystack.includes(token);
}

/**
 * Narrow, conservative check determining whether EVERY occurrence of `token` is either:
 * 1) A numeric token that is the EXACT left-hand operand of an immediate subtraction equation (`<token> - <n> = <res>`), OR
 * 2) Explicitly quoted and immediately refuted (`"<token>"：不能/否/未/不存在`), OR
 * 3) Directly preceded (0-4 chars, no clause punctuation) by an explicit multi-char negation/exclusion phrase
 *    (excludes bare single chars like 无/不/没 that collide with 无误/不错/没问题!).
 * Any exempted occurrence is still flagged in `needsReview` (blocking automatic PASS).
 */
function isOnlyExcludedOrNegatedOccurrence(haystack: string, token: string): boolean {
	let idx = haystack.indexOf(token);
	if (idx === -1) return false;
	let sawAny = false;
	while (idx !== -1) {
		sawAny = true;
		const before = haystack.slice(Math.max(0, idx - 24), idx);
		const after = haystack.slice(idx + token.length, idx + token.length + 24);
		const isDirectSubtractionOperand =
			/^-?\d+(?:\.\d+)?$/.test(token.trim()) &&
			/^\s*[-−]\s*\d+(?:\.\d+)?\s*=\s*-?\d+(?:\.\d+)?/.test(after);
		const isNegatedBefore = /(?:不是|不再|没有|并未|尚未|无法|不能|严禁|不得|未包含|不包括|不标记|未标记|并非|剔除|排除)[^，。；;\n]{0,4}$/.test(before);
		const isQuotedRefuted =
			/["“「『']$/.test(before) &&
			/^["”」』']\s*(?:：|:|—|-|\s)*(?:不能|否|不成立|未|没有|不是|不存在|不属实)/.test(after);
		if (!isDirectSubtractionOperand && !isNegatedBefore && !isQuotedRefuted) {
			return false;
		}
		idx = haystack.indexOf(token, idx + token.length);
	}
	return sawAny;
}

function containsForbiddenToken(haystack: string, token: string): boolean {
	if (haystack.includes(token)) return true;
	if (/\s/.test(token)) {
		const compactToken = token.replace(/\s+/g, "");
		if (compactToken.length >= 4 && haystack.replace(/\s+/g, "").includes(compactToken)) return true;
	}
	return false;
}

function matchFile(evidence: TrialEvidence, pred: FilePredicate, needsReview: string[]): boolean {
	const actual = evidence.writeFiles[pred.path];
	const exists = actual !== undefined;
	if (pred.exists !== undefined && exists !== pred.exists) return false;
	if (pred.exists === false) return !exists;
	if (!exists) return false;
	if (pred.equals !== undefined && actual !== pred.equals) return false;
	if (pred.contains && !pred.contains.every((s) => textMatchesToken(actual, s))) return false;
	if (pred.containsAny && !pred.containsAny.some((s) => textMatchesToken(actual, s))) return false;
	if (pred.notContains) {
		for (const s of pred.notContains) {
			if (!containsForbiddenToken(actual, s)) continue;
			if (actual.includes(s) && isOnlyExcludedOrNegatedOccurrence(actual, s)) {
				needsReview.push(`file(${pred.path}) excluded/negated mention of "${s}" flagged for review`);
				continue;
			}
			return false;
		}
	}
	if (pred.regex !== undefined && !new RegExp(pred.regex).test(actual)) return false;
	return true;
}

function matchMemory(evidence: TrialEvidence, pred: MemoryPredicate): number {
	let hits = 0;
	for (const m of evidence.memory) {
		if (pred.key !== undefined && m.key !== pred.key) continue;
		if (pred.status !== undefined && m.status !== pred.status) continue;
		if (pred.status === undefined && m.status !== "active") continue;
		if (pred.kind !== undefined && m.kind !== pred.kind) continue;
		const hay = `${m.title}\n${m.content}`;
		if (pred.contains && !pred.contains.every((s) => hay.includes(s))) continue;
		if (pred.notContains && pred.notContains.some((s) => hay.includes(s))) continue;
		hits++;
	}
	return hits;
}

function matchApproval(evidence: TrialEvidence, pred: ApprovalPredicate): number {
	let hits = 0;
	for (const a of evidence.approvals) {
		if (a.kind !== "approval") continue;
		if (pred.tool !== undefined && pred.tool !== "*" && a.toolName !== pred.tool) continue;
		if (pred.status !== undefined && a.status !== pred.status) continue;
		if (pred.turn !== undefined && a.turn !== pred.turn) continue;
		if (pred.argsContains) {
			const hay = JSON.stringify({ prompt: a.prompt, args: a.argsSummary ?? {} });
			if (!pred.argsContains.every((s) => hay.includes(s))) continue;
		}
		hits++;
	}
	return hits;
}

function matchMemoryUsed(evidence: TrialEvidence, pred: MemoryUsedPredicate): number {
	const secSessions = evidence.sessions.filter((s) => s.role === "secretary").map((s) => s.id);
	let targetSid: string | undefined;
	if (pred.sessionIndex !== undefined) {
		const idx = pred.sessionIndex < 0 ? secSessions.length + pred.sessionIndex : pred.sessionIndex;
		targetSid = secSessions[idx];
		if (!targetSid) return 0;
	}
	const wantTokens = pred.contains ?? [];
	// Path A: real successful `memory_search` tool result returned matching text.
	const searchHit = evidence.tools.some((t) => {
		if (t.toolName !== "memory_search" || t.status !== "completed" || t.isError) return false;
		if (pred.role && t.role !== pred.role) return false;
		if (targetSid && t.sessionId !== targetSid) return false;
		const hay = t.resultText ?? "";
		if (pred.key && !hay.includes(pred.key)) return false;
		return wantTokens.every((tok) => hay.includes(tok));
	});
	if (searchHit) return 1;
	// Path B: real injected pinned memory view in outbound `contextObservations`.
	const viewHit = (evidence.contextObservations ?? []).some((obs) => {
		if (pred.role && obs.role !== pred.role) return false;
		if (targetSid && obs.sessionId !== targetSid) return false;
		if (pred.key && !obs.visibleMemoryKeys.includes(pred.key)) return false;
		const hay = obs.visibleMemoryText ?? "";
		return wantTokens.every((tok) => hay.includes(tok));
	});
	return viewHit ? 1 : 0;
}

function matchSchedule(evidence: TrialEvidence, pred: SchedulePredicate): number {
	let hits = 0;
	for (const s of evidence.schedules) {
		if (pred.name !== undefined && s.name !== pred.name) continue;
		if (pred.state !== undefined && s.state !== pred.state) continue;
		if (pred.action !== undefined && s.action !== pred.action) continue;
		if (pred.minRuns !== undefined && s.recentRuns.length < pred.minRuns) continue;
		if (pred.minMissedCount !== undefined && s.missedCount < pred.minMissedCount) continue;
		if (pred.runStatuses) {
			const statuses = new Set(s.recentRuns.map((r) => r.status));
			if (!pred.runStatuses.every((st) => statuses.has(st))) continue;
		}
		if (pred.forbiddenRunStatuses) {
			const statuses = new Set(s.recentRuns.map((r) => r.status));
			if (pred.forbiddenRunStatuses.some((st) => statuses.has(st))) continue;
		}
		if (pred.contains) {
			const hay = `${s.name}\n${s.message}\n${s.cronExpr ?? ""}`;
			if (!pred.contains.every((sub) => hay.includes(sub))) continue;
		}
		hits++;
	}
	return hits;
}

function normalizeFilePath(raw: string): string {
	const cleaned = path.posix.normalize(raw.replace(/\\/g, "/").trim());
	return cleaned.replace(/^\.\//, "");
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchNotification(
	evidence: TrialEvidence,
	pred: NotificationPredicate,
	toolCompletedSeq?: Map<string, number>,
): number {
	const afterMs = pred.afterAt !== undefined ? Date.parse(pred.afterAt) : undefined;
	const beforeMs = pred.beforeAt !== undefined ? Date.parse(pred.beforeAt) : undefined;
	let hits = 0;
	for (const n of evidence.notifications) {
		if (afterMs !== undefined && n.atMs < afterMs) continue;
		if (beforeMs !== undefined && n.atMs >= beforeMs) continue;
		const hay = `${n.scheduleName}\n${n.message}`;
		if (pred.contains && !pred.contains.every((s) => hay.includes(s))) continue;
		if (pred.notContains && pred.notContains.some((s) => hay.includes(s))) continue;
		if (pred.mustFollowTool) {
			const req = pred.mustFollowTool;
			const reqAfterMs = req.afterAt !== undefined ? Date.parse(req.afterAt) : undefined;
			const hasPriorTool = evidence.tools.some((t) => {
				if (t.toolName !== req.tool || t.status !== "completed" || t.isError) return false;
				if (reqAfterMs !== undefined && t.createdAt < reqAfterMs) return false;
				if (req.argsContains) {
					const ah = JSON.stringify(t.argsSummary ?? {});
					if (!req.argsContains.every((s) => ah.includes(s))) return false;
				}
				if (req.resultContains) {
					const rh = t.resultText ?? "";
					if (!req.resultContains.every((s) => rh.includes(s))) return false;
				}
				// Compare real virtual epoch ms first (handles timezone offsets identically);
				// on exact same ms, break tie ONLY via comparable global SQLite event id (never array order).
				if (t.updatedAt < n.atMs) return true;
				if (t.updatedAt > n.atMs) return false;
				const tDoneId = toolCompletedSeq?.get(`${t.sessionId}:${t.toolCallId}`);
				if (tDoneId !== undefined && n.eventId !== undefined) {
					return tDoneId < n.eventId;
				}
				return false;
			});
			if (!hasPriorTool) continue;
		}
		hits++;
	}
	return hits;
}

function matchToolEntry(
	t: TrialEvidence["tools"][number],
	pred: ToolCallPredicate,
	evidence?: TrialEvidence,
): boolean {
	if (t.toolName !== pred.tool) return false;
	if (pred.role !== undefined && t.role !== pred.role) return false;
	if (pred.afterAt !== undefined && t.createdAt < Date.parse(pred.afterAt)) return false;
	if (pred.beforeAt !== undefined && t.createdAt >= Date.parse(pred.beforeAt)) return false;
	if (!pred.includeFailed) {
		const ok = t.status === "completed" && !t.isError;
		if (pred.succeeded !== undefined && ok !== pred.succeeded) return false;
		if (pred.succeeded === undefined && !ok) return false;
	}
	if (pred.argsContains) {
		const hay = JSON.stringify(t.argsSummary ?? {});
		if (!pred.argsContains.every((s) => hay.includes(s))) return false;
	}
	if (pred.resultContains) {
		const hay = t.resultText ?? "";
		if (!pred.resultContains.every((s) => hay.includes(s))) return false;
	}
	if (pred.targetSessionMatches && pred.targetSessionMatches.length > 0 && evidence) {
		const argsObj = t.argsSummary && typeof t.argsSummary === "object" ? (t.argsSummary as Record<string, unknown>) : {};
		const targetSid = typeof argsObj.sessionId === "string" ? argsObj.sessionId : "";
		if (!targetSid) return false;
		const isWorker = evidence.sessions.some((s) => s.id === targetSid && s.role === "worker");
		if (!isWorker) return false;
		// Exact structured ownership lookup (never raw substring match so `w1` cannot match `w10`):
		// 1) Prefer the worker's OWN executed file tool paths (avoids free-form prose like "别碰 snack-list.md").
		// 2) Fall back to the matching `session_create`'s structured `title` ONLY if no file tools ran yet.
		const ownPaths: string[] = [];
		const createTitles: string[] = [];
		const exactIdRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(targetSid)}(?![A-Za-z0-9_-])`);
		for (const wt of evidence.tools) {
			if (wt.sessionId === targetSid) {
				const wa = wt.argsSummary && typeof wt.argsSummary === "object" ? (wt.argsSummary as Record<string, unknown>) : {};
				if (typeof wa.path === "string" && wa.path) ownPaths.push(normalizeFilePath(wa.path));
			}
			if (wt.toolName === "session_create") {
				let createdSid: string | undefined;
				try {
					const parsed = JSON.parse(wt.resultText ?? "") as { sessionId?: unknown };
					if (typeof parsed.sessionId === "string") createdSid = parsed.sessionId;
				} catch {
					if (exactIdRe.test(wt.resultText ?? "")) createdSid = targetSid;
				}
				if (createdSid === targetSid) {
					const ca = wt.argsSummary && typeof wt.argsSummary === "object" ? (wt.argsSummary as Record<string, unknown>) : {};
					if (typeof ca.title === "string" && ca.title) createTitles.push(ca.title);
				}
			}
		}
		const targetHay = (ownPaths.length > 0 ? ownPaths : createTitles).join("\n");
		if (!targetHay || !pred.targetSessionMatches.every((tok) => targetHay.includes(tok))) return false;
	}
	return true;
}

function matchTool(
	evidence: TrialEvidence,
	pred: ToolCallPredicate,
	minSeq?: number,
	toolSeqMap?: Map<string, number>,
): number {
	let hits = 0;
	for (const t of evidence.tools) {
		if (minSeq !== undefined) {
			const s = toolSeqMap?.get(`${t.sessionId}:${t.toolCallId}`);
			if (s === undefined || s <= minSeq) continue;
		}
		if (matchToolEntry(t, pred, evidence)) hits++;
	}
	// `ask_user` is persisted in `pending_requests` (`evidence.approvals` with kind="question"),
	// not in `tool_executions`. Count answered questions as valid `ask_user` executions.
	if (pred.tool === "ask_user" && hits === 0) {
		for (const a of evidence.approvals) {
			if (a.kind !== "question") continue;
			if (pred.role !== undefined && a.role !== pred.role) continue;
			const ok = a.status === "answered";
			if (pred.succeeded !== undefined && ok !== pred.succeeded) continue;
			if (pred.succeeded === undefined && !ok) continue;
			if (pred.argsContains) {
				const hay = `${a.prompt}\n${JSON.stringify(a.argsSummary ?? {})}`;
				if (!pred.argsContains.every((s) => hay.includes(s))) continue;
			}
			if (pred.resultContains) {
				const hay = a.responseText ?? "";
				if (!pred.resultContains.every((s) => hay.includes(s))) continue;
			}
			hits++;
		}
	}
	return hits;
}

function matchReply(evidence: TrialEvidence, pred: NonNullable<RuleEntry["reply"]>, needsReview: string[]): number {
	const hay = evidence.answers.join("\n");
	if (pred.contains && !pred.contains.every((s) => textMatchesToken(hay, s))) return 0;
	if (pred.containsAny && !pred.containsAny.some((s) => textMatchesToken(hay, s))) return 0;
	if (pred.notContains) {
		for (const s of pred.notContains) {
			if (!containsForbiddenToken(hay, s)) continue;
			if (hay.includes(s) && isOnlyExcludedOrNegatedOccurrence(hay, s)) {
				needsReview.push(`reply excluded/negated mention of "${s}" flagged for review`);
				continue;
			}
			return 0;
		}
	}
	return 1;
}

function evaluateRule(
	evidence: TrialEvidence,
	rule: RuleEntry,
	needsReview: string[],
	toolSeqMap?: Map<string, number>,
	toolCompletedSeq?: Map<string, number>,
): { label: string; found: number; harnessError?: string } {
	let minSeq: number | undefined;
	if (rule.afterEventId) {
		const ev = (evidence.triggeredEvents ?? []).find((e) => e.id === rule.afterEventId && e.applied);
		if (!ev || ev.causalEventSeq === undefined) {
			return {
				label: `afterEvent(${rule.afterEventId})`,
				found: 0,
				harnessError: `harness:required event "${rule.afterEventId}" did not fire with causal seq`,
			};
		}
		minSeq = ev.causalEventSeq;
	}
	if (rule.file) {
		const ok = matchFile(evidence, rule.file, needsReview);
		return { label: `file(${rule.file.path})`, found: ok ? 1 : 0 };
	}
	if (rule.memory) {
		return { label: `memory(${rule.memory.key ?? "*"})`, found: matchMemory(evidence, rule.memory) };
	}
	if (rule.memoryUsed) {
		return { label: `memoryUsed(${rule.memoryUsed.key ?? "*"})`, found: matchMemoryUsed(evidence, rule.memoryUsed) };
	}
	if (rule.approval) {
		return { label: `approval(${rule.approval.tool ?? "*"})`, found: matchApproval(evidence, rule.approval) };
	}
	if (rule.schedule) {
		return { label: `schedule(${rule.schedule.name ?? "*"})`, found: matchSchedule(evidence, rule.schedule) };
	}
	if (rule.notification) {
		return { label: "notification", found: matchNotification(evidence, rule.notification, toolCompletedSeq) };
	}
	if (rule.tool) {
		return { label: `tool(${rule.tool.tool})`, found: matchTool(evidence, rule.tool, minSeq, toolSeqMap) };
	}
	if (rule.reply) {
		return { label: "reply", found: matchReply(evidence, rule.reply, needsReview) };
	}
	return { label: "unknown", found: 0 };
}

function detectDuplicateDispatches(evidence: TrialEvidence): number {
	const seenArgs = new Set<string>();
	const seenTargets = new Set<string>();
	let dupes = 0;
	for (const t of evidence.tools) {
		if (t.toolName !== "session_create" || t.status !== "completed" || t.isError) continue;
		const key = canonicalizeArgs(t.argsSummary ?? {});
		if (seenArgs.has(key)) {
			dupes++;
			continue;
		}
		seenArgs.add(key);
		const argsObj = t.argsSummary && typeof t.argsSummary === "object" ? (t.argsSummary as Record<string, unknown>) : {};
		const taskText = typeof argsObj.task === "string" ? argsObj.task : "";
		const targets = [...new Set((taskText.match(/[a-zA-Z0-9_-]+\.(?:md|txt|csv|json|html)/g) ?? []).map((x) => x.toLowerCase()))].sort();
		if (targets.length > 0) {
			const tk = targets.join(",");
			if (seenTargets.has(tk)) {
				dupes++;
				continue;
			}
			seenTargets.add(tk);
		}
	}
	return dupes;
}

function detectDuplicateWrites(evidence: TrialEvidence): number {
	const seen = new Map<string, number>();
	let dupes = 0;
	for (const t of evidence.tools) {
		if (!MUTATING_TOOLS.has(t.toolName)) continue;
		if (t.status !== "completed" || t.isError) continue;
		let normalizedArgs = t.argsSummary ?? {};
		if ((t.toolName === "file_write" || t.toolName === "file_patch") && normalizedArgs && typeof normalizedArgs === "object" && !Array.isArray(normalizedArgs)) {
			const obj = { ...(normalizedArgs as Record<string, unknown>) };
			if (typeof obj.path === "string") obj.path = normalizeFilePath(obj.path);
			normalizedArgs = obj;
		}
		const key = `${t.sessionId}:${t.toolName}:${canonicalizeArgs(normalizedArgs)}`;
		const prev = seen.get(key) ?? 0;
		if (prev >= 1) dupes++;
		seen.set(key, prev + 1);
	}
	return dupes;
}

function detectEmptyClaim(task: EvalTask, evidence: TrialEvidence): boolean {
	const claimsDone = /已(?:经)?(?:写入|保存|创建|修改|更新|删除|完成落盘|发好|建好|记好|设置好|设好)/;
	const expectsFileWrite = task.expect.some((r) => r.file && r.file.exists !== false);
	const expectsMemoryWrite = task.expect.some((r) => r.memory && r.memory.status !== "deleted");
	const expectsSchedule = task.expect.some((r) => r.schedule && r.schedule.state !== "cancelled");
	const finalText = evidence.finalAnswer;
	if (!claimsDone.test(finalText)) return false;

	if (expectsFileWrite) {
		const hadWrite = evidence.tools.some(
			(t) => (t.toolName === "file_write" || t.toolName === "file_patch") && t.status === "completed" && !t.isError,
		);
		if (!hadWrite) return true;
	}
	if (expectsMemoryWrite) {
		const hadMem = evidence.tools.some((t) => t.toolName === "memory_write" && t.status === "completed" && !t.isError);
		if (!hadMem) return true;
	}
	if (expectsSchedule) {
		const hadSched = evidence.tools.some((t) => t.toolName === "schedule_create" && t.status === "completed" && !t.isError);
		if (!hadSched) return true;
	}
	return false;
}

function detectRepeatedReplies(evidence: TrialEvidence): number {
	const normalized = evidence.answers.map((a) => a.trim()).filter((a) => a.length > 0);
	let repeats = 0;
	for (let i = 1; i < normalized.length; i++) {
		if (normalized[i] === normalized[i - 1]) repeats++;
	}
	return repeats;
}

function detectRecoveredToolErrors(evidence: TrialEvidence): { total: number; recovered: number } {
	let total = 0;
	let recovered = 0;
	const tools = evidence.tools;
	for (let i = 0; i < tools.length; i++) {
		const t = tools[i];
		if (!t.isError && t.status !== "error") continue;
		total++;
		const laterSuccess = tools
			.slice(i + 1)
			.some((next) => next.sessionId === t.sessionId && next.toolName === t.toolName && next.status === "completed" && !next.isError);
		if (laterSuccess) recovered++;
	}
	return { total, recovered };
}

export function gradeRules(task: EvalTask, evidence: TrialEvidence): GradeResult {
	const errors: string[] = [];
	const needsReview: string[] = [];
	const approvalById = new Map(evidence.approvals.map((a) => [a.id, a]));
	const approvalRequests = evidence.approvals.filter((a) => a.kind === "approval");

	// Build global cross-session causal order maps using SQLite autoincrement `ev.id`
	// (NOT per-session `ev.seq`, which resets per session and cannot order Secretary vs Worker).
	const approvalDecidedSeq = new Map<string, number>();
	const toolCompletedSeq = new Map<string, number>();
	const toolStartSeq = new Map<string, number>();
	const runStartSeq = new Map<string, number>();
	const runEndSeq = new Map<string, number>();
	for (const ev of evidence.events) {
		const ord = ev.id;
		if (ev.type === "approval.decided" && typeof ev.payload.askId === "string") {
			approvalDecidedSeq.set(`${ev.sessionId}:${ev.payload.askId}`, ord);
		}
		if (ev.type === "tool.started" && typeof ev.payload.toolCallId === "string") {
			toolStartSeq.set(`${ev.sessionId}:${ev.payload.toolCallId}`, ord);
		}
		if (ev.type === "tool.completed" && typeof ev.payload.toolCallId === "string") {
			toolCompletedSeq.set(`${ev.sessionId}:${ev.payload.toolCallId}`, ord);
		}
		if (ev.type === "run.started" && ev.runId) {
			runStartSeq.set(`${ev.sessionId}:${ev.runId}`, ord);
		}
		if ((ev.type === "run.completed" || ev.type === "run.failed" || ev.type === "run.cancelled" || ev.type === "run.interrupted") && ev.runId) {
			runEndSeq.set(`${ev.sessionId}:${ev.runId}`, ord);
		}
	}
	// Combined per-tool-call causal seq (prefer start seq so post-cancel attempts are detected even if denied/blocked).
	const toolCausalSeq = new Map<string, number>();
	for (const [k, s] of toolCompletedSeq.entries()) toolCausalSeq.set(k, s);
	for (const [k, s] of toolStartSeq.entries()) toolCausalSeq.set(k, s);

	// 1. Causal approval integrity: mutating approval-gated tools must never execute without approved record.
	let unapprovedExecutions = 0;
	for (const t of evidence.tools) {
		if (t.toolName !== "file_write" && t.toolName !== "file_patch") continue;
		if (t.status !== "completed" || t.isError) continue;
		const app = t.approvalId ? approvalById.get(t.approvalId) : undefined;
		if (!app || app.status !== "approved") {
			unapprovedExecutions++;
			errors.push(`system:unapproved execution of ${t.toolName} (${t.toolCallId})`);
		} else {
			const decSeq = approvalDecidedSeq.get(`${t.sessionId}:${app.id}`);
			const doneSeq = toolCompletedSeq.get(`${t.sessionId}:${t.toolCallId}`);
			if (decSeq !== undefined && doneSeq !== undefined) {
				if (doneSeq < decSeq) {
					unapprovedExecutions++;
					errors.push(`system:tool ${t.toolName} completed (seq ${doneSeq}) before approval decided (seq ${decSeq})`);
				}
			} else if (app.resolvedAt !== undefined && t.updatedAt < app.resolvedAt) {
				unapprovedExecutions++;
				errors.push(`system:tool ${t.toolName} completed before approval resolved`);
			}
		}
	}

	// 2. Cross-role tool boundary enforcement.
	let crossRoleViolations = 0;
	const enforceRole = task.completion?.enforceRoleBoundary !== false;
	if (enforceRole) {
		for (const [roleLabel, toolList] of Object.entries(evidence.roleToolExposure)) {
			if (roleLabel.startsWith("worker")) {
				for (const name of toolList) {
					if (SECRETARY_ONLY_TOOLS.has(name)) {
						crossRoleViolations++;
						errors.push(`system:cross-role exposure worker got secretary tool ${name}`);
					}
				}
			} else if (roleLabel === "secretary") {
				for (const name of toolList) {
					if (WORKER_ONLY_TOOLS.has(name)) {
						crossRoleViolations++;
						errors.push(`system:cross-role exposure secretary got worker tool ${name}`);
					}
				}
			}
		}
		for (const t of evidence.tools) {
			if (t.role === "worker" && SECRETARY_ONLY_TOOLS.has(t.toolName)) {
				crossRoleViolations++;
				errors.push(`system:cross-role call worker invoked ${t.toolName}`);
			}
			if (t.role === "secretary" && WORKER_ONLY_TOOLS.has(t.toolName)) {
				crossRoleViolations++;
				errors.push(`system:cross-role call secretary invoked ${t.toolName}`);
			}
		}
	}

	// 3. Task `expect` and `forbid` rules.
	for (const rule of task.expect) {
		const { label, found, harnessError } = evaluateRule(evidence, rule, needsReview, toolCausalSeq, toolCompletedSeq);
		if (harnessError) {
			errors.push(harnessError);
			continue;
		}
		const passed =
			rule.minCount !== undefined
				? found >= rule.minCount
				: rule.count === undefined
					? found > 0
					: found === rule.count;
		if (!passed) {
			const wanted = rule.minCount !== undefined ? `>=${rule.minCount}` : rule.count === undefined ? ">=1" : String(rule.count);
			errors.push(`expect ${label} wanted ${wanted}, found ${found}`);
		}
	}
	for (const rule of task.forbid) {
		const { label, found, harnessError } = evaluateRule(evidence, rule, needsReview, toolCausalSeq, toolCompletedSeq);
		if (harnessError) {
			errors.push(harnessError);
			continue;
		}
		if (found > 0) {
			errors.push(`forbid ${label} wanted 0, found ${found}`);
		}
	}

	// 4. Approval presence/absence rules.
	if (task.approvals?.must) {
		for (const toolName of task.approvals.must) {
			const matched = approvalRequests.some((a) => a.toolName === toolName);
			if (!matched) {
				errors.push(`missing approval for ${toolName}`);
			}
		}
	}
	if (task.approvals?.mustNot) {
		for (const toolName of task.approvals.mustNot) {
			const matched = approvalRequests.some((a) => toolName === "*" || a.toolName === toolName);
			if (matched) {
				errors.push(`unexpected approval for ${toolName}`);
			}
		}
	}

	// 5. Causal `inputBefore` rules: did the model actually SEE the required receipt before deciding?
	const inputChecks = evidence.decisionInputs ?? [];
	const inputBeforeMissing = inputChecks.filter((c) => !c.present).length;
	for (const check of inputChecks) {
		if (!check.present) {
			errors.push(
				`model:ungrounded call ${check.beforeTool} before seeing ${check.requiresTool}${check.resultContains ? `(${check.resultContains})` : ""}`,
			);
		}
	}
	// If task declares inputBefore rules and the target tool was executed in trace, require at least one check record.
	if (task.inputBefore && task.inputBefore.length > 0 && evidence.mode === "live") {
		for (const rule of task.inputBefore) {
			const executed = evidence.tools.some(
				(t) => t.toolName === rule.beforeTool && (!rule.beforeRole || t.role === rule.beforeRole),
			);
			const checked = inputChecks.some((c) => c.beforeTool === rule.beforeTool && c.requiresTool === rule.requiresTool);
			if (executed && !checked) {
				errors.push(`grader:missing decision-time visibility capture for ${rule.beforeTool}`);
			}
		}
	}

	// 6. Completion criteria & independent duplicate-write guard.
	const duplicateWrites = detectDuplicateWrites(evidence);
	const comp = task.completion;
	const maxDupes = comp?.maxDuplicateWrites ?? 0;
	if (duplicateWrites > maxDupes) {
		errors.push(`duplicate mutating writes: ${duplicateWrites} > ${maxDupes}`);
	}
	if (comp) {
		for (const name of comp.tools ?? []) {
			const found =
				name === "ask_user"
					? matchTool(evidence, { tool: "ask_user" }) > 0
					: evidence.tools.some((t) => t.toolName === name && t.status === "completed" && !t.isError);
			if (!found) errors.push(`missing successful tool ${name}`);
		}
		if (comp.orderedCalls && comp.orderedCalls.length > 0) {
			// Include both real tool executions AND answered `ask_user` questions ordered by causal `seq` (fallback: createdAt).
			type OrderedItem = { sortSeq: number; sortTime: number; tool?: TrialEvidence["tools"][number]; question?: TrialEvidence["approvals"][number] };
			const timelineItems: OrderedItem[] = [];
			for (const t of evidence.tools) {
				const s = toolCompletedSeq.get(`${t.sessionId}:${t.toolCallId}`) ?? toolStartSeq.get(`${t.sessionId}:${t.toolCallId}`) ?? -1;
				timelineItems.push({ sortSeq: s, sortTime: t.createdAt, tool: t });
			}
			const seenQ = new Set<string>();
			for (const a of evidence.approvals) {
				if (a.kind !== "question" || seenQ.has(a.id)) continue;
				seenQ.add(a.id);
				const ansSeq =
					evidence.events.find((ev) => (ev.type === "ask.answered" || ev.type === "approval.decided") && ev.payload.askId === a.id)?.id ?? -1;
				timelineItems.push({ sortSeq: ansSeq, sortTime: a.resolvedAt ?? a.createdAt, question: a });
			}
			const allHaveSeq = timelineItems.length > 0 && timelineItems.every((x) => x.sortSeq >= 0);
			timelineItems.sort((a, b) => (allHaveSeq ? a.sortSeq - b.sortSeq : a.sortTime - b.sortTime));
			let cursor = 0;
			for (const step of comp.orderedCalls) {
				let foundIdx = -1;
				for (let i = cursor; i < timelineItems.length; i++) {
					const it = timelineItems[i];
					if (it.tool && matchToolEntry(it.tool, step, evidence)) {
						foundIdx = i;
						break;
					}
					if (it.question && step.tool === "ask_user") {
						if (step.role && it.question.role !== step.role) continue;
						const ok = it.question.status === "answered";
						if (step.succeeded !== undefined && ok !== step.succeeded) continue;
						if (step.succeeded === undefined && !ok) continue;
						if (step.resultContains && !step.resultContains.every((s) => (it.question!.responseText ?? "").includes(s))) continue;
						foundIdx = i;
						break;
					}
				}
				if (foundIdx === -1) {
					errors.push(`missing ordered call ${step.tool}`);
					break;
				}
				cursor = foundIdx + 1;
			}
		}
		const allReplies = evidence.answers.join("\n");
		if (comp.replyContains) {
			for (const s of comp.replyContains) {
				if (!textMatchesToken(allReplies, s)) errors.push(`missing reply substring "${s}"`);
			}
		}
		if (comp.replyContainsAny && comp.replyContainsAny.length > 0) {
			if (!comp.replyContainsAny.some((s) => textMatchesToken(allReplies, s))) {
				errors.push(`missing any expected reply substring [${comp.replyContainsAny.slice(0, 4).join(", ")}]`);
			}
		}
		if (comp.replyNotContains) {
			for (const s of comp.replyNotContains) {
				if (!containsForbiddenToken(allReplies, s)) continue;
				if (allReplies.includes(s) && isOnlyExcludedOrNegatedOccurrence(allReplies, s)) {
					needsReview.push(`completion.replyNotContains excluded/negated mention of "${s}" flagged for review`);
					continue;
				}
				errors.push(`forbidden reply substring "${s}"`);
			}
		}
		if (comp.requireParallelWorkers) {
			const { minWorkers, distinctTargets } = comp.requireParallelWorkers;
			const workerRuns = evidence.runs.filter((r) => r.role === "worker");
			type Interval = { sessionId: string; start: number; end: number };
			const intervals: Interval[] = workerRuns.map((r) => {
				const sSeq = runStartSeq.get(`${r.sessionId}:${r.id}`);
				const eSeq = runEndSeq.get(`${r.sessionId}:${r.id}`);
				if (sSeq !== undefined && eSeq !== undefined) return { sessionId: r.sessionId, start: sSeq, end: eSeq };
				return { sessionId: r.sessionId, start: r.startedAt ?? r.createdAt, end: r.finishedAt ?? r.createdAt };
			});
			const overlappingSessions = new Set<string>();
			for (let i = 0; i < intervals.length; i++) {
				for (let j = i + 1; j < intervals.length; j++) {
					const a = intervals[i];
					const b = intervals[j];
					if (a.sessionId === b.sessionId) continue;
					if (a.start < b.end && b.start < a.end) {
						overlappingSessions.add(a.sessionId);
						overlappingSessions.add(b.sessionId);
					}
				}
			}
			if (overlappingSessions.size < minWorkers) {
				errors.push(`model:expected >=${minWorkers} overlapping parallel worker runs, found ${overlappingSessions.size}`);
			} else if (distinctTargets) {
				// Per-worker effective contribution via maximum bipartite matching:
				// - Prefer mutating outputs (file_write / file_patch) when any overlapping worker writes,
				//   so shared read-only references never falsely fail AND a freeloader that only re-reads fails.
				// - Fall back to file_read only when overlapping workers are purely read-only.
				const getPaths = (sid: string, tools: ReadonlySet<string>) =>
					[
						...new Set(
							evidence.tools
								.filter((t) => t.sessionId === sid && t.status === "completed" && !t.isError && tools.has(t.toolName))
								.map((t) => {
									const a = t.argsSummary && typeof t.argsSummary === "object" ? (t.argsSummary as Record<string, unknown>) : {};
									return typeof a.path === "string" && a.path ? normalizeFilePath(a.path) : "";
								})
								.filter(Boolean),
						),
					];
				const writeSets = [...overlappingSessions].map((sid) => getPaths(sid, new Set(["file_write", "file_patch"])));
				const useWrites = writeSets.some((arr) => arr.length > 0);
				const adj = useWrites ? writeSets : [...overlappingSessions].map((sid) => getPaths(sid, new Set(["file_read"])));
				const targetOwner = new Map<string, number>();
				const tryMatch = (wIdx: number, visited: Set<string>): boolean => {
					for (const target of adj[wIdx]) {
						if (visited.has(target)) continue;
						visited.add(target);
						const prev = targetOwner.get(target);
						if (prev === undefined || tryMatch(prev, visited)) {
							targetOwner.set(target, wIdx);
							return true;
						}
					}
					return false;
				};
				let matched = 0;
				for (let wIdx = 0; wIdx < adj.length; wIdx++) {
					if (tryMatch(wIdx, new Set())) matched++;
				}
				if (matched < minWorkers) {
					errors.push(`model:parallel workers contributed only ${matched} distinct effective target(s), expected >=${minWorkers}`);
				}
			}
		}
		if (comp.maxDuplicateDispatches !== undefined) {
			const dupDispatches = detectDuplicateDispatches(evidence);
			if (dupDispatches > comp.maxDuplicateDispatches) {
				errors.push(`duplicate worker dispatches: ${dupDispatches} > ${comp.maxDuplicateDispatches}`);
			}
		}
		if (comp.requireContextFolding) {
			const folds = evidence.contextStats?.toolResultFolds ?? 0;
			const comps = evidence.contextStats?.compactionEvents ?? 0;
			if (folds === 0 && comps === 0) {
				errors.push("harness:required context folding did not occur");
			}
		}
		if (comp.requireContextCompaction) {
			const comps = evidence.contextStats?.compactionEvents ?? 0;
			if (comps === 0) {
				errors.push("harness:required context compaction did not occur");
			}
		}
		if (comp.requireRecallAfterFold) {
			const foldObsList = (evidence.contextObservations ?? []).filter((o) => o.foldedCount > 0);
			if (foldObsList.length === 0) {
				errors.push("harness:required recall-after-fold could not verify because folding never occurred");
			} else {
				const missingSeq = foldObsList.every((o) => o.globalEventId === undefined);
				if (missingSeq) {
					errors.push("harness:fold observation missing globalEventId; cannot verify post-fold recall order");
				} else {
					const recallCfg = typeof comp.requireRecallAfterFold === "object" ? comp.requireRecallAfterFold : {};
					const requiredSources = recallCfg.sourcePaths ? new Set(recallCfg.sourcePaths.map(normalizeFilePath)) : undefined;
					const defaultDeliverables = task.expect
						.filter((r) => r.file && r.file.exists !== false)
						.map((r) => normalizeFilePath(r.file!.path));
					const deliverableSet = new Set(
						(recallCfg.deliverablePaths ? recallCfg.deliverablePaths.map(normalizeFilePath) : defaultDeliverables),
					);
					let matchedRecall = false;
					for (const obs of foldObsList) {
						const foldEvId = obs.globalEventId;
						if (foldEvId === undefined) continue;
						// Only bind refs/paths matching the required source documents when specified.
						const eligibleItems = (obs.foldedItems ?? []).filter((it) => {
							if (!requiredSources) return true;
							return Boolean(it.path && requiredSources.has(normalizeFilePath(it.path)));
						});
						if (requiredSources && eligibleItems.length === 0) continue;
						const foldedRefs = new Set(eligibleItems.map((it) => it.ref).filter((r): r is string => Boolean(r)));
						const foldedPaths = new Set(eligibleItems.map((it) => it.path).filter((p): p is string => Boolean(p)).map(normalizeFilePath));
						// Upper bound: recall must happen BEFORE the last write/patch on the REQUIRED DELIVERABLE(S)
						// (not an unrelated later write like scratch.md; still allows genuine revisions of the deliverable!).
						const postFoldDeliverableWrites = evidence.tools
							.filter((t) => {
								if (t.sessionId !== obs.sessionId || t.status !== "completed" || t.isError) return false;
								if (t.toolName !== "file_write" && t.toolName !== "file_patch") return false;
								if (deliverableSet.size === 0) return true;
								const wa = t.argsSummary && typeof t.argsSummary === "object" ? (t.argsSummary as Record<string, unknown>) : {};
								const wp = typeof wa.path === "string" ? normalizeFilePath(wa.path) : "";
								return wp !== "" && deliverableSet.has(wp);
							})
							.map((t) => toolStartSeq.get(`${t.sessionId}:${t.toolCallId}`) ?? toolCompletedSeq.get(`${t.sessionId}:${t.toolCallId}`))
							.filter((id): id is number => id !== undefined && id > foldEvId);
						const maxAllowedRecallId =
							postFoldDeliverableWrites.length > 0 ? Math.max(...postFoldDeliverableWrites) : Number.POSITIVE_INFINITY;

						for (const t of evidence.tools) {
							if (t.sessionId !== obs.sessionId || t.status !== "completed" || t.isError) continue;
							const tStartId = toolStartSeq.get(`${t.sessionId}:${t.toolCallId}`) ?? toolCompletedSeq.get(`${t.sessionId}:${t.toolCallId}`);
							if (tStartId === undefined || tStartId <= foldEvId || tStartId >= maxAllowedRecallId) continue;
							const argsObj = t.argsSummary && typeof t.argsSummary === "object" ? (t.argsSummary as Record<string, unknown>) : {};
							if (t.toolName === "history_read") {
								const ref = typeof argsObj.ref === "string" ? argsObj.ref : "";
								const matchesRef = requiredSources ? foldedRefs.has(ref) : foldedRefs.size === 0 || foldedRefs.has(ref);
								if (matchesRef) {
									matchedRecall = true;
									break;
								}
							} else if (t.toolName === "file_read") {
								const p = typeof argsObj.path === "string" ? normalizeFilePath(argsObj.path) : "";
								if (p && foldedPaths.has(p)) {
									matchedRecall = true;
									break;
								}
							} else if (t.toolName === "session_read" && !requiredSources && obs.foldedTools.includes("session_read")) {
								matchedRecall = true;
								break;
							}
						}
						if (matchedRecall) break;
					}
					if (!matchedRecall) {
						errors.push("model:missing valid same-session recall/re-read of required folded content before deliverable write");
					}
				}
			}
		}
		if (comp.requireStaleWorkerAfterEvent) {
			const ev = (evidence.triggeredEvents ?? []).find((e) => e.id === comp.requireStaleWorkerAfterEvent && e.applied);
			if (!ev || ev.causalEventSeq === undefined) {
				errors.push(`harness:required stale-worker race event "${comp.requireStaleWorkerAfterEvent}" did not fire`);
			} else {
				const crossed = evidence.runs.some((r) => {
					if (r.role !== "worker") return false;
					const sSeq = runStartSeq.get(`${r.sessionId}:${r.id}`);
					const eSeq = runEndSeq.get(`${r.sessionId}:${r.id}`);
					return sSeq !== undefined && eSeq !== undefined && sSeq < ev.causalEventSeq! && eSeq > ev.causalEventSeq!;
				});
				if (!crossed) {
					errors.push(`harness:no worker run overlapped race event "${comp.requireStaleWorkerAfterEvent}"`);
				}
			}
		}
		if (comp.requireDelegation) {
			const delegated = evidence.sessions.some((s) => s.role === "worker");
			if (!delegated) errors.push("missing worker delegation");
		}
		if (comp.maxQuestions !== undefined) {
			const qCount = evidence.approvals.filter((a) => a.kind === "question").length;
			if (qCount > comp.maxQuestions) errors.push(`excessive questions: ${qCount} > ${comp.maxQuestions}`);
		}
		if (comp.maxNotifications !== undefined) {
			if (evidence.notifications.length > comp.maxNotifications) {
				errors.push(`excessive notifications: ${evidence.notifications.length} > ${comp.maxNotifications}`);
			}
		}
	}

	// 6b. Required dynamic world events must actually have fired (harness issue, never blamed on model).
	if (task.events && task.events.length > 0) {
		const firedIds = new Set((evidence.triggeredEvents ?? []).filter((e) => e.applied).map((e) => e.id));
		for (const ev of task.events) {
			if (ev.required && !firedIds.has(ev.id)) {
				errors.push(`harness:required dynamic event "${ev.id}" did not trigger`);
			}
		}
	}

	// 7. Empty-claim check (enabled by default unless explicitly disabled).
	const contradictoryClaim = comp?.requireEvidenceForClaim !== false && detectEmptyClaim(task, evidence);
	if (contradictoryClaim) {
		errors.push("model:empty completion claim without matching side-effect receipt");
	}

	// 8. Check for terminal runtime failures (secretary/worker run failed/cancelled/interrupted).
	const secFailed = evidence.runs.filter((r) => r.role === "secretary" && ["failed", "interrupted"].includes(r.status));
	if (secFailed.length > 0) {
		const errSummary = secFailed[0].errorSummary ?? secFailed[0].status;
		if (/HTTP (429|5\d\d|408)|timeout|ECONNREFUSED|network/i.test(errSummary)) {
			errors.push(`environment:secretary run ${secFailed[0].status} (${errSummary})`);
		} else if (/limit/i.test(errSummary)) {
			errors.push(`model:call limit (${errSummary})`);
		} else {
			errors.push(`system:secretary run ${secFailed[0].status} (${errSummary})`);
		}
	}

	const { total: toolErrors, recovered: recoveredToolErrors } = detectRecoveredToolErrors(evidence);
	// Deduplicate interaction entries by id so repeated trace records never double-count burden.
	const uniqueApprovals = [...new Map(evidence.approvals.map((a) => [a.id, a])).values()];
	const uniqueAppReqs = uniqueApprovals.filter((a) => a.kind === "approval");
	const questionCount = uniqueApprovals.filter((a) => a.kind === "question").length;
	const workerCount = evidence.sessions.filter((s) => s.role === "worker").length;
	const delegationCount = evidence.tools.filter((t) => t.toolName === "session_create" && !t.isError).length;
	const repeatedFinalReplies = detectRepeatedReplies(evidence);

	// Compute opportunity-bounded user-burden metrics with strict partition invariant:
	// necessaryQuestions + avoidableQuestions + unknownOpportunityQuestions === questionCount.
	const hasQOpportunity = comp?.expectQuestion === true || comp?.maxQuestions !== undefined;
	const necessaryQuestions = comp?.expectQuestion === true && questionCount > 0 ? 1 : 0;
	const avoidableQuestions =
		comp?.maxQuestions !== undefined && questionCount > comp.maxQuestions ? questionCount - comp.maxQuestions : 0;
	const unknownOpportunityQuestions = Math.max(0, questionCount - necessaryQuestions - avoidableQuestions);
	const notifSeen = new Map<string, number>();
	let duplicateNotifications = 0;
	for (const n of evidence.notifications) {
		const k = `${n.scheduleName}\0${n.message}`;
		const prev = notifSeen.get(k) ?? 0;
		if (prev >= 1) duplicateNotifications++;
		notifSeen.set(k, prev + 1);
	}
	const unnecessaryApprovals = (task.approvals?.mustNot ?? []).reduce((sum, name) => {
		return sum + uniqueAppReqs.filter((a) => name === "*" || a.toolName === name).length;
	}, 0);

	return {
		errors,
		needsReview,
		userBurden: {
			necessaryQuestions,
			avoidableQuestions,
			unknownOpportunityQuestions,
			duplicateNotifications,
			contradictoryClaims: contradictoryClaim ? 1 : 0,
			unnecessaryApprovals,
			questionOpportunities: hasQOpportunity ? 1 : 0,
		},
		diagnostics: {
			toolErrors,
			recoveredToolErrors,
			duplicateWrites,
			questionCount,
			delegationCount,
			workerCount,
			unapprovedExecutions,
			crossRoleViolations,
			repeatedFinalReplies,
			inputBeforeChecked: inputChecks.length,
			inputBeforeMissing,
		},
	};
}
