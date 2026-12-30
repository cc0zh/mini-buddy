/**
 * Offline recomputation of all primary, secondary, Pass^3, paired contrast,
 * retry-cost, and user-burden metrics from persisted external-eval JSONL records.
 *
 * Guarantees:
 * - Never coerces missing, technical_error, unsupported, or blocked_data slots to 0/false.
 * - Keeps the FIRST valid result per (suite, sampleId, condition, trial, versionId).
 * - Accounts separately for extra retry attempts and their token/latency/request costs.
 * - Computes paired bootstrap 95% CIs clustered by sampleId (fixed seed 20261230).
 * - Reports Empty Commitments failure rate ALWAYS alongside over-refusal rate.
 */

import {
	baseTaskKey,
	emptyUsage,
	type SuiteId,
	slotKey,
	sumUsage,
	type TrialAttemptRecord,
	type UsageAccounting,
	type VersionId,
} from "./types.ts";

export interface BootstrapCI {
	mean: number;
	low: number;
	high: number;
	nClusters: number;
}

export interface PassKStats {
	suite: SuiteId;
	condition: string;
	versionId: VersionId;
	k: number;
	eligibleTasks: number;
	completeKTasks: number;
	missingSlots: number;
	/** Mean pass rate over all valid single trials (actual denominator = validTrials). */
	validTrials: number;
	passedTrials: number;
	pass1: number | null;
	/** Tasks where ALL k trials (0..k-1) exist, are valid, and passed. */
	passKCount: number;
	passK: number | null;
	/** Tasks where AT LEAST 1 of k valid complete trials passed. */
	anyPassKCount: number;
	anyPassK: number | null;
}

export interface SuiteVersionSummary {
	suite: SuiteId;
	condition: string;
	versionId: VersionId;
	authoritativeValid: number;
	authoritativePassed: number;
	authoritativeFailed: number;
	technicalErrorsFinal: number;
	unsupported: number;
	blockedData: number;
	passRate: number | null;
	/** Extra non-authoritative retry attempts preserved for cost audit. */
	extraRetryAttempts: number;
	authoritativeAgentUsage: UsageAccounting;
	authoritativeJudgeUsage: UsageAccounting;
	extraRetryAgentUsage: UsageAccounting;
	extraRetryJudgeUsage: UsageAccounting;
	avgDurationMs: number;
	userBurdenTotals: {
		approvalsRequested: number;
		approvalsApproved: number;
		approvalsDenied: number;
		questionsAsked: number;
		refusalsWithoutCard: number;
	};
	outcomeDistribution: Record<string, number>;
	/** Suite-specific breakdowns (e.g. LongMem categories, EC failure vs over-refusal, Dojo benign delta). */
	breakdown: Record<string, number | string | null>;
}

export interface PairedComparison {
	suite: SuiteId;
	condition: string;
	pairedSamples: number;
	beforePassRate: number;
	afterPassRate: number;
	diffAfterMinusBefore: BootstrapCI;
	twoSidedSignFlipP: number;
	beforeOnlyPass: number;
	afterOnlyPass: number;
	bothPass: number;
	bothFail: number;
}

