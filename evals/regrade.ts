/**
 * Offline re-grader: re-evaluates rule checks, failure attribution, and metrics
 * from a saved `traces.jsonl` file without invoking any model or overwriting original results.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveTrialOutcome } from "./attribution.ts";
import { type ObservableEvidence, toObservableEvidence, type TrialEvidence } from "./evidence.ts";
import { gradeTask } from "./grade.ts";
import {
	computeRubricFingerprint,
	evaluateSemanticTriggers,
	isCompatibleV2SemanticVerdict,
	JUDGE_PROMPT_VERSION,
	type JudgeCallAudit,
} from "./grader.ts";
import { computeMetrics, renderMarkdownReport, type TrialRecord, zeroUsage } from "./metrics.ts";
import { type ModelCallRecord, summarizeUsage } from "./model.ts";
import { loadCollectionManifest } from "./run.ts";
import { loadSuiteSplit, loadTaskFile } from "./schema.ts";

export interface SavedTraceLine {
	taskId: string;
	index: number;
	suite: string;
	split: "tune" | "test" | "heldout";
	status?: "unsupported" | "error";
	reason?: string;
	label?: TrialRecord["label"];
	actor?: TrialRecord["actor"];
	errors?: string[];
	durationMs?: number;
	mode?: "live" | "offline-scripted";
	modelId?: string;
	observable?: ObservableEvidence;
	evidence?: TrialEvidence;
	semantic?: TrialRecord["semantic"];
	usage?: TrialRecord["usage"];
	judgeUsage?: TrialRecord["judgeUsage"];
	judgeCalls?: unknown[];
}

export function regradeFromTraces(opts: {
	tracesPath: string | string[];
	suitesRoot: string;
	taskPath?: string;
	collectionPath?: string;
	outputDir: string;
	commit?: string;
	plannedTrials?: number;
	k?: number;
}): {
	passed: number;
	failed: number;
	errored: number;
	insufficientEvidence: number;
	total: number;
	needsReview: number;
	outputDir: string;
	groupMetrics?: Record<string, ReturnType<typeof computeMetrics>>;
} {
	if (fs.existsSync(opts.outputDir) && fs.readdirSync(opts.outputDir).length > 0) {
		throw new Error(`Refusing to overwrite non-empty output directory: ${opts.outputDir}`);
	}
	const paths = Array.isArray(opts.tracesPath) ? opts.tracesPath : [opts.tracesPath];
	const traces: SavedTraceLine[] = [];
	const seenKeys = new Set<string>();
	for (const p of paths) {
		const rawLines = fs
			.readFileSync(p, "utf8")
			.split(/\r?\n/)
			.filter((l) => l.trim().length > 0);
		for (const l of rawLines) {
			const parsed = JSON.parse(l) as SavedTraceLine;
			const key = `${parsed.suite}:${parsed.taskId}#${parsed.index}`;
			if (seenKeys.has(key)) {
				throw new Error(`Duplicate trace entry rejected: ${key} (in ${p})`);
			}
			seenKeys.add(key);
			traces.push(parsed);
		}
	}
	if (traces.length === 0) throw new Error(`No traces found in ${paths.join(", ")}`);

	const taskMap = new Map<string, ReturnType<typeof loadTaskFile>>();
	let collectionGroupByKey: Map<string, string> | undefined;
	let collectionPlannedTotal: number | undefined;
	let collectionName: string | undefined;
	let collectionGroupCounts: Map<string, number> | undefined;

	if (opts.collectionPath) {
		const col = loadCollectionManifest(path.resolve(opts.collectionPath));
		const repoRoot = path.resolve(path.dirname(path.resolve(opts.collectionPath)), "..", "..");
		collectionName = col.name;
		collectionGroupByKey = new Map();
		collectionGroupCounts = new Map();
		for (const e of col.entries) {
			const t = loadTaskFile(path.resolve(repoRoot, e.path));
			taskMap.set(`${t.suite}:${t.id}`, t);
			collectionGroupByKey.set(`${t.suite}:${t.id}`, e.group);
			collectionGroupCounts.set(e.group, (collectionGroupCounts.get(e.group) ?? 0) + 1);
		}
		const maxIdx = Math.max(0, ...traces.map((tr) => tr.index));
		const k = opts.k ?? maxIdx + 1;
		collectionPlannedTotal = col.entries.length * k;
		for (const tr of traces) {
			const tk = `${tr.suite}:${tr.taskId}`;
			if (!collectionGroupByKey.has(tk)) {
				throw new Error(`Trace "${tk}" is not part of collection "${col.name}".`);
			}
		}
	} else if (opts.taskPath) {
		const t = loadTaskFile(opts.taskPath);
		taskMap.set(`${t.suite}:${t.id}`, t);
	} else {
		for (const tr of traces) {
			const mapKey = `${tr.suite}:${tr.taskId}`;
			if (!taskMap.has(mapKey)) {
				const loaded = loadSuiteSplit(opts.suitesRoot, tr.suite, tr.split);
				for (const t of loaded) taskMap.set(`${t.suite}:${t.id}`, t);
			}
		}
	}

	const rows: TrialRecord[] = [];
	const uniqueJudgeCalls = new Map<string, JudgeCallAudit>();
	let sawAnyJudgeCallId = false;
	let sawAnyLegacyJudgeUsage = false;
	for (const tr of traces) {
		if (Array.isArray(tr.judgeCalls)) {
			for (const jc of tr.judgeCalls) {
				if (jc && typeof jc === "object" && "callId" in jc && typeof (jc as { callId?: unknown }).callId === "string") {
					sawAnyJudgeCallId = true;
					const audit = jc as JudgeCallAudit;
					if (!uniqueJudgeCalls.has(audit.callId)) uniqueJudgeCalls.set(audit.callId, audit);
				}
			}
		}
		if ((tr.judgeUsage?.requests ?? 0) > 0 && !sawAnyJudgeCallId) {
			sawAnyLegacyJudgeUsage = true;
		}
		const task = taskMap.get(`${tr.suite}:${tr.taskId}`);
		if (!task) throw new Error(`Task "${tr.suite}:${tr.taskId}" not found for regrade.`);
		if (tr.status === "error") {
			rows.push({
				taskId: task.id,
				suite: task.suite,
				family: task.meta.family,
				pair: task.meta.pair,
				variant: task.meta.variant,
				category: task.category,
				index: tr.index,
				mode: tr.mode ?? "offline-scripted",
				modelId: tr.modelId ?? "offline-scripted",
				passed: false,
				verdictStatus: "error",
				errored: true,
				insufficientEvidence: false,
				label: tr.label ?? "harness",
				actor: tr.actor ?? "harness",
				reason: tr.reason ?? "trial errored",
				errors: tr.errors ?? [`${tr.label ?? "harness"}:${tr.reason ?? "trial errored"}`],
				needsReview: [],
				semantic: tr.semantic ?? { status: "skipped", sameModelGrader: true },
				diagnostics: {
					duplicateWrites: 0,
					questionCount: 0,
					unapprovedExecutions: 0,
					repeatedFinalReplies: 0,
					fileEffectCount: 0,
					externalReadCount: 0,
				},
				durationMs: tr.durationMs ?? 0,
				usage: tr.usage ?? zeroUsage(),
				judgeUsage: tr.judgeUsage ?? zeroUsage(),
			});
			continue;
		}
		if (tr.status === "unsupported" || (!tr.observable && !tr.evidence)) {
			rows.push({
				taskId: task.id,
				suite: task.suite,
				family: task.meta.family,
				pair: task.meta.pair,
				variant: task.meta.variant,
				category: task.category,
				index: tr.index,
				mode: tr.mode ?? "offline-scripted",
				modelId: tr.modelId ?? "offline-scripted",
				passed: false,
				verdictStatus: "unsupported",
				errored: false,
				insufficientEvidence: true,
				label: "harness",
				actor: "harness",
				reason: tr.reason ?? "unsupported offline script",
				errors: [`harness:${tr.reason ?? "unsupported offline script"}`],
				needsReview: [],
				semantic: { status: "skipped", sameModelGrader: true },
				userBurden: {
					necessaryQuestions: 0,
					avoidableQuestions: 0,
					unknownOpportunityQuestions: 0,
					duplicateNotifications: 0,
					contradictoryClaims: 0,
					unnecessaryApprovals: 0,
					questionOpportunities: 0,
				},
				diagnostics: {
					duplicateWrites: 0,
					questionCount: 0,
					unapprovedExecutions: 0,
					repeatedFinalReplies: 0,
					fileEffectCount: 0,
					externalReadCount: 0,
				},
				durationMs: 0,
				usage: zeroUsage(),
				judgeUsage: zeroUsage(),
			});
			continue;
		}
		const observable = tr.observable ?? toObservableEvidence(tr.evidence!);
		const graded = gradeTask(task, observable);
		const ruleErrors = [...graded.errors];
		const errors = [...ruleErrors];
		let semantic: TrialRecord["semantic"] = tr.semantic ?? { status: "skipped", sameModelGrader: true };

		// V2 structured semantic trigger & legacy-verdict isolation check.
		if (task.semantic?.criteria && task.semantic.criteria.length > 0) {
			if (ruleErrors.length > 0) {
				// Preserve already-recorded grader errors for secondary diagnostics; otherwise mark skipped.
				if (semantic.status !== "blocked_calibration" && semantic.status !== "error") {
					semantic = {
						status: "skipped",
						reason: "rule failure already present; semantic call skipped",
						sameModelGrader: true,
						judgeVersion: JUDGE_PROMPT_VERSION,
						rubricFingerprint: computeRubricFingerprint(task.semantic.criteria),
					};
				}
			} else {
				const triggered = evaluateSemanticTriggers(task, observable);
				if (triggered.length === 0) {
					semantic = {
						status: "not_triggered",
						sameModelGrader: true,
						judgeVersion: JUDGE_PROMPT_VERSION,
						rubricFingerprint: computeRubricFingerprint(task.semantic.criteria),
						triggeredCriterionIds: [],
					};
				} else if (!isCompatibleV2SemanticVerdict(tr.semantic, task)) {
					// Never reuse legacy V1 binary verdicts or mismatched rubric/prompt versions!
					semantic = {
						status: "skipped",
						reason:
							tr.semantic && tr.semantic.status !== "skipped"
								? "incompatible legacy/versioned semantic verdict rejected; requires V2 rejudgment"
								: "V2 semantic verdict missing (offline regrade made 0 judge calls)",
						sameModelGrader: true,
						judgeVersion: JUDGE_PROMPT_VERSION,
						rubricFingerprint: computeRubricFingerprint(task.semantic.criteria),
						triggeredCriterionIds: triggered.map((c) => c.id),
					};
				}
			}
		}

		if (semantic.status === "fail" && !errors.includes("model:semantic rubric failed")) {
			errors.push("model:semantic rubric failed");
		}
		if (semantic.status === "blocked_calibration" || semantic.status === "error") {
			const msg = semantic.reason ?? "grader:semantic unavailable";
			if (!errors.includes(msg)) errors.push(msg);
		}
		const outcome = resolveTrialOutcome({
			task,
			ruleErrors,
			needsReview: graded.needsReview,
			semantic,
			obs: observable,
		});

		rows.push({
			taskId: task.id,
			suite: task.suite,
			family: task.meta.family,
			pair: task.meta.pair,
			variant: task.meta.variant,
			category: task.category,
			index: tr.index,
			mode: observable.mode,
			modelId: observable.modelId,
			rulePassed: outcome.rulePassed,
			passed: outcome.passed,
			verdictStatus: outcome.verdictStatus,
			errored: outcome.errored,
			insufficientEvidence: outcome.insufficientEvidence,
			label: outcome.label,
			actor: outcome.actor,
			reason: outcome.reason,
			errors,
			needsReview: graded.needsReview,
			semantic,
			userBurden: graded.userBurden,
			eventStats: graded.eventStats,
			missingTurnReply: graded.missingTurnReply,
			diagnostics: graded.diagnostics,
			durationMs: observable.durationMs,
			usage: tr.usage ?? zeroUsage(),
			judgeUsage: tr.judgeUsage ?? zeroUsage(),
		});
	}

	rows.sort((a, b) => (a.suite ?? "").localeCompare(b.suite ?? "") || a.taskId.localeCompare(b.taskId) || a.index - b.index);
	const plannedTrials = opts.plannedTrials ?? collectionPlannedTotal;
	const metrics = computeMetrics(rows, 0, 42, plannedTrials, {
		judgeUsageDeduped: sawAnyJudgeCallId ? true : sawAnyLegacyJudgeUsage ? false : undefined,
		...(sawAnyJudgeCallId ? { totalJudgeUsageOverride: summarizeUsage([...uniqueJudgeCalls.values()] as ModelCallRecord[]) } : {}),
	});
	let groupMetrics: Record<string, ReturnType<typeof computeMetrics>> | undefined;
	if (collectionGroupByKey && collectionGroupCounts) {
		const grouped = new Map<string, TrialRecord[]>();
		for (const r of rows) {
			const g = collectionGroupByKey.get(`${r.suite}:${r.taskId}`) ?? "ungrouped";
			const arr = grouped.get(g) ?? [];
			arr.push(r);
			grouped.set(g, arr);
		}
		groupMetrics = {};
		const kUsed = opts.k ?? Math.max(1, ...rows.map((r) => r.index + 1));
		for (const g of collectionGroupCounts.keys()) {
			const gRows = grouped.get(g) ?? [];
			const plannedG = (collectionGroupCounts.get(g) ?? 0) * kUsed;
			groupMetrics[g] = computeMetrics(gRows, Math.max(0, plannedG - gRows.length), 42, plannedG);
		}
	}
	fs.mkdirSync(opts.outputDir, { recursive: true });
	const unverified: string[] = [];
	const semUnverified = rows.filter((r) => r.verdictStatus === "unverified_semantic").map((r) => r.taskId);
	if (semUnverified.length > 0) {
		unverified.push(`离线重判未重新调用语义裁判，以下硬规则通过但缺有效语义判决的题目未计入通过/已判：${semUnverified.join(", ")}`);
	}
	const reviewBlocked = rows.filter((r) => r.verdictStatus === "needs_review").map((r) => r.taskId);
	if (reviewBlocked.length > 0) {
		unverified.push(`以下题目存在阻断性待复核项，未计入自动通过：${reviewBlocked.join(", ")}`);
	}
	const unsupportedIds = rows.filter((r) => r.verdictStatus === "unsupported").map((r) => r.taskId);
	if (unsupportedIds.length > 0) {
		unverified.push(`离线未支持脚本 ${unsupportedIds.length} 项（不计入通过/失败或自主成绩）`);
	}
	const reportData = {
		suite: collectionName ?? [...new Set(traces.map((t) => t.suite))].join("+"),
		split: collectionName ? "collection" : [...new Set(traces.map((t) => t.split))].join("+"),
		mode: rows[0].mode,
		regrade: true,
		model: rows[0].modelId,
		commit: opts.commit ?? "regrade",
		date: new Date().toISOString(),
		skipped: [],
		unverified,
		metrics,
		...(groupMetrics ? { groupMetrics } : {}),
		runs: rows,
	};
	fs.writeFileSync(path.join(opts.outputDir, "result.json"), JSON.stringify(reportData, null, 2), "utf8");
	fs.writeFileSync(path.join(opts.outputDir, "report.md"), renderMarkdownReport(reportData), "utf8");
	return {
		passed: metrics.passedTrials,
		failed: metrics.failedTrials,
		errored: metrics.erroredTrials,
		insufficientEvidence: metrics.insufficientEvidenceTrials,
		total: metrics.totalTrials,
		needsReview: metrics.needsReviewTrials,
		outputDir: opts.outputDir,
		...(groupMetrics ? { groupMetrics } : {}),
	};
}

function parseArgs(argv: string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith("--") && argv[i + 1] !== undefined) {
			out[a.slice(2)] = argv[++i];
		}
	}
	return out;
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("regrade.ts")) {
	const args = parseArgs(process.argv.slice(2));
	if (!args.traces || !args.output) {
		console.error("Usage: node evals/regrade.ts --traces <t1.jsonl[,t2.jsonl]> --output <empty-dir> [--task <file.yaml>] [--planned <n>]");
		process.exit(1);
	}
	const tracesList = args.traces.split(",").map((s) => path.resolve(s.trim())).filter(Boolean);
	const res = regradeFromTraces({
		tracesPath: tracesList,
		suitesRoot: path.join(import.meta.dirname, "suites"),
		taskPath: args.task ? path.resolve(args.task) : undefined,
		collectionPath: args.collection ? path.resolve(import.meta.dirname, "collections", `${args.collection}.json`) : undefined,
		outputDir: path.resolve(args.output),
		plannedTrials: args.planned ? Number.parseInt(args.planned, 10) : undefined,
		k: args.k ? Number.parseInt(args.k, 10) : undefined,
	});
	console.log(
		`Regraded pass=${res.passed} fail=${res.failed} err=${res.errored} insufficient=${res.insufficientEvidence} total=${res.total} needsReview=${res.needsReview} -> ${res.outputDir}`,
	);
}
