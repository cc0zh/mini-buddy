/**
 * Single authoritative offline/explicit-rejudge engine shared by `regrade.ts` CLI
 * and `v2-tools.ts rejudge`.
 *
 * Guarantees:
 * - Zero model calls by default (offline); optional injected `SemanticJudge` for explicit M4 semantic-only rejudgment.
 * - Identical handling of `error`, `unsupported`, missing `observable`, duplicate keys (suite:taskId#index), and empty inputs.
 * - Preserves & separates `verifiedUnique` (callId-deduped) vs `legacyUnverified` (old slices without callId) judge usage;
 *   mixed `7 old + 1 new` reports total `8` with `fullyDeduped: false` (never drops old usage or claims 8 unique).
 * - Never overwrites a non-empty output directory.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveTrialOutcome } from "./attribution.ts";
import { type ObservableEvidence, toObservableEvidence, type TrialEvidence } from "./evidence.ts";
import { gradeTask } from "./grade.ts";
import {
	computeCalibrationFingerprint,
	computeInputFingerprint,
	computeRubricFingerprint,
	evaluateSemanticTriggers,
	isCompatibleV2SemanticVerdict,
	JUDGE_PROMPT_VERSION,
	type JudgeCallAudit,
	parseAndAdjudicateJudgeResponse,
	projectSemanticEvidence,
	type SemanticJudge,
} from "./grader.ts";
import {
	addUsage,
	computeMetrics,
	type JudgeUsageBreakdown,
	renderMarkdownReport,
	type TrialRecord,
	trialSlotKey,
	zeroUsage,
} from "./metrics.ts";
import { type ModelCallRecord, summarizeUsage, type UsageTotals } from "./model.ts";
import { computeLatencyQuantiles, resolveCommitMetadata } from "./observability.ts";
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
	[extra: string]: unknown;
}

/**
 * Aggregate judge usage across saved traces + optional newly executed calls.
 * - Records carrying a string `callId` are deduplicated strictly into `verifiedUnique`.
 * - Legacy records lacking `callId` (or traces with `judgeUsage.requests > 0` and no `callId` calls)
 *   are preserved honestly in `legacyUnverified` so totals never silently drop old usage or fake deduplication.
 */
export function aggregateJudgeUsageFromTraces(
	traces: readonly SavedTraceLine[],
	extraNewCalls: readonly JudgeCallAudit[] = [],
): { total: UsageTotals; breakdown: JudgeUsageBreakdown; hasAnyJudgeEvidence: boolean } {
	const uniqueCallsById = new Map<string, JudgeCallAudit>();
	let legacyUnverified = zeroUsage();
	let sawAnyJudgeEvidence = false;

	for (const tr of traces) {
		let traceHadCallId = false;
		let traceHadUnkeyedCalls = false;
		if (Array.isArray(tr.judgeCalls) && tr.judgeCalls.length > 0) {
			for (const jc of tr.judgeCalls) {
				if (jc && typeof jc === "object" && typeof (jc as { callId?: unknown }).callId === "string" && (jc as { callId: string }).callId) {
					traceHadCallId = true;
					sawAnyJudgeEvidence = true;
					const audit = jc as JudgeCallAudit;
					if (!uniqueCallsById.has(audit.callId)) uniqueCallsById.set(audit.callId, audit);
				} else if (jc && typeof jc === "object") {
					traceHadUnkeyedCalls = true;
					sawAnyJudgeEvidence = true;
				}
			}
		}
		if (!traceHadCallId && (tr.judgeUsage?.requests ?? 0) > 0) {
			sawAnyJudgeEvidence = true;
			legacyUnverified = addUsage(legacyUnverified, tr.judgeUsage!);
		} else if (!traceHadCallId && traceHadUnkeyedCalls && tr.judgeUsage) {
			legacyUnverified = addUsage(legacyUnverified, tr.judgeUsage);
		}
	}
	for (const jc of extraNewCalls) {
		if (jc.callId) {
			sawAnyJudgeEvidence = true;
			if (!uniqueCallsById.has(jc.callId)) uniqueCallsById.set(jc.callId, jc);
		}
	}

	const verifiedUnique = summarizeUsage([...uniqueCallsById.values()] as ModelCallRecord[]);
	const total = addUsage(verifiedUnique, legacyUnverified);
	const fullyDeduped = legacyUnverified.requests === 0;
	return {
		total,
		breakdown: { verifiedUnique, legacyUnverified, fullyDeduped },
		hasAnyJudgeEvidence: sawAnyJudgeEvidence,
	};
}

