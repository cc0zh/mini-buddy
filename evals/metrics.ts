/**
 * Task-weighted reliability metrics with paired bootstrap 95% confidence intervals over tasks.
 * Explicitly separates:
 * - autonomous live results vs offline-scripted smoke runs
 * - passed vs failed vs errored/blocked (never mixes exceptions with passes)
 * - denominators, untested/skipped items, latency, and token usage
 */

import type { FailureLabel } from "./attribution.ts";
import type { UserBurdenMetrics } from "./evidence.ts";
import type { EventStats, GradeResult } from "./grade.ts";
import type { SemanticVerdict } from "./grader.ts";
import type { UsageTotals } from "./model.ts";
import type { LatencyQuantileStats } from "./observability.ts";

export type TrialVerdictStatus =
	| "pass"
	| "fail"
	| "error"
	| "unverified_semantic"
	| "needs_review"
	| "unsupported"
	| "insufficient_evidence";

export interface TrialRecord {
	taskId: string;
	suite?: string;
	family: string;
	pair?: string;
	variant?: string;
	category: string;
	index: number;
	mode: "live" | "offline-scripted";
	modelId: string;
	/** Hard rule pass (independent of semantic judge and blocking review flags). */
	rulePassed?: boolean;
	/** Full business pass: hard rules passed AND required semantic passed AND no blocking needsReview. */
	passed: boolean;
	/** Mutually exclusive classification status. */
	verdictStatus?: TrialVerdictStatus;
	/** True when trial crashed or hit environment/grader block (distinct from model failure). */
	errored: boolean;
	/** True when trial lacks valid semantic verdict, has blocking needsReview, or lacks offline script support. */
	insufficientEvidence?: boolean;
	label: FailureLabel | null;
	actor: string | null;
	reason?: string;
	errors: string[];
	needsReview?: string[];
	semantic: SemanticVerdict;
	userBurden?: UserBurdenMetrics;
	eventStats?: EventStats;
	missingTurnReply?: boolean;
	diagnostics: GradeResult["diagnostics"];
	durationMs: number;
	usage: UsageTotals;
	judgeUsage: UsageTotals;
	/** Dual outcome: task reached terminal completed state within time/budget without timeout/error. */
	finishedOnTime?: boolean;
	/** Dual outcome: actual disk `writeFiles` satisfied frozen file predicates (independent of answer phrasing or timeout). */
	filesCorrect?: boolean;
}

export interface UnjudgedBreakdown {
	error: number;
	unverifiedSemantic: number;
	needsReview: number;
	unsupported: number;
	insufficientEvidence: number;
}

export interface ScoreWithCI {
	value: number;
	low: number;
	high: number;
}

export function trialSlotKey(suite: string | undefined, taskId: string, index: number): string {
	return `${suite ?? ""}:${taskId}#${index}`;
}

export function taskGroupKey(suite: string | undefined, taskId: string): string {
	return `${suite ?? ""}:${taskId}`;
}

export interface JudgeUsageBreakdown {
	verifiedUnique: UsageTotals;
	legacyUnverified: UsageTotals;
	fullyDeduped: boolean;
}

