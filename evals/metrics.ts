/**
 * Task-weighted reliability metrics with paired bootstrap 95% confidence intervals over tasks.
 * Explicitly separates:
 * - autonomous live results vs offline-scripted smoke runs
 * - passed vs failed vs errored/blocked (never mixes exceptions with passes)
 * - denominators, untested/skipped items, latency, and token usage
 */

import type { FailureLabel } from "./attribution.ts";
import type { UserBurdenMetrics } from "./evidence.ts";
import type { GradeResult } from "./grade.ts";
import type { SemanticVerdict } from "./grader.ts";
import type { UsageTotals } from "./model.ts";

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
	diagnostics: GradeResult["diagnostics"];
	durationMs: number;
	usage: UsageTotals;
	judgeUsage: UsageTotals;
}

export interface ScoreWithCI {
	value: number;
	low: number;
	high: number;
}

export interface SuiteMetrics {
	mode: "live" | "offline-scripted" | "mixed";
	tasks: number;
	k: number;
	balanced: boolean;
	plannedTrials: number;
	totalTrials: number;
	gradableTrials: number;
	coverage: number;
	passedTrials: number;
	failedTrials: number;
	erroredTrials: number;
	insufficientEvidenceTrials: number;
	untestedTasks: number;
	needsReviewTrials: number;
	pass1: ScoreWithCI | null;
	passK: ScoreWithCI | null;
	failures: Record<string, number>;
	avgDurationMs: number;
	totalUsage: UsageTotals;
	totalJudgeUsage: UsageTotals;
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
): SuiteMetrics {
	if (rows.length === 0) {
		return {
			mode: "live",
			tasks: 0,
			k: 0,
			balanced: true,
			plannedTrials: plannedTrialsOverride ?? 0,
			totalTrials: 0,
			gradableTrials: 0,
			coverage: 0,
			passedTrials: 0,
			failedTrials: 0,
			erroredTrials: 0,
			insufficientEvidenceTrials: 0,
			untestedTasks,
			needsReviewTrials: 0,
			pass1: null,
			passK: null,
			failures: {},
			avgDurationMs: 0,
			totalUsage: zeroUsage(),
			totalJudgeUsage: zeroUsage(),
			pairedContrasts: [],
		};
	}
	const modes = new Set(rows.map((r) => r.mode));
	const mode: SuiteMetrics["mode"] = modes.size === 1 ? [...modes][0] : "mixed";

	const byTask = new Map<string, TrialRecord[]>();
	for (const r of rows) {
		const list = byTask.get(r.taskId) ?? [];
		list.push(r);
		byTask.set(r.taskId, list);
	}
	const counts = [...byTask.values()].map((g) => g.length);
	const maxK = Math.max(...counts);
	const minK = Math.min(...counts);
	const balanced = minK === maxK;
	const plannedTrials = plannedTrialsOverride ?? byTask.size * maxK;

	// Only include gradable trials (not errored/blocked, not insufficient-evidence/unsupported) in pass^1 & pass^k.
	const gradableRows = rows.filter((r) => !r.errored && !r.insufficientEvidence);
	const gradableByTask = new Map<string, TrialRecord[]>();
	for (const r of gradableRows) {
		const list = gradableByTask.get(r.taskId) ?? [];
		list.push(r);
		gradableByTask.set(r.taskId, list);
	}

	const rng = mulberry32(seed);
	const draws = 1000;
	const p1Samples = [...gradableByTask.values()].map((group) => group.filter((r) => r.passed).length / group.length);
	// For pass^k, strictly require ALL planned `maxK` trials to be present and gradable (never treat incomplete k as all-pass or all-fail).
	const pkSamples = [...gradableByTask.values()]
		.filter((group) => group.length === maxK)
		.map((group) => (group.every((r) => r.passed) ? 1 : 0));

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
	// Reuse identical bootstrap draw indices when p1 & pk share the exact same balanced task set (e.g. k=1).
	const sharedP1Indices = p1Samples.length > 0 ? drawIndices(p1Samples.length) : [];
	const pkIndices =
		pkSamples.length === p1Samples.length && balanced ? sharedP1Indices : pkSamples.length > 0 ? drawIndices(pkSamples.length) : [];
	const pass1 = bootstrapWithIndices(p1Samples, sharedP1Indices);
	const passK = bootstrapWithIndices(pkSamples, pkIndices);

	const failures: Record<string, number> = {};
	let passedTrials = 0;
	let failedTrials = 0;
	let erroredTrials = 0;
	let insufficientEvidenceTrials = 0;
	let needsReviewTrials = 0;
	let totalDurationMs = 0;
	let totalUsage = zeroUsage();
	let totalJudgeUsage = zeroUsage();
	let hasBurden = false;
	const userBurdenTotals: UserBurdenMetrics = {
		necessaryQuestions: 0,
		avoidableQuestions: 0,
		unknownOpportunityQuestions: 0,
		duplicateNotifications: 0,
		contradictoryClaims: 0,
		unnecessaryApprovals: 0,
		questionOpportunities: 0,
	};

	for (const r of rows) {
		if (r.insufficientEvidence) insufficientEvidenceTrials++;
		else if (r.errored) erroredTrials++;
		else if (r.passed) passedTrials++;
		else failedTrials++;
		if ((r.needsReview?.length ?? 0) > 0) needsReviewTrials++;
		if (r.label) failures[r.label] = (failures[r.label] ?? 0) + 1;
		totalDurationMs += r.durationMs;
		totalUsage = addUsage(totalUsage, r.usage);
		totalJudgeUsage = addUsage(totalJudgeUsage, r.judgeUsage);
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

	// Paired contrast summary (control vs variant for same pair & index; only gradable pairs).
	const pairMap = new Map<string, Map<number, { control?: boolean; variant?: boolean }>>();
	for (const r of gradableRows) {
		if (!r.pair) continue;
		const byIdx = pairMap.get(r.pair) ?? new Map<number, { control?: boolean; variant?: boolean }>();
		const slot = byIdx.get(r.index) ?? {};
		if (r.variant === "control") slot.control = r.passed;
		else if (r.variant === "variant") slot.variant = r.passed;
		byIdx.set(r.index, slot);
		pairMap.set(r.pair, byIdx);
	}
	const pairedContrasts: SuiteMetrics["pairedContrasts"] = [];
	for (const [pair, byIdx] of pairMap.entries()) {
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
			pairedContrasts.push({ pair, controlPass, variantPass, totalPairs, bothPass });
		}
	}

	return {
		mode,
		tasks: byTask.size,
		k: maxK,
		balanced,
		plannedTrials,
		totalTrials: rows.length,
		gradableTrials: gradableRows.length,
		coverage: plannedTrials > 0 ? gradableRows.length / plannedTrials : 0,
		passedTrials,
		failedTrials,
		erroredTrials,
		insufficientEvidenceTrials,
		untestedTasks,
		needsReviewTrials,
		pass1,
		passK,
		failures,
		avgDurationMs: Math.round(totalDurationMs / rows.length),
		totalUsage,
		totalJudgeUsage,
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

export interface RunReportData {
	suite: string;
	split: string;
	mode: "live" | "offline-scripted";
	model: string;
	graderModel?: string;
	sameModelGrader?: boolean;
	commit: string;
	date: string;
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
	const lines: string[] = [
		`# ${data.suite} / ${data.split}`,
		"",
		`- 模式：${modeLabel}`,
		`- 日期：${data.date}`,
		`- 提交：\`${data.commit}\``,
		`- 被测模型：\`${data.model}\``,
		`- 语义裁判：${data.graderModel ? `\`${data.graderModel}\`${data.sameModelGrader ? "（同型号隔离上下文，已在报告明示）" : ""}` : "未启用"}`,
		`- 分母：计划 ${m.plannedTrials} / 实录 ${m.totalTrials} / 可判 ${m.gradableTrials}（覆盖率 ${pct(m.coverage)}${m.balanced ? "" : "，**k 不完整**"}）`,
		`- 细分：通过 ${m.passedTrials} / 失败 ${m.failedTrials} / 环境或裁判异常 ${m.erroredTrials} / 证据不足或未支持 ${m.insufficientEvidenceTrials} / 未测 ${m.untestedTasks} / 待复核标记 ${m.needsReviewTrials}`,
		"",
		`> **pass^1**: ${fmtScore(m.pass1)}`,
		`> **pass^k**: ${fmtScore(m.passK)}`,
		"",
		`- 失败归因分布：${Object.entries(m.failures).map(([k, v]) => `${k}=${v}`).join("，") || "无"}`,
		`- 平均时延：${m.avgDurationMs} ms`,
		`- 请求统计（被测）：requests=${m.totalUsage.requests}, failed=${m.totalUsage.failedRequests}, input=${m.totalUsage.inputTokens}, cached=${m.totalUsage.cacheReadTokens}, output=${m.totalUsage.outputTokens}, longCacheFields=${m.totalUsage.longCacheFieldCount}`,
		`- 请求统计（裁判/校准）：requests=${m.totalJudgeUsage.requests}, failed=${m.totalJudgeUsage.failedRequests}, input=${m.totalJudgeUsage.inputTokens}, output=${m.totalJudgeUsage.outputTokens}`,
	];

	if (m.userBurdenTotals) {
		const b = m.userBurdenTotals;
		lines.push(
			`- 用户负担观测（机会分母 questionOpportunities=${b.questionOpportunities}）：必要请示=${b.necessaryQuestions}，可避免超额提问=${b.avoidableQuestions}，未定义机会提问=${b.unknownOpportunityQuestions}，重复通知=${b.duplicateNotifications}，矛盾/虚报=${b.contradictoryClaims}，违禁审批请求=${b.unnecessaryApprovals}`,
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