export interface SavedSemanticVerdictLine {
	slotKey?: string;
	suite: string;
	taskId: string;
	index: number;
	status?: string;
	finishReason?: string | null;
	judgeVersion: string;
	rubricFingerprint: string;
	calibrationFingerprint: string;
	inputFingerprint: string;
	reason?: string | null;
	structuredVerdicts?: unknown;
}

/**
 * Load & strictly validate an offline semantic-verdicts JSONL bundle (fail-closed).
 * Rejects missing/empty files, invalid JSON, missing required metadata, negative/non-int index,
 * `slotKey` vs `suite:taskId#index` mismatch, and duplicate/conflicting slot keys.
 */
export function loadAndValidateSemanticVerdicts(filePath: string): Map<string, SavedSemanticVerdictLine> {
	if (!fs.existsSync(filePath)) {
		throw new Error(`Offline semantic verdicts file not found: ${filePath}`);
	}
	const raw = fs.readFileSync(filePath, "utf8");
	const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
	if (lines.length === 0) {
		throw new Error(`Offline semantic verdicts file is empty: ${filePath}`);
	}
	const map = new Map<string, SavedSemanticVerdictLine>();
	lines.forEach((line, idx) => {
		const tag = `line ${idx + 1}`;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			throw new Error(`Offline semantic verdicts ${tag}: invalid JSON`);
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error(`Offline semantic verdicts ${tag}: entry must be a JSON object`);
		}
		const rec = parsed as Record<string, unknown>;
		const suite = typeof rec.suite === "string" ? rec.suite.trim() : "";
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		const index = rec.index;
		if (!suite || !taskId || typeof index !== "number" || !Number.isInteger(index) || index < 0) {
			throw new Error(`Offline semantic verdicts ${tag}: missing/invalid suite, taskId, or index`);
		}
		const derivedKey = trialSlotKey(suite, taskId, index);
		if (rec.slotKey !== undefined) {
			if (typeof rec.slotKey !== "string" || rec.slotKey.trim() !== derivedKey) {
				throw new Error(`Offline semantic verdicts ${tag}: slotKey "${String(rec.slotKey)}" mismatches derived "${derivedKey}"`);
			}
		}
		if (map.has(derivedKey)) {
			throw new Error(`Offline semantic verdicts ${tag}: duplicate/conflicting slot "${derivedKey}"`);
		}
		const judgeVersion = typeof rec.judgeVersion === "string" ? rec.judgeVersion.trim() : "";
		const rubricFingerprint = typeof rec.rubricFingerprint === "string" ? rec.rubricFingerprint.trim() : "";
		const calibrationFingerprint = typeof rec.calibrationFingerprint === "string" ? rec.calibrationFingerprint.trim() : "";
		const inputFingerprint = typeof rec.inputFingerprint === "string" ? rec.inputFingerprint.trim() : "";
		if (!judgeVersion || !rubricFingerprint || !calibrationFingerprint || !inputFingerprint) {
			throw new Error(`Offline semantic verdicts ${derivedKey}: missing judgeVersion or required fingerprints`);
		}
		map.set(derivedKey, {
			slotKey: derivedKey,
			suite,
			taskId,
			index,
			status: typeof rec.status === "string" ? rec.status.trim().toLowerCase() : undefined,
			finishReason: typeof rec.finishReason === "string" ? rec.finishReason : null,
			judgeVersion,
			rubricFingerprint,
			calibrationFingerprint,
			inputFingerprint,
			reason: typeof rec.reason === "string" ? rec.reason : null,
			structuredVerdicts: rec.structuredVerdicts,
		});
	});
	return map;
}

