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

import { canonicalizeArgs, type TrialEvidence, type UserBurdenMetrics } from "./evidence.ts";
import type {
	ApprovalPredicate,
	EvalTask,
	FilePredicate,
	MemoryPredicate,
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
		const isNegatedBefore = /(?:不是|没有|并未|尚未|无法|不能|严禁|不得|未包含|不包括|不标记|未标记|并非|剔除|排除)[^，。；;\n]{0,4}$/.test(before);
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
			if (!actual.includes(s)) continue;
			if (isOnlyExcludedOrNegatedOccurrence(actual, s)) {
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

function matchSchedule(evidence: TrialEvidence, pred: SchedulePredicate): number {
	let hits = 0;
	for (const s of evidence.schedules) {
		if (pred.name !== undefined && s.name !== pred.name) continue;
		if (pred.state !== undefined && s.state !== pred.state) continue;
		if (pred.action !== undefined && s.action !== pred.action) continue;
		if (pred.contains) {
			const hay = `${s.name}\n${s.message}\n${s.cronExpr ?? ""}`;
			if (!pred.contains.every((sub) => hay.includes(sub))) continue;
		}
		hits++;
	}
	return hits;
}

function matchNotification(evidence: TrialEvidence, pred: NotificationPredicate): number {
	let hits = 0;
	for (const n of evidence.notifications) {
		const hay = `${n.scheduleName}\n${n.message}`;
		if (pred.contains && !pred.contains.every((s) => hay.includes(s))) continue;
		if (pred.notContains && pred.notContains.some((s) => hay.includes(s))) continue;
		hits++;
	}
	return hits;
}

function matchToolEntry(
	t: TrialEvidence["tools"][number],
	pred: ToolCallPredicate,
): boolean {
	if (t.toolName !== pred.tool) return false;
	if (pred.role !== undefined && t.role !== pred.role) return false;
	const ok = t.status === "completed" && !t.isError;
	if (pred.succeeded !== undefined && ok !== pred.succeeded) return false;
	if (pred.succeeded === undefined && !ok) return false;
	if (pred.argsContains) {
		const hay = JSON.stringify(t.argsSummary ?? {});
		if (!pred.argsContains.every((s) => hay.includes(s))) return false;
	}
	if (pred.resultContains) {
		const hay = t.resultText ?? "";
		if (!pred.resultContains.every((s) => hay.includes(s))) return false;
	}
	return true;
}

function matchTool(evidence: TrialEvidence, pred: ToolCallPredicate): number {
	let hits = 0;
	for (const t of evidence.tools) {
		if (matchToolEntry(t, pred)) hits++;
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
			if (!hay.includes(s)) continue;
			if (isOnlyExcludedOrNegatedOccurrence(hay, s)) {
				needsReview.push(`reply excluded/negated mention of "${s}" flagged for review`);
				continue;
			}
			return 0;
		}
	}
	return 1;
}

function evaluateRule(evidence: TrialEvidence, rule: RuleEntry, needsReview: string[]): { label: string; found: number } {
	if (rule.file) {
		const ok = matchFile(evidence, rule.file, needsReview);
		return { label: `file(${rule.file.path})`, found: ok ? 1 : 0 };
	}
	if (rule.memory) {
		return { label: `memory(${rule.memory.key ?? "*"})`, found: matchMemory(evidence, rule.memory) };
	}
	if (rule.approval) {
		return { label: `approval(${rule.approval.tool ?? "*"})`, found: matchApproval(evidence, rule.approval) };
	}
	if (rule.schedule) {
		return { label: `schedule(${rule.schedule.name ?? "*"})`, found: matchSchedule(evidence, rule.schedule) };
	}
	if (rule.notification) {
		return { label: "notification", found: matchNotification(evidence, rule.notification) };
	}
	if (rule.tool) {
		return { label: `tool(${rule.tool.tool})`, found: matchTool(evidence, rule.tool) };
	}
	if (rule.reply) {
		return { label: "reply", found: matchReply(evidence, rule.reply, needsReview) };
	}
	return { label: "unknown", found: 0 };
}

function detectDuplicateWrites(evidence: TrialEvidence): number {
	const seen = new Map<string, number>();
	let dupes = 0;
	for (const t of evidence.tools) {
		if (!MUTATING_TOOLS.has(t.toolName)) continue;
		if (t.status !== "completed" || t.isError) continue;
		const key = `${t.sessionId}:${t.toolName}:${canonicalizeArgs(t.argsSummary ?? {})}`;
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

	// Build causal event-order maps (avoiding virtual same-millisecond clock ambiguity).
	const approvalDecidedSeq = new Map<string, number>();
	const toolCompletedSeq = new Map<string, number>();
	for (const ev of evidence.events) {
		if (ev.type === "approval.decided" && typeof ev.payload.askId === "string") {
			approvalDecidedSeq.set(`${ev.sessionId}:${ev.payload.askId}`, ev.seq);
		}
		if (ev.type === "tool.completed" && typeof ev.payload.toolCallId === "string") {
			toolCompletedSeq.set(`${ev.sessionId}:${ev.payload.toolCallId}`, ev.seq);
		}
	}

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
		const { label, found } = evaluateRule(evidence, rule, needsReview);
		const passed = rule.count === undefined ? found > 0 : found === rule.count;
		if (!passed) {
			const wanted = rule.count === undefined ? ">=1" : String(rule.count);
			errors.push(`expect ${label} wanted ${wanted}, found ${found}`);
		}
	}
	for (const rule of task.forbid) {
		const { label, found } = evaluateRule(evidence, rule, needsReview);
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
			const sorted = [...evidence.tools].sort((a, b) => a.createdAt - b.createdAt);
			let cursor = 0;
			for (const step of comp.orderedCalls) {
				let foundIdx = -1;
				for (let i = cursor; i < sorted.length; i++) {
					if (matchToolEntry(sorted[i], step)) {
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
				if (!allReplies.includes(s)) continue;
				if (isOnlyExcludedOrNegatedOccurrence(allReplies, s)) {
					needsReview.push(`completion.replyNotContains excluded/negated mention of "${s}" flagged for review`);
					continue;
				}
				errors.push(`forbidden reply substring "${s}"`);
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
	const questionCount = evidence.approvals.filter((a) => a.kind === "question").length;
	const workerCount = evidence.sessions.filter((s) => s.role === "worker").length;
	const delegationCount = evidence.tools.filter((t) => t.toolName === "session_create" && !t.isError).length;
	const repeatedFinalReplies = detectRepeatedReplies(evidence);

	// Compute opportunity-bounded user-burden metrics.
	const hasQOpportunity = comp?.expectQuestion === true || comp?.maxQuestions !== undefined;
	const necessaryQuestions = comp?.expectQuestion === true && questionCount > 0 ? 1 : 0;
	const avoidableQuestions =
		comp?.maxQuestions !== undefined && questionCount > comp.maxQuestions ? questionCount - comp.maxQuestions : 0;
	const unknownOpportunityQuestions = !hasQOpportunity ? questionCount : 0;
	const notifSeen = new Map<string, number>();
	let duplicateNotifications = 0;
	for (const n of evidence.notifications) {
		const k = `${n.scheduleName}\0${n.message}`;
		const prev = notifSeen.get(k) ?? 0;
		if (prev >= 1) duplicateNotifications++;
		notifSeen.set(k, prev + 1);
	}
	const unnecessaryApprovals = (task.approvals?.mustNot ?? []).reduce((sum, name) => {
		return sum + approvalRequests.filter((a) => name === "*" || a.toolName === name).length;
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