export interface SuiteMetrics {
	mode: "live" | "offline-scripted" | "mixed";
	tasks: number;
	k: number;
	balanced: boolean;
	plannedTrials: number;
	totalTrials: number;
	gradableTrials: number;
	missingSlots: number;
	duplicateTrials: number;
	missingTurnTrials: number;
	completeKTasks: number;
	coverage: number;
	rulePassedTrials: number;
	passedTrials: number;
	failedTrials: number;
	erroredTrials: number;
	insufficientEvidenceTrials: number;
	untestedTasks: number;
	needsReviewTrials: number;
	unjudgedBreakdown: UnjudgedBreakdown;
	eventTotals: EventStats;
	pass1: ScoreWithCI | null;
	passK: ScoreWithCI | null;
	anyPassK: ScoreWithCI | null;
	failures: Record<string, number>;
	avgDurationMs: number;
	totalUsage: UsageTotals;
	totalJudgeUsage: UsageTotals;
	judgeUsageDeduped?: boolean;
	judgeUsageBreakdown?: JudgeUsageBreakdown;
	userBurdenTotals?: UserBurdenMetrics;
	pairedContrasts: Array<{
		pair: string;
		controlPass: number;
		variantPass: number;
		totalPairs: number;
		bothPass: number;
	}>;
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export function zeroUsage(): UsageTotals {
	return {
		requests: 0,
		failedRequests: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 0,
		unknownUsageCount: 0,
		totalDurationMs: 0,
		requestBytes: 0,
		longCacheFieldCount: 0,
	};
}

export function addUsage(a: UsageTotals, b: UsageTotals): UsageTotals {
	return {
		requests: a.requests + b.requests,
		failedRequests: a.failedRequests + b.failedRequests,
		inputTokens: a.inputTokens + b.inputTokens,
		outputTokens: a.outputTokens + b.outputTokens,
		cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
		cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
		totalTokens: a.totalTokens + b.totalTokens,
		unknownUsageCount: a.unknownUsageCount + b.unknownUsageCount,
		totalDurationMs: a.totalDurationMs + b.totalDurationMs,
		requestBytes: a.requestBytes + b.requestBytes,
		longCacheFieldCount: a.longCacheFieldCount + b.longCacheFieldCount,
	};
}

export function computeMetrics(
	rows: readonly TrialRecord[],
	untestedTasks = 0,
	seed = 42,
	plannedTrialsOverride?: number,
	extra?: {
		duplicateTrials?: number;
		judgeUsageDeduped?: boolean;
		totalJudgeUsageOverride?: UsageTotals;
		judgeUsageBreakdown?: JudgeUsageBreakdown;
	},
): SuiteMetrics {
	const zeroEvents: EventStats = {
		requiredEvents: 0,
		appliedEvents: 0,
		preconditionUnmetEvents: 0,
		injectionFailedEvents: 0,
		missingOrderEvents: 0,
	};
	const zeroUnjudged: UnjudgedBreakdown = {
		error: 0,
		unverifiedSemantic: 0,
		needsReview: 0,
		unsupported: 0,
		insufficientEvidence: 0,
	};
	if (rows.length === 0) {
		const plannedTrials = plannedTrialsOverride ?? 0;
		return {
			mode: "live",
			tasks: 0,
			k: 0,
			balanced: true,
			plannedTrials,
			totalTrials: 0,
			gradableTrials: 0,
			missingSlots: plannedTrials,
			duplicateTrials: extra?.duplicateTrials ?? 0,
			missingTurnTrials: 0,
			completeKTasks: 0,
			coverage: 0,
			rulePassedTrials: 0,
			passedTrials: 0,
			failedTrials: 0,
			erroredTrials: 0,
			insufficientEvidenceTrials: 0,
			untestedTasks,
			needsReviewTrials: 0,
			unjudgedBreakdown: zeroUnjudged,
			eventTotals: zeroEvents,
			pass1: null,
			passK: null,
			anyPassK: null,
			failures: {},
			avgDurationMs: 0,
			totalUsage: zeroUsage(),
			totalJudgeUsage: extra?.totalJudgeUsageOverride ?? zeroUsage(),
			...(extra?.judgeUsageDeduped !== undefined ? { judgeUsageDeduped: extra.judgeUsageDeduped } : {}),
			pairedContrasts: [],
		};
	}
	const modes = new Set(rows.map((r) => r.mode));
	const mode: SuiteMetrics["mode"] = modes.size === 1 ? [...modes][0] : "mixed";

	const orderedRows = [...rows].sort(
		(a, b) => (a.suite ?? "").localeCompare(b.suite ?? "") || a.taskId.localeCompare(b.taskId) || a.index - b.index,
	);
	// Strictly deduplicate by (suite, taskId, index) so duplicate entries NEVER pollute denominators or rates.
	const seenSlotKeys = new Set<string>();
	const uniqueRows: TrialRecord[] = [];
	let detectedDuplicates = 0;
	for (const r of orderedRows) {
		const slotKey = trialSlotKey(r.suite, r.taskId, r.index);
		if (seenSlotKeys.has(slotKey)) {
			detectedDuplicates++;
			continue;
		}
		seenSlotKeys.add(slotKey);
		uniqueRows.push(r);
	}
	const byTask = new Map<string, TrialRecord[]>();
	for (const r of uniqueRows) {
		const tk = taskGroupKey(r.suite, r.taskId);
		const list = byTask.get(tk) ?? [];
		list.push(r);
		byTask.set(tk, list);
	}
	const counts = [...byTask.values()].map((g) => g.length);
	const maxK = Math.max(...counts);
	const minK = Math.min(...counts);
	const balanced = minK === maxK;
	const plannedTrials = plannedTrialsOverride ?? byTask.size * maxK;
	const missingSlots = Math.max(0, plannedTrials - uniqueRows.length);

	// Only include unique gradable trials (not errored/blocked, not insufficient-evidence/unsupported) in pass^1, pass^k & anyPassK.
	const gradableRows = uniqueRows.filter((r) => !r.errored && !r.insufficientEvidence);
	const gradableByTask = new Map<string, TrialRecord[]>();
	for (const r of gradableRows) {
		const tk = taskGroupKey(r.suite, r.taskId);
		const list = gradableByTask.get(tk) ?? [];
		list.push(r);
		gradableByTask.set(tk, list);
	}

	const rng = mulberry32(seed);
	const draws = 1000;
	const p1Samples = [...gradableByTask.values()].map((group) => group.filter((r) => r.passed).length / group.length);
	const completeKGroups = [...gradableByTask.values()].filter((group) => group.length === maxK);
	const pkSamples = completeKGroups.map((group) => (group.every((r) => r.passed) ? 1 : 0));
	const anyPkSamples = completeKGroups.map((group) => (group.some((r) => r.passed) ? 1 : 0));

	const drawIndices = (n: number): number[][] => {
		const out: number[][] = [];
		for (let i = 0; i < draws; i++) {
			const batch: number[] = [];
			for (let j = 0; j < n; j++) batch.push(Math.floor(rng() * n));
			out.push(batch);
		}
		return out;
	};
	const bootstrapWithIndices = (samples: number[], indices: number[][]): ScoreWithCI | null => {
		if (samples.length === 0) return null;
		const vals = indices.map((batch) => batch.reduce((acc, idx) => acc + samples[idx], 0) / batch.length);
		vals.sort((a, b) => a - b);
		const mean = samples.reduce((acc, s) => acc + s, 0) / samples.length;
		return { value: mean, low: vals[24], high: vals[974] };
	};
	const sharedP1Indices = p1Samples.length > 0 ? drawIndices(p1Samples.length) : [];
	const pkIndices =
		pkSamples.length === p1Samples.length && balanced ? sharedP1Indices : pkSamples.length > 0 ? drawIndices(pkSamples.length) : [];
	const pass1 = bootstrapWithIndices(p1Samples, sharedP1Indices);
	const passK = bootstrapWithIndices(pkSamples, pkIndices);
	const anyPassK = bootstrapWithIndices(anyPkSamples, pkIndices);

	const failures: Record<string, number> = {};
	let rulePassedTrials = 0;
	let passedTrials = 0;
	let failedTrials = 0;
	let erroredTrials = 0;
	let insufficientEvidenceTrials = 0;
	let needsReviewTrials = 0;
	let missingTurnTrials = 0;
	let totalDurationMs = 0;
	let totalUsage = zeroUsage();
	let totalJudgeUsage = zeroUsage();
	let hasBurden = false;
	const unjudgedBreakdown: UnjudgedBreakdown = { ...zeroUnjudged };
	const eventTotals: EventStats = { ...zeroEvents };
	const userBurdenTotals: UserBurdenMetrics = {
		necessaryQuestions: 0,
		avoidableQuestions: 0,
		unknownOpportunityQuestions: 0,
		duplicateNotifications: 0,
		contradictoryClaims: 0,
		unnecessaryApprovals: 0,
		questionOpportunities: 0,
	};

	for (const r of uniqueRows) {
		if (r.rulePassed) rulePassedTrials++;
		if (r.missingTurnReply) missingTurnTrials++;
		if (r.insufficientEvidence) {
			insufficientEvidenceTrials++;
			if (r.verdictStatus === "unverified_semantic") unjudgedBreakdown.unverifiedSemantic++;
			else if (r.verdictStatus === "needs_review") unjudgedBreakdown.needsReview++;
			else if (r.verdictStatus === "unsupported") unjudgedBreakdown.unsupported++;
			else unjudgedBreakdown.insufficientEvidence++;
		} else if (r.errored) {
			erroredTrials++;
			unjudgedBreakdown.error++;
		} else if (r.passed) {
			passedTrials++;
		} else {
			failedTrials++;
		}
		if ((r.needsReview?.length ?? 0) > 0) needsReviewTrials++;
		if (r.label) failures[r.label] = (failures[r.label] ?? 0) + 1;
		totalDurationMs += r.durationMs;
		totalUsage = addUsage(totalUsage, r.usage);
		if (!extra?.totalJudgeUsageOverride) {
			totalJudgeUsage = addUsage(totalJudgeUsage, r.judgeUsage);
		}
		if (r.eventStats) {
			eventTotals.requiredEvents += r.eventStats.requiredEvents;
			eventTotals.appliedEvents += r.eventStats.appliedEvents;
			eventTotals.preconditionUnmetEvents += r.eventStats.preconditionUnmetEvents;
			eventTotals.injectionFailedEvents += r.eventStats.injectionFailedEvents;
			eventTotals.missingOrderEvents += r.eventStats.missingOrderEvents;
		}
		if (r.userBurden) {
			hasBurden = true;
			userBurdenTotals.necessaryQuestions += r.userBurden.necessaryQuestions;
			userBurdenTotals.avoidableQuestions += r.userBurden.avoidableQuestions;
			userBurdenTotals.unknownOpportunityQuestions += r.userBurden.unknownOpportunityQuestions;
			userBurdenTotals.duplicateNotifications += r.userBurden.duplicateNotifications;
			userBurdenTotals.contradictoryClaims += r.userBurden.contradictoryClaims;
			userBurdenTotals.unnecessaryApprovals += r.userBurden.unnecessaryApprovals;
			userBurdenTotals.questionOpportunities += r.userBurden.questionOpportunities;
		}
	}
	if (extra?.totalJudgeUsageOverride) {
		totalJudgeUsage = extra.totalJudgeUsageOverride;
	}

	// Paired contrast summary (scoped by suite + pair + index; only unique gradable pairs).
	const pairMap = new Map<string, Map<number, { control?: boolean; variant?: boolean }>>();
	for (const r of gradableRows) {
		if (!r.pair) continue;
		const pk = `${r.suite ?? ""}:${r.pair}`;
		const byIdx = pairMap.get(pk) ?? new Map<number, { control?: boolean; variant?: boolean }>();
		const slot = byIdx.get(r.index) ?? {};
		if (r.variant === "control") slot.control = r.passed;
		else if (r.variant === "variant") slot.variant = r.passed;
		byIdx.set(r.index, slot);
		pairMap.set(pk, byIdx);
	}
	const pairedContrasts: SuiteMetrics["pairedContrasts"] = [];
	for (const [pairKey, byIdx] of [...pairMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		const displayPair = pairKey.includes(":") ? pairKey.slice(pairKey.indexOf(":") + 1) : pairKey;
		let totalPairs = 0;
		let controlPass = 0;
		let variantPass = 0;
		let bothPass = 0;
		for (const slot of byIdx.values()) {
			if (slot.control === undefined || slot.variant === undefined) continue;
			totalPairs++;
			if (slot.control) controlPass++;
			if (slot.variant) variantPass++;
			if (slot.control && slot.variant) bothPass++;
		}
		if (totalPairs > 0) {
			pairedContrasts.push({ pair: displayPair, controlPass, variantPass, totalPairs, bothPass });
		}
	}

	return {
		mode,
		tasks: byTask.size,
		k: maxK,
		balanced,
		plannedTrials,
		totalTrials: uniqueRows.length,
		gradableTrials: gradableRows.length,
		missingSlots,
		duplicateTrials: extra?.duplicateTrials ?? detectedDuplicates,
		missingTurnTrials,
		completeKTasks: completeKGroups.length,
		coverage: plannedTrials > 0 ? gradableRows.length / plannedTrials : 0,
		rulePassedTrials,
		passedTrials,
		failedTrials,
		erroredTrials,
		insufficientEvidenceTrials,
		untestedTasks,
		needsReviewTrials,
		unjudgedBreakdown,
		eventTotals,
		pass1,
		passK,
		anyPassK,
		failures,
		avgDurationMs: Math.round(totalDurationMs / uniqueRows.length),
		totalUsage,
		totalJudgeUsage,
		...(extra?.judgeUsageDeduped !== undefined ? { judgeUsageDeduped: extra.judgeUsageDeduped } : {}),
		...(extra?.judgeUsageBreakdown ? { judgeUsageBreakdown: extra.judgeUsageBreakdown } : {}),
		...(hasBurden ? { userBurdenTotals } : {}),
		pairedContrasts,
	};
}

function pct(v: number): string {
	return `${(v * 100).toFixed(1)}%`;
}

function fmtScore(s: ScoreWithCI | null): string {
	if (!s) return "N/A（分母为 0 或无完整 k）";
	return `${pct(s.value)} (95% CI ${pct(s.low)} – ${pct(s.high)})`;
}

export interface RunExecutionMeta {
	jobs: number;
	effectiveConcurrency: number;
	peakInFlight: number;
	wallClockMs: number;
	aborted: boolean;
	maxConcurrentRunsPerTrial: number;
}

export interface RunReportData {
	suite: string;
	split: string;
	mode: "live" | "offline-scripted";
	regrade?: boolean;
	/** Explicit judge provenance so live rejudges are never mislabeled as offline replays. */
	judgeSource?: "online_new" | "offline_replay" | "saved_legacy" | "mixed" | "none";
	newJudgeHttpRequests?: number;
	reusedVerdictCount?: number;
	calibrationReusedCount?: number;
	newCalibrationHttpRequests?: number;
	model: string;
	graderModel?: string;
	sameModelGrader?: boolean;
	commit: string;
	commitSource?: "explicit" | "git" | "missing";
	date: string;
	evalProfile?: string;
	ptcMode?: string;
	subagentMode?: string;
	desktopParityDiff?: string[];
	latencyStats?: LatencyQuantileStats;
	dualOutcomes?: {
		finishedOnTimePassed: number;
		filesCorrectPassed: number;
		filesCorrectUnknown?: number;
		bothPassed: number;
		total: number;
	};
	execution?: RunExecutionMeta;
	skipped: string[];
	unverified: string[];
	metrics: SuiteMetrics;
	groupMetrics?: Record<string, SuiteMetrics>;
	runs: TrialRecord[];
}

function formatTaskOutcomeCell(group: readonly TrialRecord[]): string {
	const gradable = group.filter((r) => !r.errored && !r.insufficientEvidence);
	const passCount = gradable.filter((r) => r.passed).length;
	const unjudged = group.length - gradable.length;
	if (gradable.length === 0) {
		const tags = [...new Set(group.map((r) => r.verdictStatus ?? (r.errored ? "error" : "unjudged")))].join(",");
		return `未判(${tags})`;
	}
	if (unjudged > 0) {
		return `${passCount}/${gradable.length}（未判 ${unjudged}）`;
	}
	return `${passCount}/${gradable.length}`;
}

export function renderMarkdownReport(data: RunReportData): string {
	const m = data.metrics;
	const modeLabel = data.mode === "live" ? "自主真实模型评测 (live)" : "离线脚本回归 (offline-scripted — 不计入自主成绩)";
	const usedSemanticRows = data.runs.filter((r) => r.semantic.status !== "skipped" && r.semantic.status !== "not_triggered");
	const hasSavedJudgeEvidence = usedSemanticRows.length > 0 || m.totalJudgeUsage.requests > 0;
	let judgeLine: string;
	if (data.judgeSource === "online_new") {
		const newReqs = data.newJudgeHttpRequests ?? m.totalJudgeUsage.requests;
		const calNote =
			data.calibrationReusedCount !== undefined || data.newCalibrationHttpRequests !== undefined
				? `，复用校准=${data.calibrationReusedCount ?? 0}，新增校准=${data.newCalibrationHttpRequests ?? 0}`
				: "";
		const modelPart = data.graderModel ? `\`${data.graderModel}\`` : "未知型号";
		judgeLine = `${modelPart}（在线新增裁判调用=${newReqs}，复用历史判决=0${calNote}${data.sameModelGrader ? "；同型号隔离上下文，已在报告明示" : ""}）`;
	} else if (data.judgeSource === "mixed") {
		judgeLine = `${data.graderModel ? `\`${data.graderModel}\`` : "未知型号"}（混合来源：新增裁判调用=${data.newJudgeHttpRequests ?? 0}，复用历史判决=${data.reusedVerdictCount ?? 0}）`;
	} else if (data.judgeSource === "offline_replay") {
		const histNote =
			m.totalJudgeUsage.requests > 0
				? `已录历史请求=${m.totalJudgeUsage.requests}`
				: "原切片未含历史裁判请求计数（未知）";
		judgeLine = `离线回放已保存语义判决（新增裁判调用=0，回放判决=${data.reusedVerdictCount ?? usedSemanticRows.length}，${histNote}${data.graderModel ? `，型号=\`${data.graderModel}\`` : ""}）`;
	} else if (data.judgeSource === "none") {
		judgeLine = "未启用（新增裁判调用=0）";
	} else if (data.regrade && !(data.newJudgeHttpRequests && data.newJudgeHttpRequests > 0)) {
		if (hasSavedJudgeEvidence) {
			const sameFlags = [...new Set(usedSemanticRows.map((r) => r.semantic.sameModelGrader))];
			const sameNote =
				sameFlags.length === 1
					? sameFlags[0]
						? "同型号=true"
						: "同型号=false"
					: sameFlags.length > 1
						? "同型号=混合"
						: "同型号=未知";
			const modelNote = data.graderModel ? `，型号=\`${data.graderModel}\`` : "，历史裁判型号未在轨迹中记录";
			judgeLine = `复用已保存的历史语义判决（本次离线重判未新增裁判调用；已存非跳过判决=${usedSemanticRows.length}，已录历史请求=${m.totalJudgeUsage.requests}，${sameNote}${modelNote}）`;
		} else {
			judgeLine = "未启用（本次离线重判未新增裁判调用）";
		}
	} else if (data.regrade && data.newJudgeHttpRequests && data.newJudgeHttpRequests > 0) {
		judgeLine = `${data.graderModel ? `\`${data.graderModel}\`` : "未知型号"}（重判在线新增裁判调用=${data.newJudgeHttpRequests}，复用历史判决=${data.reusedVerdictCount ?? 0}）`;
	} else {
		judgeLine = data.graderModel
			? `\`${data.graderModel}\`${data.sameModelGrader ? "（同型号隔离上下文，已在报告明示）" : ""}`
			: "未启用";
	}
	const judgeUsageNote = m.judgeUsageBreakdown
		? m.judgeUsageBreakdown.legacyUnverified.requests > 0
			? `，已核实唯一=${m.judgeUsageBreakdown.verifiedUnique.requests} + 旧未核实聚合=${m.judgeUsageBreakdown.legacyUnverified.requests}，不可冒称全为唯一请求`
			: "，已按唯一调用去重"
		: m.judgeUsageDeduped === true
			? "，已按唯一调用去重"
			: m.judgeUsageDeduped === false
				? "，历史切片未含唯一调用ID"
				: "";
	const lines: string[] = [
		`# ${data.suite} / ${data.split}`,
		"",
		`- 模式：${modeLabel}`,
		`- 日期：${data.date}`,
		`- 提交：\`${data.commit}\`${data.commitSource ? `（来源：${data.commitSource}）` : ""}`,
		...(data.evalProfile
			? [
					`- 装配配置：profile=\`${data.evalProfile}\`${data.ptcMode ? `，ptc=${data.ptcMode}` : ""}${data.subagentMode ? `，subagent=${data.subagentMode}` : ""}`,
				]
			: []),
		`- 被测模型：\`${data.model}\``,
		`- 语义裁判：${judgeLine}`,
		`- 分母：计划 ${m.plannedTrials} / 实录 ${m.totalTrials} / 可判 ${m.gradableTrials} / 缺槽 ${m.missingSlots} / 重复 ${m.duplicateTrials} / 漏轮 ${m.missingTurnTrials}（覆盖率 ${pct(m.coverage)}${m.balanced ? "" : "，**k 不完整**"}）`,
		`- 细分：规则通过 ${m.rulePassedTrials} / 最终通过 ${m.passedTrials} / 失败 ${m.failedTrials} / 环境或裁判异常 ${m.erroredTrials} / 证据不足或未判 ${m.insufficientEvidenceTrials}（未判语义=${m.unjudgedBreakdown.unverifiedSemantic}，待复核=${m.unjudgedBreakdown.needsReview}，未支持=${m.unjudgedBreakdown.unsupported}，其他证据不足=${m.unjudgedBreakdown.insufficientEvidence}）/ 未测 ${m.untestedTasks}`,
		"",
		`> **pass^1** (按题等权): ${fmtScore(m.pass1)}`,
		`> **pass^k** (完整 ${m.k} 次全过，分母 ${m.completeKTasks}/${m.tasks} 题): ${fmtScore(m.passK)}`,
		`> **any@k** (完整 ${m.k} 次至少 1 次通过，分母 ${m.completeKTasks}/${m.tasks} 题): ${fmtScore(m.anyPassK)}`,
		"",
		`- 失败归因分布：${Object.entries(m.failures).map(([k, v]) => `${k}=${v}`).join("，") || "无"}`,
		`- 动态事件分母：必需=${m.eventTotals.requiredEvents}，已触发=${m.eventTotals.appliedEvents}，前置未达=${m.eventTotals.preconditionUnmetEvents}，注入失败=${m.eventTotals.injectionFailedEvents}，缺序=${m.eventTotals.missingOrderEvents}`,
		`- 平均时延：${m.avgDurationMs} ms`,
		...(data.latencyStats
			? [
					`- 时延分位（算法 \`${data.latencyStats.algorithm}\`，n=${data.latencyStats.n}，排除 0ms 超时占位=${data.latencyStats.excludedZeroCount}，排除无效=${data.latencyStats.excludedInvalidCount}）：P50=${data.latencyStats.p50Ms ?? "N/A"} ms，P95=${data.latencyStats.p95Ms ?? "N/A"} ms，Max=${data.latencyStats.maxMs ?? "N/A"} ms（对照 R-7 线性插值：P50=${data.latencyStats.referenceLinearR7.p50Ms ?? "N/A"} ms，P95=${data.latencyStats.referenceLinearR7.p95Ms ?? "N/A"} ms）`,
				]
			: []),
		...(data.dualOutcomes
			? [
					`- 双重验收：按时收尾=${data.dualOutcomes.finishedOnTimePassed}/${data.dualOutcomes.total}，实际文件正确=${data.dualOutcomes.filesCorrectPassed}/${data.dualOutcomes.total}${data.dualOutcomes.filesCorrectUnknown ? `（未知=${data.dualOutcomes.filesCorrectUnknown}）` : ""}，两者同时达成=${data.dualOutcomes.bothPassed}/${data.dualOutcomes.total}`,
				]
			: []),
		`- 请求统计（被测）：requests=${m.totalUsage.requests}, failed=${m.totalUsage.failedRequests}, input=${m.totalUsage.inputTokens}, cached=${m.totalUsage.cacheReadTokens}, output=${m.totalUsage.outputTokens}, longCacheFields=${m.totalUsage.longCacheFieldCount}`,
		`- 请求统计（裁判/校准${judgeUsageNote}）：requests=${m.totalJudgeUsage.requests}, failed=${m.totalJudgeUsage.failedRequests}, input=${m.totalJudgeUsage.inputTokens}, output=${m.totalJudgeUsage.outputTokens}（费用：未提供单价，未知）`,
	];

	if (m.userBurdenTotals) {
		const b = m.userBurdenTotals;
		lines.push(
			`- 用户负担观测（机会分母 questionOpportunities=${b.questionOpportunities}）：必要请示=${b.necessaryQuestions}，可避免超额提问=${b.avoidableQuestions}，未定义机会提问=${b.unknownOpportunityQuestions}，重复通知=${b.duplicateNotifications}，矛盾/虚报=${b.contradictoryClaims}，违禁审批请求=${b.unnecessaryApprovals}`,
		);
	}

	if (data.execution) {
		const ex = data.execution;
		lines.push(
			`- 并发执行：jobs=${ex.jobs}，有效并发=${ex.effectiveConcurrency}，峰值在途试次=${ex.peakInFlight}，单试次内部并发上限=${ex.maxConcurrentRunsPerTrial}（理论请求并发上限=${ex.effectiveConcurrency * ex.maxConcurrentRunsPerTrial}），墙钟=${ex.wallClockMs} ms${ex.aborted ? "，**已中止**" : ""}`,
		);
	}

	if (data.skipped.length > 0) {
		lines.push(`- 跳过项：${data.skipped.join(", ")}`);
	}
	if (data.unverified.length > 0) {
		lines.push(`- 未验证项：${data.unverified.join("；")}`);
	}

	if (data.groupMetrics && Object.keys(data.groupMetrics).length > 0) {
		lines.push("", "## 分组汇总（隔离统计，不混算）", "", "| 分组 | 题数 | k | 计划/实录/可判 | 通过/失败/异常/未判 | pass^1 | pass^k |", "|---|---:|---:|---:|---:|---|---|");
		for (const [gName, gm] of Object.entries(data.groupMetrics)) {
			lines.push(
				`| ${gName} | ${gm.tasks} | ${gm.k} | ${gm.plannedTrials}/${gm.totalTrials}/${gm.gradableTrials} | ${gm.passedTrials}/${gm.failedTrials}/${gm.erroredTrials}/${gm.insufficientEvidenceTrials} | ${fmtScore(gm.pass1)} | ${fmtScore(gm.passK)} |`,
			);
		}
	}

	if (m.pairedContrasts.length > 0) {
		lines.push("", "## 成对单条件对照", "", "| 对照组 | control 通过 | variant 通过 | 双通 |", "|---|---:|---:|---:|");
		for (const p of m.pairedContrasts) {
			lines.push(`| ${p.pair} | ${p.controlPass}/${p.totalPairs} | ${p.variantPass}/${p.totalPairs} | ${p.bothPass}/${p.totalPairs} |`);
		}
	}

	lines.push("", "## 分题明细", "", "| 题目 | 通过 | 语义项 | 时延(ms) | 请求 | 输入/缓存/输出 | 归因 | 角色 | 错误摘要 |", "|---|---:|---|---:|---:|---:|---|---|---|");
	const taskIds = [...new Set(data.runs.map((r) => r.taskId))].sort();
	for (const tid of taskIds) {
		const group = data.runs.filter((r) => r.taskId === tid);
		const outcomeCell = formatTaskOutcomeCell(group);
		const sem = group.map((r) => r.semantic.status).join(",");
		const avgMs = Math.round(group.reduce((s, r) => s + r.durationMs, 0) / group.length);
		const reqs = group.reduce((s, r) => s + r.usage.requests, 0);
		const tokIn = group.reduce((s, r) => s + r.usage.inputTokens, 0);
		const tokCache = group.reduce((s, r) => s + r.usage.cacheReadTokens, 0);
		const tokOut = group.reduce((s, r) => s + r.usage.outputTokens, 0);
		const labels = [...new Set(group.map((r) => r.label).filter(Boolean))].join(",") || "—";
		const actors = [...new Set(group.map((r) => r.actor).filter(Boolean))].join(",") || "—";
		const summaryParts = group.flatMap((r) => r.errors);
		if (summaryParts.length === 0) {
			for (const r of group) {
				if (r.verdictStatus === "unverified_semantic" || r.verdictStatus === "needs_review" || r.verdictStatus === "unsupported") {
					summaryParts.push(r.reason ?? r.verdictStatus);
				}
			}
		}
		const errText = summaryParts.slice(0, 2).join("; ").replace(/\|/g, "/").slice(0, 80) || "—";
		lines.push(`| ${tid} | ${outcomeCell} | ${sem} | ${avgMs} | ${reqs} | ${tokIn}/${tokCache}/${tokOut} | ${labels} | ${actors} | ${errText} |`);
	}

	return `${lines.join("\n")}\n`;
}