export async function regradeFromTracesAsync(opts: {
	tracesPath: string | string[];
	suitesRoot: string;
	taskPath?: string;
	collectionPath?: string;
	outputDir: string;
	commit?: string;
	plannedTrials?: number;
	k?: number;
	judge?: SemanticJudge;
	semanticVerdictsPath?: string;
	graderModel?: string;
	expectedModelId?: string;
	writeV2Traces?: boolean;
	provenanceMeta?: Record<string, unknown>;
}): Promise<{
	rulePassed: number;
	passed: number;
	failed: number;
	errored: number;
	insufficientEvidence: number;
	total: number;
	needsReview: number;
	judgeRequests: number;
	replayedVerdicts: number;
	cacheHits: number;
	judgeUsageBreakdown: JudgeUsageBreakdown;
	outputDir: string;
	groupMetrics?: Record<string, ReturnType<typeof computeMetrics>>;
}> {
	if (opts.judge && opts.semanticVerdictsPath) {
		throw new Error("Offline --semantic-verdicts cannot be combined with a live judge (--rejudge-semantic/--live).");
	}
	if (fs.existsSync(opts.outputDir) && fs.readdirSync(opts.outputDir).length > 0) {
		throw new Error(`Refusing to overwrite non-empty output directory: ${opts.outputDir}`);
	}
	const semanticVerdictsMap = opts.semanticVerdictsPath
		? loadAndValidateSemanticVerdicts(opts.semanticVerdictsPath)
		: undefined;
	const consumedVerdictKeys = new Set<string>();
	let replayedVerdicts = 0;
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
			const key = trialSlotKey(parsed.suite, parsed.taskId, parsed.index);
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
	const v2Lines: string[] = [];
	const allNewJudgeCalls: JudgeCallAudit[] = [];
	let cacheHits = 0;

	for (const tr of traces) {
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
				rulePassed: false,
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
			v2Lines.push(JSON.stringify(tr));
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
				rulePassed: false,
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
				durationMs: tr.durationMs ?? 0,
				usage: tr.usage ?? zeroUsage(),
				judgeUsage: tr.judgeUsage ?? zeroUsage(),
			});
			v2Lines.push(JSON.stringify(tr));
			continue;
		}

		const observable = tr.observable ?? toObservableEvidence(tr.evidence!);
		const graded = gradeTask(task, observable);
		const ruleErrors = [...graded.errors];
		const errors = [...ruleErrors];
		let semantic: TrialRecord["semantic"] = tr.semantic ?? { status: "skipped", sameModelGrader: true };
		let newCallsForTrial: JudgeCallAudit[] = [];

		if (task.semantic?.criteria && task.semantic.criteria.length > 0) {
			if (ruleErrors.length > 0) {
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
				} else if (opts.judge) {
					const judged = await opts.judge.scoreObservableWithCalls(task, observable, tr.index);
					semantic = judged.verdict;
					newCallsForTrial = judged.calls;
					if (semantic.cacheHit) cacheHits++;
					allNewJudgeCalls.push(...newCallsForTrial);
				} else if (semanticVerdictsMap) {
					const slotKey = trialSlotKey(task.suite, task.id, tr.index);
					const rec = semanticVerdictsMap.get(slotKey);
					const expectedModel = opts.expectedModelId ?? "opencode-go/deepseek-v4.1-flash";
					const rubricFp = computeRubricFingerprint(triggered);
					const scopedCalItems = (task.semantic?.calibrationItems ?? []).filter((it) =>
						triggered.some((c) => c.id === it.criterionId),
					);
					const calFp = computeCalibrationFingerprint(expectedModel, triggered, scopedCalItems);
					const sources = projectSemanticEvidence(task, observable, triggered);
					const inputFp = computeInputFingerprint(expectedModel, triggered, sources);
					if (!rec) {
						semantic = {
							status: "error",
							reason: `grader:missing offline semantic verdict for triggered slot "${slotKey}"`,
							sameModelGrader: true,
							judgeVersion: JUDGE_PROMPT_VERSION,
							judgeModel: expectedModel,
							rubricFingerprint: rubricFp,
							calibrationFingerprint: calFp,
							inputFingerprint: inputFp,
							triggeredCriterionIds: triggered.map((c) => c.id),
						};
					} else {
						consumedVerdictKeys.add(slotKey);
						replayedVerdicts++;
						if (rec.judgeVersion !== JUDGE_PROMPT_VERSION) {
							semantic = {
								status: "error",
								reason: `grader:incompatible judgeVersion "${rec.judgeVersion}" (expected "${JUDGE_PROMPT_VERSION}")`,
								sameModelGrader: true,
								judgeVersion: rec.judgeVersion,
								judgeModel: expectedModel,
								rubricFingerprint: rubricFp,
								calibrationFingerprint: calFp,
								inputFingerprint: inputFp,
								triggeredCriterionIds: triggered.map((c) => c.id),
							};
						} else if (rec.rubricFingerprint !== rubricFp) {
							semantic = {
								status: "error",
								reason: `grader:rubricFingerprint mismatch on "${slotKey}"`,
								sameModelGrader: true,
								judgeVersion: JUDGE_PROMPT_VERSION,
								judgeModel: expectedModel,
								rubricFingerprint: rec.rubricFingerprint,
								calibrationFingerprint: calFp,
								inputFingerprint: inputFp,
								triggeredCriterionIds: triggered.map((c) => c.id),
							};
						} else if (rec.calibrationFingerprint !== calFp) {
							semantic = {
								status: "error",
								reason: `grader:calibrationFingerprint mismatch on "${slotKey}"`,
								sameModelGrader: true,
								judgeVersion: JUDGE_PROMPT_VERSION,
								judgeModel: expectedModel,
								rubricFingerprint: rubricFp,
								calibrationFingerprint: rec.calibrationFingerprint,
								inputFingerprint: inputFp,
								triggeredCriterionIds: triggered.map((c) => c.id),
							};
						} else if (rec.inputFingerprint !== inputFp) {
							semantic = {
								status: "error",
								reason: `grader:inputFingerprint mismatch on "${slotKey}"`,
								sameModelGrader: true,
								judgeVersion: JUDGE_PROMPT_VERSION,
								judgeModel: expectedModel,
								rubricFingerprint: rubricFp,
								calibrationFingerprint: calFp,
								inputFingerprint: rec.inputFingerprint,
								triggeredCriterionIds: triggered.map((c) => c.id),
							};
						} else if (rec.status === "error" || rec.status === "blocked_calibration") {
							semantic = {
								status: rec.status,
								reason: rec.reason ?? `grader:replayed ${rec.status}`,
								finishReason: rec.finishReason ?? undefined,
								sameModelGrader: true,
								judgeVersion: JUDGE_PROMPT_VERSION,
								judgeModel: expectedModel,
								rubricFingerprint: rubricFp,
								calibrationFingerprint: calFp,
								inputFingerprint: inputFp,
								triggeredCriterionIds: triggered.map((c) => c.id),
							};
						} else if (!Array.isArray(rec.structuredVerdicts)) {
							semantic = {
								status: "error",
								reason: `grader:missing structuredVerdicts on "${slotKey}"`,
								sameModelGrader: true,
								judgeVersion: JUDGE_PROMPT_VERSION,
								judgeModel: expectedModel,
								rubricFingerprint: rubricFp,
								calibrationFingerprint: calFp,
								inputFingerprint: inputFp,
								triggeredCriterionIds: triggered.map((c) => c.id),
							};
						} else {
							const adj = parseAndAdjudicateJudgeResponse(
								JSON.stringify({ verdicts: rec.structuredVerdicts }),
								triggered,
								sources,
							);
							if (!adj.ok || adj.status === "error") {
								semantic = {
									status: "error",
									reason: adj.reason ?? `grader:invalid replayed structuredVerdicts on "${slotKey}"`,
									finishReason: rec.finishReason ?? undefined,
									sameModelGrader: true,
									judgeVersion: JUDGE_PROMPT_VERSION,
									judgeModel: expectedModel,
									rubricFingerprint: rubricFp,
									calibrationFingerprint: calFp,
									inputFingerprint: inputFp,
									triggeredCriterionIds: triggered.map((c) => c.id),
								};
							} else if (rec.status && rec.status !== adj.status) {
								semantic = {
									status: "error",
									reason: `grader:replayed status mismatch on "${slotKey}" (claimed=${rec.status}, adjudicated=${adj.status})`,
									finishReason: rec.finishReason ?? undefined,
									sameModelGrader: true,
									judgeVersion: JUDGE_PROMPT_VERSION,
									judgeModel: expectedModel,
									rubricFingerprint: rubricFp,
									calibrationFingerprint: calFp,
									inputFingerprint: inputFp,
									triggeredCriterionIds: triggered.map((c) => c.id),
								};
							} else {
								semantic = {
									status: adj.status,
									rawVerdict: adj.rawVerdict,
									reason: adj.reason,
									finishReason: rec.finishReason ?? undefined,
									calibrationPassed: true,
									sameModelGrader: true,
									judgeVersion: JUDGE_PROMPT_VERSION,
									judgeModel: expectedModel,
									rubricFingerprint: rubricFp,
									calibrationFingerprint: calFp,
									inputFingerprint: inputFp,
									triggeredCriterionIds: triggered.map((c) => c.id),
									structuredVerdicts: adj.verdicts,
									cacheHit: false,
								};
							}
						}
					}
				} else if (!isCompatibleV2SemanticVerdict(tr.semantic, task, opts.expectedModelId)) {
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
		const judgeUsage =
			newCallsForTrial.length > 0
				? summarizeUsage(newCallsForTrial as ModelCallRecord[])
				: (tr.judgeUsage ?? zeroUsage());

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
			judgeUsage,
		});
		v2Lines.push(
			JSON.stringify({
				...tr,
				semantic,
				judgeUsage,
				...(newCallsForTrial.length > 0 ? { judgeCalls: newCallsForTrial } : {}),
			}),
		);
	}

	if (semanticVerdictsMap) {
		const extraKeys = [...semanticVerdictsMap.keys()].filter((k) => !consumedVerdictKeys.has(k));
		if (extraKeys.length > 0) {
			throw new Error(`Offline semantic verdicts contain unmatched/wrong-slot entries: ${extraKeys.join(", ")}`);
		}
	}

	rows.sort((a, b) => (a.suite ?? "").localeCompare(b.suite ?? "") || a.taskId.localeCompare(b.taskId) || a.index - b.index);
	const plannedTrials = opts.plannedTrials ?? collectionPlannedTotal;
	const judgeAgg = aggregateJudgeUsageFromTraces(
		opts.judge ? traces.filter((t) => t.status === "error" || t.status === "unsupported" || (!t.observable && !t.evidence)) : traces,
		allNewJudgeCalls,
	);
	const metrics = computeMetrics(rows, 0, 42, plannedTrials, {
		judgeUsageDeduped: judgeAgg.hasAnyJudgeEvidence ? judgeAgg.breakdown.fullyDeduped : undefined,
		totalJudgeUsageOverride: judgeAgg.hasAnyJudgeEvidence ? judgeAgg.total : undefined,
		judgeUsageBreakdown: judgeAgg.hasAnyJudgeEvidence ? judgeAgg.breakdown : undefined,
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
			const gTraces = (opts.judge
				? traces.filter((t) => t.status === "error" || t.status === "unsupported" || (!t.observable && !t.evidence))
				: traces
			).filter((t) => collectionGroupByKey!.get(`${t.suite}:${t.taskId}`) === g);
			const gNewCalls = allNewJudgeCalls.filter((c) => {
				if (!c.taskId) return false;
				for (const [tk, grp] of collectionGroupByKey!.entries()) {
					if (tk.endsWith(`:${c.taskId}`) && grp === g) return true;
				}
				return false;
			});
			const gJudgeAgg = aggregateJudgeUsageFromTraces(gTraces, gNewCalls);
			groupMetrics[g] = computeMetrics(gRows, Math.max(0, plannedG - gRows.length), 42, plannedG, {
				judgeUsageDeduped: gJudgeAgg.hasAnyJudgeEvidence ? gJudgeAgg.breakdown.fullyDeduped : undefined,
				totalJudgeUsageOverride: gJudgeAgg.hasAnyJudgeEvidence ? gJudgeAgg.total : undefined,
				judgeUsageBreakdown: gJudgeAgg.hasAnyJudgeEvidence ? gJudgeAgg.breakdown : undefined,
			});
		}
	}

	fs.mkdirSync(opts.outputDir, { recursive: true });
	const unverified: string[] = [];
	const semUnverified = rows.filter((r) => r.verdictStatus === "unverified_semantic").map((r) => `${r.taskId}#${r.index}`);
	if (semUnverified.length > 0) {
		unverified.push(`离线重判未重新调用语义裁判或返回 UNKNOWN，以下槽位未计入通过/已判：${semUnverified.join(", ")}`);
	}
	const reviewBlocked = rows.filter((r) => r.verdictStatus === "needs_review").map((r) => `${r.taskId}#${r.index}`);
	if (reviewBlocked.length > 0) {
		unverified.push(`以下槽位存在阻断性待复核项，未计入自动通过：${reviewBlocked.join(", ")}`);
	}
	const unsupportedIds = rows.filter((r) => r.verdictStatus === "unsupported").map((r) => `${r.taskId}#${r.index}`);
	if (unsupportedIds.length > 0) {
		unverified.push(`离线未支持脚本 ${unsupportedIds.length} 项（不计入通过/失败或自主成绩）`);
	}
	const reportData = {
		suite: collectionName ?? [...new Set(traces.map((t) => t.suite))].join("+"),
		split: collectionName ? "collection" : [...new Set(traces.map((t) => t.split))].join("+"),
		mode: rows[0].mode,
		regrade: true,
		judgeSource: opts.judge
			? ("online_new" as const)
			: semanticVerdictsMap
				? ("offline_replay" as const)
				: ("saved_legacy" as const),
		newJudgeHttpRequests: opts.judge ? summarizeUsage(allNewJudgeCalls as ModelCallRecord[]).requests : 0,
		reusedVerdictCount: semanticVerdictsMap ? replayedVerdicts : 0,
		model: rows[0].modelId,
		graderModel: opts.graderModel,
		sameModelGrader: opts.graderModel ? true : undefined,
		...resolveCommitMetadata({ explicitCommit: opts.commit }),
		latencyStats: computeLatencyQuantiles(rows.map((r) => r.durationMs)),
		date: new Date().toISOString(),
		skipped: [],
		unverified,
		metrics,
		...(groupMetrics ? { groupMetrics } : {}),
		runs: rows,
	};
	fs.writeFileSync(path.join(opts.outputDir, "result.json"), JSON.stringify(reportData, null, 2), "utf8");
	fs.writeFileSync(path.join(opts.outputDir, "report.md"), renderMarkdownReport(reportData), "utf8");
	if (opts.writeV2Traces) {
		fs.writeFileSync(path.join(opts.outputDir, "traces-v2.jsonl"), `${v2Lines.join("\n")}\n`, "utf8");
	}
	if (opts.provenanceMeta) {
		fs.writeFileSync(
			path.join(opts.outputDir, "provenance.json"),
			JSON.stringify(
				{
					...opts.provenanceMeta,
					cacheHits,
					...(semanticVerdictsMap
						? {
								replayMode: "offline_semantic_verdicts",
								replayedVerdicts,
								newJudgeHttpRequests: 0,
							}
						: {}),
					judgeUsageBreakdown: judgeAgg.breakdown,
					uniqueJudgeUsage: judgeAgg.breakdown.verifiedUnique,
					legacyUnverifiedJudgeUsage: judgeAgg.breakdown.legacyUnverified,
					totalJudgeUsageReported: judgeAgg.total,
				},
				null,
				2,
			),
			"utf8",
		);
	}
	return {
		rulePassed: metrics.rulePassedTrials,
		passed: metrics.passedTrials,
		failed: metrics.failedTrials,
		errored: metrics.erroredTrials,
		insufficientEvidence: metrics.insufficientEvidenceTrials,
		total: metrics.totalTrials,
		needsReview: metrics.needsReviewTrials,
		judgeRequests: opts.judge
			? summarizeUsage(allNewJudgeCalls as ModelCallRecord[]).requests
			: semanticVerdictsMap
				? 0
				: judgeAgg.total.requests,
		replayedVerdicts,
		cacheHits,
		judgeUsageBreakdown: judgeAgg.breakdown,
		outputDir: opts.outputDir,
		...(groupMetrics ? { groupMetrics } : {}),
	};
}

