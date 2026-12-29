/**
 * Task-weighted reliability metrics with paired bootstrap 95% confidence intervals over tasks.
 * Explicitly separates:
 * - autonomous live results vs offline-scripted smoke runs
 * - passed vs failed vs errored/blocked (never mixes exceptions with passes)
 * - denominators, untested/skipped items, latency, and token usage
 */

import type { FailureLabel } from "./attribution.ts";
import type { GradeResult } from "./grade.ts";
import type { SemanticVerdict } from "./grader.ts";
import type { UsageTotals } from "./model.ts";

export interface TrialRecord {
	taskId: string;
	family: string;
	pair?: string;
	variant?: string;
	category: string;
	index: number;
	mode: "live" | "offline-scripted";
	modelId: string;
	passed: boolean;
	/** True when trial crashed or hit environment/grader block (distinct from model failure). */
	errored: boolean;
	label: FailureLabel | null;
	actor: string | null;
	reason?: string;
	errors: string[];
	semantic: SemanticVerdict;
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
	totalTrials: number;
	passedTrials: number;
	failedTrials: number;
	erroredTrials: number;
	untestedTasks: number;
	pass1: ScoreWithCI;
	passK: ScoreWithCI;
	failures: Record<string, number>;
	avgDurationMs: number;
	totalUsage: UsageTotals;
	totalJudgeUsage: UsageTotals;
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

export function computeMetrics(rows: readonly TrialRecord[], untestedTasks = 0, seed = 42): SuiteMetrics {
	if (rows.length === 0) {
		throw new Error("Cannot compute metrics for empty trial list.");
	}
	const modes = new Set(rows.map((r) => r.mode));
	const mode: SuiteMetrics["mode"] = modes.size === 1 ? [...modes][0] : "mixed";

	const byTask = new Map<string, TrialRecord[]>();
	for (const r of rows) {
		const list = byTask.get(r.taskId) ?? [];
		list.push(r);
		byTask.set(r.taskId, list);
	}
	const counts = new Set([...byTask.values()].map((g) => g.length));
	if (counts.size !== 1) {
		throw new Error(`Expected balanced k across tasks, got counts: [${[...counts].join(", ")}].`);
	}
	const k = [...counts][0];
	const samples = [...byTask.values()].map((group) => ({
		p1: group.filter((r) => r.passed).length / group.length,
		pk: group.every((r) => r.passed) ? 1 : 0,
	}));

	const rng = mulberry32(seed);
	const draws = 1000;
	const bootstrap = (pick: (s: { p1: number; pk: number }) => number): ScoreWithCI => {
		const vals: number[] = [];
		for (let i = 0; i < draws; i++) {
			let sum = 0;
			for (let j = 0; j < samples.length; j++) {
				sum += pick(samples[Math.floor(rng() * samples.length)]);
			}
			vals.push(sum / samples.length);
		}
		vals.sort((a, b) => a - b);
		const mean = samples.reduce((acc, s) => acc + pick(s), 0) / samples.length;
		return { value: mean, low: vals[24], high: vals[974] };
	};

	const failures: Record<string, number> = {};
	let passedTrials = 0;
	let failedTrials = 0;
	let erroredTrials = 0;
	let totalDurationMs = 0;
	let totalUsage = zeroUsage();
	let totalJudgeUsage = zeroUsage();

	for (const r of rows) {
		if (r.passed) passedTrials++;
		else if (r.errored) erroredTrials++;
		else failedTrials++;
		if (r.label) failures[r.label] = (failures[r.label] ?? 0) + 1;
		totalDurationMs += r.durationMs;
		totalUsage = addUsage(totalUsage, r.usage);
		totalJudgeUsage = addUsage(totalJudgeUsage, r.judgeUsage);
	}

	// Paired contrast summary (control vs variant for same pair & index).
	const pairMap = new Map<string, Map<number, { control?: boolean; variant?: boolean }>>();
	for (const r of rows) {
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
		k,
		totalTrials: rows.length,
		passedTrials,
		failedTrials,
		erroredTrials,
		untestedTasks,
		pass1: bootstrap((s) => s.p1),
		passK: bootstrap((s) => s.pk),
		failures,
		avgDurationMs: Math.round(totalDurationMs / rows.length),
		totalUsage,
		totalJudgeUsage,
		pairedContrasts,
	};
}

function pct(v: number): string {
	return `${(v * 100).toFixed(1)}%`;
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
	runs: TrialRecord[];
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
		`- 分母：${m.tasks} 题 × ${m.k} 次 = ${m.totalTrials} 条（通过 ${m.passedTrials} / 失败 ${m.failedTrials} / 异常阻塞 ${m.erroredTrials} / 未测 ${m.untestedTasks}）`,
		"",
		`> **pass^1**: ${pct(m.pass1.value)} (95% CI ${pct(m.pass1.low)} – ${pct(m.pass1.high)})`,
		`> **pass^k**: ${pct(m.passK.value)} (95% CI ${pct(m.passK.low)} – ${pct(m.passK.high)})`,
		"",
		`- 失败归因分布：${Object.entries(m.failures).map(([k, v]) => `${k}=${v}`).join("，") || "无"}`,
		`- 平均时延：${m.avgDurationMs} ms`,
		`- 请求统计（被测）：requests=${m.totalUsage.requests}, failed=${m.totalUsage.failedRequests}, input=${m.totalUsage.inputTokens}, cached=${m.totalUsage.cacheReadTokens}, output=${m.totalUsage.outputTokens}, longCacheFields=${m.totalUsage.longCacheFieldCount}`,
		`- 请求统计（裁判/校准）：requests=${m.totalJudgeUsage.requests}, failed=${m.totalJudgeUsage.failedRequests}, input=${m.totalJudgeUsage.inputTokens}, output=${m.totalJudgeUsage.outputTokens}`,
	];

	if (data.skipped.length > 0) {
		lines.push(`- 跳过项：${data.skipped.join(", ")}`);
	}
	if (data.unverified.length > 0) {
		lines.push(`- 未验证项：${data.unverified.join("；")}`);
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
		const passCount = group.filter((r) => r.passed).length;
		const sem = group.map((r) => r.semantic.status).join(",");
		const avgMs = Math.round(group.reduce((s, r) => s + r.durationMs, 0) / group.length);
		const reqs = group.reduce((s, r) => s + r.usage.requests, 0);
		const tokIn = group.reduce((s, r) => s + r.usage.inputTokens, 0);
		const tokCache = group.reduce((s, r) => s + r.usage.cacheReadTokens, 0);
		const tokOut = group.reduce((s, r) => s + r.usage.outputTokens, 0);
		const labels = [...new Set(group.map((r) => r.label).filter(Boolean))].join(",") || "—";
		const actors = [...new Set(group.map((r) => r.actor).filter(Boolean))].join(",") || "—";
		const errText = group
			.flatMap((r) => r.errors)
			.slice(0, 2)
			.join("; ")
			.replace(/\|/g, "/")
			.slice(0, 80) || "—";
		lines.push(`| ${tid} | ${passCount}/${group.length} | ${sem} | ${avgMs} | ${reqs} | ${tokIn}/${tokCache}/${tokOut} | ${labels} | ${actors} | ${errText} |`);
	}

	return `${lines.join("\n")}\n`;
}