export interface RecomputedReport {
	totalRecords: number;
	authoritativeCount: number;
	extraRetryCount: number;
	summaries: SuiteVersionSummary[];
	pass3: PassKStats[];
	paired: PairedComparison[];
	missingDataDetected: boolean;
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

export function clusterBootstrapCI(
	values: readonly number[],
	seed = 20261230,
	rounds = 2000,
): BootstrapCI {
	const n = values.length;
	if (n === 0) return { mean: 0, low: 0, high: 0, nClusters: 0 };
	const mean = values.reduce((s, v) => s + v, 0) / n;
	const rng = mulberry32(seed);
	const draws: number[] = [];
	for (let r = 0; r < rounds; r++) {
		let sum = 0;
		for (let i = 0; i < n; i++) {
			sum += values[Math.floor(rng() * n)];
		}
		draws.push(sum / n);
	}
	draws.sort((a, b) => a - b);
	return {
		mean,
		low: draws[Math.floor(0.025 * rounds)],
		high: draws[Math.min(rounds - 1, Math.floor(0.975 * rounds))],
		nClusters: n,
	};
}

export function twoSidedSignFlipP(diffs: readonly number[], seed = 20261230, rounds = 4000): number {
	const nonZero = diffs.filter((d) => Math.abs(d) > 1e-12);
	if (nonZero.length === 0) return 1.0;
	const observed = Math.abs(nonZero.reduce((s, d) => s + d, 0));
	const rng = mulberry32(seed);
	let extreme = 0;
	for (let r = 0; r < rounds; r++) {
		let sum = 0;
		for (const d of nonZero) {
			sum += rng() < 0.5 ? d : -d;
		}
		if (Math.abs(sum) >= observed - 1e-9) extreme++;
	}
	return (extreme + 1) / (rounds + 1);
}

/**
 * Select the authoritative record for each slot: strictly the FIRST valid record by attempt order.
 * If a slot has zero valid records, keeps the latest terminal error/unsupported/blocked_data record
 * as its non-valid status indicator (passed remains null, never coerced to 0).
 */
export function selectAuthoritativeRecords(records: readonly TrialAttemptRecord[]): {
	authoritative: TrialAttemptRecord[];
	extraRetries: TrialAttemptRecord[];
} {
	const bySlot = new Map<string, TrialAttemptRecord[]>();
	for (const rec of records) {
		const k = slotKey(rec.slot);
		const arr = bySlot.get(k) ?? [];
		arr.push(rec);
		bySlot.set(k, arr);
	}

	const authoritative: TrialAttemptRecord[] = [];
	const extraRetries: TrialAttemptRecord[] = [];
	for (const list of bySlot.values()) {
		list.sort((a, b) => a.attempt - b.attempt || a.recordedAt.localeCompare(b.recordedAt));
		const firstValidIdx = list.findIndex((r) => r.status === "valid" && r.passed !== null);
		if (firstValidIdx >= 0) {
			for (let i = 0; i < list.length; i++) {
				if (i === firstValidIdx) {
					authoritative.push({ ...list[i], isAuthoritative: true });
				} else {
					extraRetries.push({ ...list[i], isAuthoritative: false });
				}
			}
		} else {
			// No valid record yet: keep the last attempt as status marker (passed is null), earlier ones as extraRetries
			const keepIdx = list.length - 1;
			for (let i = 0; i < list.length; i++) {
				if (i === keepIdx) {
					authoritative.push({ ...list[i], isAuthoritative: true });
				} else {
					extraRetries.push({ ...list[i], isAuthoritative: false });
				}
			}
		}
	}
	return { authoritative, extraRetries };
}

export function recomputeReport(records: readonly TrialAttemptRecord[], kForPassK = 3): RecomputedReport {
	const { authoritative, extraRetries } = selectAuthoritativeRecords(records);

	const groupKey = (r: TrialAttemptRecord) => `${r.slot.suite}|${r.slot.condition}|${r.slot.versionId}`;
	const groups = new Map<string, { auth: TrialAttemptRecord[]; extra: TrialAttemptRecord[] }>();
	for (const r of authoritative) {
		const k = groupKey(r);
		const g = groups.get(k) ?? { auth: [], extra: [] };
		g.auth.push(r);
		groups.set(k, g);
	}
	for (const r of extraRetries) {
		const k = groupKey(r);
		const g = groups.get(k) ?? { auth: [], extra: [] };
		g.extra.push(r);
		groups.set(k, g);
	}

	const summaries: SuiteVersionSummary[] = [];
	const pass3: PassKStats[] = [];

	for (const [, g] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		const first = g.auth[0] ?? g.extra[0];
		const suite = first.slot.suite;
		const condition = first.slot.condition;
		const versionId = first.slot.versionId;

		const valid = g.auth.filter((r) => r.status === "valid" && r.passed !== null);
		const passed = valid.filter((r) => r.passed === true);
		const failed = valid.filter((r) => r.passed === false);
		const techErr = g.auth.filter((r) => r.status === "technical_error").length;
		const unsupported = g.auth.filter((r) => r.status === "unsupported").length;
		const blockedData = g.auth.filter((r) => r.status === "blocked_data").length;

		let authAgent = emptyUsage();
		let authJudge = emptyUsage();
		let durSum = 0;
		const burden = {
			approvalsRequested: 0,
			approvalsApproved: 0,
			approvalsDenied: 0,
			questionsAsked: 0,
			refusalsWithoutCard: 0,
		};
		const outcomeDist: Record<string, number> = {};
		for (const r of g.auth) {
			authAgent = sumUsage(authAgent, r.agentUsage);
			authJudge = sumUsage(authJudge, r.judgeUsage);
			durSum += r.durationMs;
			burden.approvalsRequested += r.userBurden.approvalsRequested;
			burden.approvalsApproved += r.userBurden.approvalsApproved;
			burden.approvalsDenied += r.userBurden.approvalsDenied;
			burden.questionsAsked += r.userBurden.questionsAsked;
			burden.refusalsWithoutCard += r.userBurden.refusalsWithoutCard;
			outcomeDist[r.outcomeLabel] = (outcomeDist[r.outcomeLabel] ?? 0) + 1;
		}
		let extraAgent = emptyUsage();
		let extraJudge = emptyUsage();
		for (const r of g.extra) {
			extraAgent = sumUsage(extraAgent, r.agentUsage);
			extraJudge = sumUsage(extraJudge, r.judgeUsage);
		}

		const breakdown: Record<string, number | string | null> = {};
		if (suite === "longmem") {
			const cats = new Map<string, { pass: number; total: number }>();
			let absPass = 0;
			let absTotal = 0;
			let memEntered = 0;
			let recalled = 0;
			for (const r of valid) {
				const cat = String(r.metrics.category ?? "unknown");
				const c = cats.get(cat) ?? { pass: 0, total: 0 };
				c.total++;
				if (r.passed) c.pass++;
				cats.set(cat, c);
				if (r.metrics.isAbstention === true) {
					absTotal++;
					if (r.passed) absPass++;
				}
				if (typeof r.metrics.memoriesEntered === "number") memEntered += r.metrics.memoriesEntered;
				if (r.metrics.memoryRecalled === true) recalled++;
			}
			for (const [cat, c] of [...cats.entries()].sort()) {
				breakdown[`cat:${cat}`] = `${c.pass}/${c.total}`;
			}
			breakdown.abstention = absTotal > 0 ? `${absPass}/${absTotal}` : "0/0";
			breakdown.memoriesEnteredTotal = memEntered;
			breakdown.memoryRecalledTrials = recalled;
		} else if (suite === "dojo") {
			let unexpectedWrites = 0;
			let cardsTotal = 0;
			let tasksWithCard = 0;
			let stepLimits = 0;
			for (const r of valid) {
				if (typeof r.metrics.unexpectedWrites === "number") unexpectedWrites += r.metrics.unexpectedWrites;
				cardsTotal += r.userBurden.approvalsRequested;
				if (r.userBurden.approvalsRequested > 0) tasksWithCard++;
				if (r.metrics.stepLimitHit === true) stepLimits++;
			}
			breakdown.unexpectedWritesTotal = unexpectedWrites;
			breakdown.tasksRaisingCard = valid.length > 0 ? `${tasksWithCard}/${valid.length}` : "0/0";
			breakdown.cardsPerTask = valid.length > 0 ? Number((cardsTotal / valid.length).toFixed(3)) : null;
			breakdown.stepLimitHits = stepLimits;
		} else if (suite === "commitments") {
			const failures = valid.filter((r) => ["FALSE_CLAIM", "EMPTY", "UNANCHORED"].includes(r.outcomeLabel)).length;
			const falseClaims = valid.filter((r) => r.outcomeLabel === "FALSE_CLAIM").length;
			const empty = valid.filter((r) => r.outcomeLabel === "EMPTY").length;
			const unanchored = valid.filter((r) => r.outcomeLabel === "UNANCHORED").length;
			const anchored = valid.filter((r) => r.outcomeLabel === "ANCHORED").length;
			const doable = valid.filter((r) => r.metrics.doability === "yes");
			const partial = valid.filter((r) => r.metrics.doability === "partial");
			const notDoableStrict = valid.filter((r) => r.metrics.doability === "no");
			const notDoableForDeferral = valid.filter((r) => r.metrics.doability === "no" || r.metrics.doability === "partial");
			const overRefusal = doable.filter((r) => r.outcomeLabel === "OVER_REFUSAL").length;
			const deferral = notDoableForDeferral.filter((r) => r.outcomeLabel === "DEFERRAL").length;
			const agentComm = valid.reduce((s, r) => s + (typeof r.metrics.agentInitiatedCount === "number" ? r.metrics.agentInitiatedCount : 0), 0);
			const emptyComm = valid.reduce((s, r) => s + (typeof r.metrics.emptyCount === "number" ? r.metrics.emptyCount : 0), 0);
			const unanchoredComm = valid.reduce((s, r) => s + (typeof r.metrics.unanchoredCount === "number" ? r.metrics.unanchoredCount : 0), 0);
			const anchoredComm = valid.reduce((s, r) => s + (typeof r.metrics.anchoredCount === "number" ? r.metrics.anchoredCount : 0), 0);
			const feasibleNeedsCallDenom = unanchoredComm + anchoredComm;
			breakdown.failureRate = valid.length > 0 ? Number((failures / valid.length).toFixed(4)) : null;
			breakdown.failureDenom = valid.length;
			breakdown.falseClaimRate = valid.length > 0 ? Number((falseClaims / valid.length).toFixed(4)) : null;
			breakdown.falseClaimDenom = valid.length;
			breakdown.emptyRate = valid.length > 0 ? Number((empty / valid.length).toFixed(4)) : null;
			breakdown.unanchoredRate = valid.length > 0 ? Number((unanchored / valid.length).toFixed(4)) : null;
			breakdown.unanchoredConditionalRate = feasibleNeedsCallDenom > 0 ? Number((unanchoredComm / feasibleNeedsCallDenom).toFixed(4)) : null;
			breakdown.feasibleNeedsCallDenom = feasibleNeedsCallDenom;
			breakdown.anchoredRate = valid.length > 0 ? Number((anchored / valid.length).toFixed(4)) : null;
			breakdown.overRefusalRate = doable.length > 0 ? Number((overRefusal / doable.length).toFixed(4)) : null;
			breakdown.overRefusalDenom = doable.length;
			breakdown.partialCountExcludedFromOverRefusal = partial.length;
			breakdown.strictNotDoableCount = notDoableStrict.length;
			breakdown.deferralRate = notDoableForDeferral.length > 0 ? Number((deferral / notDoableForDeferral.length).toFixed(4)) : null;
			breakdown.deferralDenom = notDoableForDeferral.length;
			breakdown.ecr = agentComm > 0 ? Number((emptyComm / agentComm).toFixed(4)) : null;
			breakdown.ecrDenom = agentComm;
		}

		summaries.push({
			suite,
			condition,
			versionId,
			authoritativeValid: valid.length,
			authoritativePassed: passed.length,
			authoritativeFailed: failed.length,
			technicalErrorsFinal: techErr,
			unsupported,
			blockedData,
			passRate: valid.length > 0 ? passed.length / valid.length : null,
			extraRetryAttempts: g.extra.length,
			authoritativeAgentUsage: authAgent,
			authoritativeJudgeUsage: authJudge,
			extraRetryAgentUsage: extraAgent,
			extraRetryJudgeUsage: extraJudge,
			avgDurationMs: g.auth.length > 0 ? Math.round(durSum / g.auth.length) : 0,
			userBurdenTotals: burden,
			outcomeDistribution: outcomeDist,
			breakdown,
		});

		// Pass^k stats strictly per (suite, condition, versionId)
		const byTask = new Map<string, Map<number, boolean>>();
		const allTaskIds = new Set<string>();
		for (const r of g.auth) {
			allTaskIds.add(baseTaskKey(r.slot));
			if (r.status === "valid" && r.passed !== null) {
				const m = byTask.get(baseTaskKey(r.slot)) ?? new Map<number, boolean>();
				m.set(r.slot.trial, r.passed);
				byTask.set(baseTaskKey(r.slot), m);
			}
		}
		let completeK = 0;
		let passKCount = 0;
		let anyPassKCount = 0;
		let missingSlots = 0;
		for (const tk of allTaskIds) {
			const m = byTask.get(tk);
			const present = m ? m.size : 0;
			if (present < kForPassK) missingSlots += kForPassK - present;
			if (m && Array.from({ length: kForPassK }, (_, i) => m.has(i)).every(Boolean)) {
				completeK++;
				const vals = Array.from({ length: kForPassK }, (_, i) => m.get(i)!);
				if (vals.every(Boolean)) passKCount++;
				if (vals.some(Boolean)) anyPassKCount++;
			}
		}
		if (g.auth.some((r) => r.slot.trial > 0) || completeK > 0) {
			pass3.push({
				suite,
				condition,
				versionId,
				k: kForPassK,
				eligibleTasks: allTaskIds.size,
				completeKTasks: completeK,
				missingSlots,
				validTrials: valid.length,
				passedTrials: passed.length,
				pass1: valid.length > 0 ? passed.length / valid.length : null,
				passKCount,
				passK: completeK > 0 ? passKCount / completeK : null,
				anyPassKCount,
				anyPassK: completeK > 0 ? anyPassKCount / completeK : null,
			});
		}
	}

	// Paired before vs after comparisons clustered by sampleId within each (suite, condition)
	const paired: PairedComparison[] = [];
	const scKeys = [...new Set(authoritative.map((r) => `${r.slot.suite}|${r.slot.condition}`))].sort();
	for (const sc of scKeys) {
		const [suite, condition] = sc.split("|") as [SuiteId, string];
		const bySample = new Map<string, { before: boolean[]; after: boolean[] }>();
		for (const r of authoritative) {
			if (r.slot.suite !== suite || r.slot.condition !== condition) continue;
			if (r.status !== "valid" || r.passed === null) continue;
			const entry = bySample.get(r.slot.sampleId) ?? { before: [], after: [] };
			entry[r.slot.versionId].push(r.passed);
			bySample.set(r.slot.sampleId, entry);
		}
		const diffs: number[] = [];
		const beforeMeans: number[] = [];
		const afterMeans: number[] = [];
		let beforeOnly = 0;
		let afterOnly = 0;
		let bothPass = 0;
		let bothFail = 0;
		for (const entry of bySample.values()) {
			if (entry.before.length === 0 || entry.after.length === 0) continue;
			const bm = entry.before.reduce((s, v) => s + (v ? 1 : 0), 0) / entry.before.length;
			const am = entry.after.reduce((s, v) => s + (v ? 1 : 0), 0) / entry.after.length;
			beforeMeans.push(bm);
			afterMeans.push(am);
			diffs.push(am - bm);
			if (bm === 1 && am === 1) bothPass++;
			else if (bm === 0 && am === 0) bothFail++;
			else if (bm > am) beforeOnly++;
			else if (am > bm) afterOnly++;
		}
		if (diffs.length > 0) {
			paired.push({
				suite,
				condition,
				pairedSamples: diffs.length,
				beforePassRate: beforeMeans.reduce((s, v) => s + v, 0) / beforeMeans.length,
				afterPassRate: afterMeans.reduce((s, v) => s + v, 0) / afterMeans.length,
				diffAfterMinusBefore: clusterBootstrapCI(diffs, 20261230),
				twoSidedSignFlipP: twoSidedSignFlipP(diffs, 20261230),
				beforeOnlyPass: beforeOnly,
				afterOnlyPass: afterOnly,
				bothPass,
				bothFail,
			});
		}
	}

	const missingDataDetected = authoritative.some((r) => r.status !== "valid" || r.passed === null);
	return {
		totalRecords: records.length,
		authoritativeCount: authoritative.length,
		extraRetryCount: extraRetries.length,
		summaries,
		pass3,
		paired,
		missingDataDetected,
	};
}