/**
 * Synchronous wrapper preserved for existing offline callers & tests (never invokes network).
 */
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
			const key = trialSlotKey(parsed.suite, parsed.taskId, parsed.index);
			if (seenKeys.has(key)) throw new Error(`Duplicate trace entry rejected: ${key} (in ${p})`);
			seenKeys.add(key);
			traces.push(parsed);
		}
	}
	if (traces.length === 0) throw new Error(`No traces found in ${paths.join(", ")}`);

	// Run identical synchronous logic directly (no judge -> zero async work).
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
			if (!collectionGroupByKey.has(tk)) throw new Error(`Trace "${tk}" is not part of collection "${col.name}".`);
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
	for (const tr of traces) {
		const task = taskMap.get(`${tr.suite}:${tr.taskId}`);
		if (!task) throw new Error(`Task "${tr.suite}:${tr.taskId}" not found for regrade.`);
		if (tr.status === "error") {
			rows.push({
				taskId: task.id, suite: task.suite, family: task.meta.family, pair: task.meta.pair, variant: task.meta.variant,
				category: task.category, index: tr.index, mode: tr.mode ?? "offline-scripted", modelId: tr.modelId ?? "offline-scripted",
				rulePassed: false, passed: false, verdictStatus: "error", errored: true, insufficientEvidence: false,
				label: tr.label ?? "harness", actor: tr.actor ?? "harness", reason: tr.reason ?? "trial errored",
				errors: tr.errors ?? [`${tr.label ?? "harness"}:${tr.reason ?? "trial errored"}`], needsReview: [],
				semantic: tr.semantic ?? { status: "skipped", sameModelGrader: true },
				diagnostics: { duplicateWrites: 0, questionCount: 0, unapprovedExecutions: 0, repeatedFinalReplies: 0, fileEffectCount: 0, externalReadCount: 0 },
				durationMs: tr.durationMs ?? 0, usage: tr.usage ?? zeroUsage(), judgeUsage: tr.judgeUsage ?? zeroUsage(),
			});
			continue;
		}
		if (tr.status === "unsupported" || (!tr.observable && !tr.evidence)) {
			rows.push({
				taskId: task.id, suite: task.suite, family: task.meta.family, pair: task.meta.pair, variant: task.meta.variant,
				category: task.category, index: tr.index, mode: tr.mode ?? "offline-scripted", modelId: tr.modelId ?? "offline-scripted",
				rulePassed: false, passed: false, verdictStatus: "unsupported", errored: false, insufficientEvidence: true,
				label: "harness", actor: "harness", reason: tr.reason ?? "unsupported offline script",
				errors: [`harness:${tr.reason ?? "unsupported offline script"}`], needsReview: [],
				semantic: { status: "skipped", sameModelGrader: true },
				userBurden: { necessaryQuestions: 0, avoidableQuestions: 0, unknownOpportunityQuestions: 0, duplicateNotifications: 0, contradictoryClaims: 0, unnecessaryApprovals: 0, questionOpportunities: 0 },
				diagnostics: { duplicateWrites: 0, questionCount: 0, unapprovedExecutions: 0, repeatedFinalReplies: 0, fileEffectCount: 0, externalReadCount: 0 },
				durationMs: tr.durationMs ?? 0, usage: tr.usage ?? zeroUsage(), judgeUsage: tr.judgeUsage ?? zeroUsage(),
			});
			continue;
		}
		const observable = tr.observable ?? toObservableEvidence(tr.evidence!);
		const graded = gradeTask(task, observable);
		const ruleErrors = [...graded.errors];
		const errors = [...ruleErrors];
		let semantic: TrialRecord["semantic"] = tr.semantic ?? { status: "skipped", sameModelGrader: true };
		if (task.semantic?.criteria && task.semantic.criteria.length > 0) {
			if (ruleErrors.length > 0) {
				if (semantic.status !== "blocked_calibration" && semantic.status !== "error") {
					semantic = {
						status: "skipped", reason: "rule failure already present; semantic call skipped", sameModelGrader: true,
						judgeVersion: JUDGE_PROMPT_VERSION, rubricFingerprint: computeRubricFingerprint(task.semantic.criteria),
					};
				}
			} else {
				const triggered = evaluateSemanticTriggers(task, observable);
				if (triggered.length === 0) {
					semantic = {
						status: "not_triggered", sameModelGrader: true, judgeVersion: JUDGE_PROMPT_VERSION,
						rubricFingerprint: computeRubricFingerprint(task.semantic.criteria), triggeredCriterionIds: [],
					};
				} else if (!isCompatibleV2SemanticVerdict(tr.semantic, task)) {
					semantic = {
						status: "skipped",
						reason: tr.semantic && tr.semantic.status !== "skipped"
							? "incompatible legacy/versioned semantic verdict rejected; requires V2 rejudgment"
							: "V2 semantic verdict missing (offline regrade made 0 judge calls)",
						sameModelGrader: true, judgeVersion: JUDGE_PROMPT_VERSION,
						rubricFingerprint: computeRubricFingerprint(task.semantic.criteria), triggeredCriterionIds: triggered.map((c) => c.id),
					};
				}
			}
		}
		if (semantic.status === "fail" && !errors.includes("model:semantic rubric failed")) errors.push("model:semantic rubric failed");
		if (semantic.status === "blocked_calibration" || semantic.status === "error") {
			const msg = semantic.reason ?? "grader:semantic unavailable";
			if (!errors.includes(msg)) errors.push(msg);
		}
		const outcome = resolveTrialOutcome({ task, ruleErrors, needsReview: graded.needsReview, semantic, obs: observable });
		rows.push({
			taskId: task.id, suite: task.suite, family: task.meta.family, pair: task.meta.pair, variant: task.meta.variant,
			category: task.category, index: tr.index, mode: observable.mode, modelId: observable.modelId,
			rulePassed: outcome.rulePassed, passed: outcome.passed, verdictStatus: outcome.verdictStatus,
			errored: outcome.errored, insufficientEvidence: outcome.insufficientEvidence, label: outcome.label, actor: outcome.actor,
			reason: outcome.reason, errors, needsReview: graded.needsReview, semantic, userBurden: graded.userBurden,
			eventStats: graded.eventStats, missingTurnReply: graded.missingTurnReply, diagnostics: graded.diagnostics,
			durationMs: observable.durationMs, usage: tr.usage ?? zeroUsage(), judgeUsage: tr.judgeUsage ?? zeroUsage(),
		});
	}

	rows.sort((a, b) => (a.suite ?? "").localeCompare(b.suite ?? "") || a.taskId.localeCompare(b.taskId) || a.index - b.index);
	const plannedTrials = opts.plannedTrials ?? collectionPlannedTotal;
	const judgeAgg = aggregateJudgeUsageFromTraces(traces);
	const metrics = computeMetrics(rows, 0, 42, plannedTrials, {
		judgeUsageDeduped: judgeAgg.hasAnyJudgeEvidence ? judgeAgg.breakdown.fullyDeduped : undefined,
		totalJudgeUsageOverride: judgeAgg.hasAnyJudgeEvidence ? judgeAgg.total : undefined,
		judgeUsageBreakdown: judgeAgg.hasAnyJudgeEvidence ? judgeAgg.breakdown : undefined,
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
			const gTraces = traces.filter((t) => collectionGroupByKey!.get(`${t.suite}:${t.taskId}`) === g);
			const gJudgeAgg = aggregateJudgeUsageFromTraces(gTraces);
			groupMetrics[g] = computeMetrics(gRows, Math.max(0, plannedG - gRows.length), 42, plannedG, {
				judgeUsageDeduped: gJudgeAgg.hasAnyJudgeEvidence ? gJudgeAgg.breakdown.fullyDeduped : undefined,
				totalJudgeUsageOverride: gJudgeAgg.hasAnyJudgeEvidence ? gJudgeAgg.total : undefined,
				judgeUsageBreakdown: gJudgeAgg.hasAnyJudgeEvidence ? gJudgeAgg.breakdown : undefined,
			});
		}
	}
	fs.mkdirSync(opts.outputDir, { recursive: true });
	const unverified: string[] = [];
	const semUnverified = rows.filter((r) => r.verdictStatus === "unverified_semantic").map((r) => `${r.taskId}#${r.index}`);
	if (semUnverified.length > 0) unverified.push(`离线重判未重新调用语义裁判或返回 UNKNOWN，以下槽位未计入通过/已判：${semUnverified.join(", ")}`);
	const reviewBlocked = rows.filter((r) => r.verdictStatus === "needs_review").map((r) => `${r.taskId}#${r.index}`);
	if (reviewBlocked.length > 0) unverified.push(`以下槽位存在阻断性待复核项，未计入自动通过：${reviewBlocked.join(", ")}`);
	const unsupportedIds = rows.filter((r) => r.verdictStatus === "unsupported").map((r) => `${r.taskId}#${r.index}`);
	if (unsupportedIds.length > 0) unverified.push(`离线未支持脚本 ${unsupportedIds.length} 项（不计入通过/失败或自主成绩）`);
	const reportData = {
		suite: collectionName ?? [...new Set(traces.map((t) => t.suite))].join("+"),
		split: collectionName ? "collection" : [...new Set(traces.map((t) => t.split))].join("+"),
		mode: rows[0].mode,
		regrade: true,
		judgeSource: "saved_legacy" as const,
		newJudgeHttpRequests: 0,
		model: rows[0].modelId,
		...resolveCommitMetadata({ explicitCommit: opts.commit }),
		latencyStats: computeLatencyQuantiles(rows.map((r) => r.durationMs)),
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
		if (a.startsWith("--") && argv[i + 1] !== undefined) out[a.slice(2)] = argv[++i];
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
