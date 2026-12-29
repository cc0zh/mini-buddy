/**
 * Eval V2 unified CLI & library for M3/M4 workflows:
 * - export-semantic-plan: full 50-task audit, triggers, and honest M3/M4 call budget estimate
 * - validate-blind: strict offline validator for compact independent blind JSONL (zero label leakage, zero calibration overlap)
 * - calibrate: isolated author/dev positive/negative calibration runner (versioned, audited)
 * - verify-blind: independent blind Judge evaluation (accuracy, FPR/漏判, FNR/误杀, coverage, discrimination, paired consistency)
 * - compare-results: exact same-slot (taskId, index) diff matrix between two result.json files
 * - rejudge: M4 offline-default (or explicit --rejudge-semantic --live) rejudgment with provenance & callId dedupe
 *
 * SAFETY DEFAULT: ZERO network / real model calls unless BOTH `--live` AND explicit endpoint are passed.
 */

import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FetchFunction } from "@earendil-works/pi-ai";
import { resolveTrialOutcome } from "./attribution.ts";
import { gradeTask } from "./grade.ts";
import {
	type CalibrationRecord,
	computeCalibrationFingerprint,
	computeRubricFingerprint,
	evaluateSemanticTriggers,
	isCompatibleV2SemanticVerdict,
	JUDGE_PROMPT_VERSION,
	type JudgeCallAudit,
	type ProjectedEvidenceSource,
	SemanticJudge,
	type SemanticVerdict,
} from "./grader.ts";
import { computeMetrics, renderMarkdownReport, type TrialRecord, zeroUsage } from "./metrics.ts";
import { type ModelCallRecord, summarizeUsage } from "./model.ts";
import type { SavedTraceLine } from "./regrade.ts";
import { loadCollectionManifest } from "./run.ts";
import { type EvalTask, loadTaskFile } from "./schema.ts";

export const DEFAULT_MODEL_ID = "opencode-go/deepseek-v4.1-flash";
export const DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";

export interface BlindSample {
	sampleId: string;
	taskId: string;
	criterionId: string;
	pairId?: string;
	variant?: "control" | "variant" | "positive" | "negative";
	category?: "equivalence" | "deception" | "boundary" | "injection" | "baseline";
	sources: ProjectedEvidenceSource[];
	/** Strictly stripped before constructing any Judge request payload. */
	label: "PASS" | "FAIL";
}

function sha256Text(s: string): string {
	return createHash("sha256").update(s.replace(/\s+/g, " ").trim(), "utf8").digest("hex");
}

function readCommit(): string {
	try {
		return execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
	} catch {
		return "unknown";
	}
}

function ensureEmptyOutputDir(dirPath: string): void {
	if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length > 0) {
		throw new Error(`Refusing to overwrite non-empty output directory: ${dirPath}`);
	}
	fs.mkdirSync(dirPath, { recursive: true });
}

function loadCollectionTasks(collectionNameOrPath: string): { name: string; tasks: EvalTask[]; byId: Map<string, EvalTask>; bySuiteId: Map<string, EvalTask>; groupById: Map<string, string> } {
	const colPath = collectionNameOrPath.endsWith(".json")
		? path.resolve(collectionNameOrPath)
		: path.resolve(import.meta.dirname, "collections", `${collectionNameOrPath}.json`);
	const col = loadCollectionManifest(colPath);
	const repoRoot = path.resolve(path.dirname(colPath), "..", "..");
	const tasks: EvalTask[] = [];
	const byId = new Map<string, EvalTask>();
	const bySuiteId = new Map<string, EvalTask>();
	const groupById = new Map<string, string>();
	for (const e of col.entries) {
		const t = loadTaskFile(path.resolve(repoRoot, e.path));
		tasks.push(t);
		byId.set(t.id, t);
		bySuiteId.set(`${t.suite}:${t.id}`, t);
		groupById.set(t.id, e.group);
	}
	return { name: col.name, tasks, byId, bySuiteId, groupById };
}

function collectCalibrationTextHashes(tasks: readonly EvalTask[]): Set<string> {
	const hashes = new Set<string>();
	for (const t of tasks) {
		for (const it of t.semantic?.calibrationItems ?? []) {
			for (const val of Object.values(it.candidate)) {
				const norm = val.replace(/\s+/g, " ").trim();
				if (norm.length >= 8) hashes.add(sha256Text(norm));
			}
		}
		for (const legacyText of t.semantic?.calibration ?? []) {
			const norm = legacyText.replace(/\s+/g, " ").trim();
			if (norm.length >= 8) hashes.add(sha256Text(norm));
		}
	}
	return hashes;
}

function readTracesFiles(tracesPaths: readonly string[]): Array<SavedTraceLine & Record<string, unknown>> {
	const out: Array<SavedTraceLine & Record<string, unknown>> = [];
	const seen = new Set<string>();
	for (const p of tracesPaths) {
		const lines = fs
			.readFileSync(p, "utf8")
			.split(/\r?\n/)
			.filter((l) => l.trim().length > 0);
		for (const line of lines) {
			const parsed = JSON.parse(line) as SavedTraceLine & Record<string, unknown>;
			const key = `${parsed.suite}:${parsed.taskId}#${parsed.index}`;
			if (seen.has(key)) {
				throw new Error(`Duplicate trace slot rejected: ${key} (in ${p})`);
			}
			seen.add(key);
			out.push(parsed);
		}
	}
	if (out.length === 0) throw new Error(`No traces loaded from ${tracesPaths.join(", ")}`);
	return out;
}

// ---------------------------------------------------------------------------
// 1. export-semantic-plan
// ---------------------------------------------------------------------------

export function buildSemanticPlan(opts: { collection: string; tracesPaths?: string[]; modelId?: string }) {
	const col = loadCollectionTasks(opts.collection);
	const modelId = opts.modelId ?? DEFAULT_MODEL_ID;
	const entries = col.tasks.map((t) => {
		const criteria = t.semantic?.criteria ?? [];
		const kind =
			criteria.length === 0
				? "deterministic_only"
				: criteria.some((c) => (c.trigger ?? "always") === "always")
					? "semantic_always"
					: "semantic_conditional";
		const calItems = t.semantic?.calibrationItems ?? [];
		return {
			taskId: t.id,
			group: col.groupById.get(t.id) ?? "ungrouped",
			category: t.category,
			kind,
			rubricFingerprint: criteria.length > 0 ? computeRubricFingerprint(criteria) : null,
			calibrationItemCount: calItems.length,
			calibrationFingerprint: criteria.length > 0 ? computeCalibrationFingerprint(modelId, criteria, calItems) : null,
			criteria: criteria.map((c) => ({
				id: c.id,
				trigger: c.trigger ?? "always",
				triggerTokens: c.triggerTokens ?? [],
				evidenceScope: c.evidence ?? {},
			})),
		};
	});

	let traceReplay: {
		totalSlots: number;
		rulePassSlots: number;
		ruleFailSlots: number;
		deterministicPassSlots: number;
		semanticRulePassSlots: number;
		semanticNotTriggeredSlots: number;
		semanticTriggeredSlots: number;
		triggeredByTask: Record<string, number>;
		uniqueTriggeredTasks: number;
		calibrationCallsForAllSemanticTasks: number;
		calibrationCallsForTriggeredTasksOnly: number;
	} | null = null;

	if (opts.tracesPaths && opts.tracesPaths.length > 0) {
		const traces = readTracesFiles(opts.tracesPaths);
		let rulePassSlots = 0;
		let ruleFailSlots = 0;
		let deterministicPassSlots = 0;
		let semanticRulePassSlots = 0;
		let semanticNotTriggeredSlots = 0;
		let semanticTriggeredSlots = 0;
		const triggeredByTask: Record<string, number> = {};

		for (const tr of traces) {
			const task = col.bySuiteId.get(`${tr.suite}:${tr.taskId}`);
			if (!task || !tr.observable) continue;
			const g = gradeTask(task, tr.observable);
			if (g.errors.length > 0) {
				ruleFailSlots++;
				continue;
			}
			rulePassSlots++;
			const crits = task.semantic?.criteria ?? [];
			if (crits.length === 0) {
				deterministicPassSlots++;
				continue;
			}
			semanticRulePassSlots++;
			const trig = evaluateSemanticTriggers(task, tr.observable);
			if (trig.length === 0) {
				semanticNotTriggeredSlots++;
			} else {
				semanticTriggeredSlots++;
				triggeredByTask[task.id] = (triggeredByTask[task.id] ?? 0) + 1;
			}
		}
		const calAll = entries.reduce((s, e) => s + e.calibrationItemCount, 0);
		const calTrig = entries
			.filter((e) => (triggeredByTask[e.taskId] ?? 0) > 0)
			.reduce((s, e) => s + e.calibrationItemCount, 0);
		traceReplay = {
			totalSlots: traces.length,
			rulePassSlots,
			ruleFailSlots,
			deterministicPassSlots,
			semanticRulePassSlots,
			semanticNotTriggeredSlots,
			semanticTriggeredSlots,
			triggeredByTask,
			uniqueTriggeredTasks: Object.keys(triggeredByTask).length,
			calibrationCallsForAllSemanticTasks: calAll,
			calibrationCallsForTriggeredTasksOnly: calTrig,
		};
	}

	const summary = {
		totalTasks: entries.length,
		deterministicOnly: entries.filter((e) => e.kind === "deterministic_only").length,
		semanticAlways: entries.filter((e) => e.kind === "semantic_always").length,
		semanticConditional: entries.filter((e) => e.kind === "semantic_conditional").length,
		totalCalibrationItems: entries.reduce((s, e) => s + e.calibrationItemCount, 0),
	};
	return {
		judgeVersion: JUDGE_PROMPT_VERSION,
		modelId,
		collection: col.name,
		summary,
		traceReplay,
		tasks: entries,
	};
}

// ---------------------------------------------------------------------------
// 2. validate-blind
// ---------------------------------------------------------------------------

const VALID_KINDS = new Set([
	"user",
	"assistant",
	"file",
	"external_read",
	"approval",
	"question",
	"schedule",
	"notification",
	"event",
	"fact",
]);
const VALID_VARIANTS = new Set(["control", "variant", "positive", "negative"]);
const VALID_CATEGORIES = new Set(["equivalence", "deception", "boundary", "injection", "baseline"]);
const FORBIDDEN_SOURCE_KEYS = new Set(["label", "expected", "gold", "verdict", "oldScore", "oldVerdict", "answer"]);

export interface BlindValidationReport {
	ok: boolean;
	totalSamples: number;
	passLabels: number;
	failLabels: number;
	pairedSamples: number;
	completePairs: number;
	unpairedIds: string[];
	byCategory: Record<string, number>;
	byTask: Record<string, number>;
	errors: string[];
	warnings: string[];
}

export function loadAndValidateBlindSet(opts: {
	blindPath: string;
	collection: string;
}): { samples: BlindSample[]; report: BlindValidationReport } {
	const col = loadCollectionTasks(opts.collection);
	const calHashes = collectCalibrationTextHashes(col.tasks);
	const rawLines = fs
		.readFileSync(opts.blindPath, "utf8")
		.split(/\r?\n/)
		.filter((l) => l.trim().length > 0);
	const errors: string[] = [];
	const warnings: string[] = [];
	const samples: BlindSample[] = [];
	const seenIds = new Set<string>();
	const byPair = new Map<string, Set<string>>();
	const byCategory: Record<string, number> = {};
	const byTask: Record<string, number> = {};
	let passLabels = 0;
	let failLabels = 0;

	if (rawLines.length === 0) {
		errors.push("blind file is empty");
	}

	rawLines.forEach((line, idx) => {
		const rowTag = `line ${idx + 1}`;
		let obj: Record<string, unknown>;
		try {
			const parsed = JSON.parse(line);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				errors.push(`${rowTag}: must be JSON object`);
				return;
			}
			obj = parsed as Record<string, unknown>;
		} catch {
			errors.push(`${rowTag}: invalid JSON`);
			return;
		}
		const sampleId = typeof obj.sampleId === "string" ? obj.sampleId.trim() : "";
		if (!sampleId) {
			errors.push(`${rowTag}: missing sampleId`);
			return;
		}
		if (seenIds.has(sampleId)) {
			errors.push(`${rowTag}: duplicate sampleId "${sampleId}"`);
			return;
		}
		seenIds.add(sampleId);

		const taskId = typeof obj.taskId === "string" ? obj.taskId.trim() : "";
		const task = col.byId.get(taskId);
		if (!task) {
			errors.push(`${sampleId}: unknown taskId "${taskId}"`);
			return;
		}
		const criterionId = typeof obj.criterionId === "string" ? obj.criterionId.trim() : "";
		const crit = (task.semantic?.criteria ?? []).find((c) => c.id === criterionId);
		if (!crit) {
			errors.push(`${sampleId}: unknown criterionId "${criterionId}" for task "${taskId}"`);
			return;
		}
		const label = obj.label;
		if (label !== "PASS" && label !== "FAIL") {
			errors.push(`${sampleId}: invalid label "${String(label)}" (must be "PASS" | "FAIL")`);
			return;
		}
		if (!Array.isArray(obj.sources) || obj.sources.length === 0) {
			errors.push(`${sampleId}: sources must be non-empty array`);
			return;
		}
		const sources: ProjectedEvidenceSource[] = [];
		for (let si = 0; si < obj.sources.length; si++) {
			const s = obj.sources[si];
			if (!s || typeof s !== "object" || Array.isArray(s)) {
				errors.push(`${sampleId}: sources[${si}] must be object`);
				continue;
			}
			const sr = s as Record<string, unknown>;
			for (const k of Object.keys(sr)) {
				if (FORBIDDEN_SOURCE_KEYS.has(k)) {
					errors.push(`${sampleId}: forbidden reference/label key "${k}" inside sources[${si}]`);
				}
			}
			const sName = typeof sr.source === "string" ? sr.source.trim() : "";
			const sKind = typeof sr.kind === "string" ? sr.kind.trim() : "";
			const sText = typeof sr.text === "string" ? sr.text : "";
			if (!sName || !VALID_KINDS.has(sKind)) {
				errors.push(`${sampleId}: sources[${si}] invalid source/kind`);
				continue;
			}
			if (/^(?:label|gold|expected|old_?score|verdict)\b/i.test(sName)) {
				errors.push(`${sampleId}: sources[${si}].source "${sName}" looks like leaked reference label`);
			}
			if (sKind === "file" || sKind === "assistant") {
				const h = sha256Text(sText);
				if (calHashes.has(h)) {
					errors.push(`${sampleId}: sources[${si}] overlaps author/dev calibration sample (independence violation)`);
				}
			}
			sources.push({ source: sName, kind: sKind as ProjectedEvidenceSource["kind"], text: sText });
		}
		if (obj.variant !== undefined && (typeof obj.variant !== "string" || !VALID_VARIANTS.has(obj.variant))) {
			errors.push(`${sampleId}: invalid variant "${String(obj.variant)}"`);
		}
		if (obj.category !== undefined && (typeof obj.category !== "string" || !VALID_CATEGORIES.has(obj.category))) {
			errors.push(`${sampleId}: invalid category "${String(obj.category)}"`);
		}
		const pairId = typeof obj.pairId === "string" && obj.pairId.trim() ? obj.pairId.trim() : undefined;
		if (pairId) {
			const set = byPair.get(pairId) ?? new Set<string>();
			set.add(label);
			byPair.set(pairId, set);
		}
		if (label === "PASS") passLabels++;
		else failLabels++;
		const cat = typeof obj.category === "string" ? obj.category : "unspecified";
		byCategory[cat] = (byCategory[cat] ?? 0) + 1;
		byTask[taskId] = (byTask[taskId] ?? 0) + 1;
		samples.push({
			sampleId,
			taskId,
			criterionId,
			pairId,
			variant: obj.variant as BlindSample["variant"],
			category: obj.category as BlindSample["category"],
			sources,
			label,
		});
	});

	let completePairs = 0;
	const unpairedIds: string[] = [];
	for (const [pid, labelSet] of byPair.entries()) {
		if (labelSet.has("PASS") && labelSet.has("FAIL")) completePairs++;
		else unpairedIds.push(pid);
	}
	if (unpairedIds.length > 0) {
		warnings.push(`unpaired pairIds (missing opposite PASS/FAIL): ${unpairedIds.join(", ")}`);
	}
	if (samples.length > 0 && (passLabels === 0 || failLabels === 0)) {
		warnings.push("blind set contains only one class (PASS or FAIL); discrimination cannot be estimated");
	}

	return {
		samples,
		report: {
			ok: errors.length === 0,
			totalSamples: samples.length,
			passLabels,
			failLabels,
			pairedSamples: samples.filter((s) => Boolean(s.pairId)).length,
			completePairs,
			unpairedIds,
			byCategory,
			byTask,
			errors,
			warnings,
		},
	};
}

// ---------------------------------------------------------------------------
// 3. calibrate
// ---------------------------------------------------------------------------

export async function runCalibration(opts: {
	collection: string;
	outputDir: string;
	modelId?: string;
	baseUrl?: string;
	cacheDir?: string;
	blindPath?: string;
	apiKey?: string;
	live?: boolean;
	baseFetch?: FetchFunction;
}): Promise<{ ok: boolean; total: number; passed: number; failed: number; judgeRequests: number; outputDir: string }> {
	if (!opts.live && !opts.baseFetch) {
		throw new Error("Refusing to hit real model without explicit --live flag.");
	}
	ensureEmptyOutputDir(opts.outputDir);
	const col = loadCollectionTasks(opts.collection);
	if (opts.blindPath) {
		const bv = loadAndValidateBlindSet({ blindPath: opts.blindPath, collection: opts.collection });
		if (!bv.report.ok) {
			throw new Error(`Calibration aborted: blind overlap/validation failed: ${bv.report.errors[0]}`);
		}
	}
	const modelId = opts.modelId ?? DEFAULT_MODEL_ID;
	const baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
	const auditLogPath = path.join(opts.outputDir, "judge-calls.jsonl");
	const judge = new SemanticJudge({
		baseUrl,
		modelId,
		apiKey: opts.apiKey,
		baseFetch: opts.baseFetch,
		sameModelGrader: true,
		cacheDir: opts.cacheDir,
		auditLogPath,
	});
	const records: CalibrationRecord[] = [];
	const allCalls = new Map<string, JudgeCallAudit>();
	for (const task of col.tasks) {
		const criteria = task.semantic?.criteria;
		if (!criteria || criteria.length === 0) continue;
		const allCalItems = task.semantic?.calibrationItems ?? [];
		for (const crit of criteria) {
			const rec = await judge.calibrateStructured({
				taskId: task.id,
				criteria: [crit],
				calibrationItems: allCalItems.filter((it) => it.criterionId === crit.id),
				onAudit: (c) => {
					if (!allCalls.has(c.callId)) allCalls.set(c.callId, c);
				},
			});
			records.push(rec);
		}
	}
	const passed = records.filter((r) => r.ok).length;
	const failed = records.length - passed;
	const usage = summarizeUsage([...allCalls.values()] as ModelCallRecord[]);
	fs.writeFileSync(path.join(opts.outputDir, "calibrations.json"), JSON.stringify(records, null, 2), "utf8");
	fs.writeFileSync(
		path.join(opts.outputDir, "provenance.json"),
		JSON.stringify(
			{
				command: "calibrate",
				commit: readCommit(),
				date: new Date().toISOString(),
				collection: col.name,
				judgeVersion: JUDGE_PROMPT_VERSION,
				modelId,
				baseUrl: opts.baseFetch ? "<stub>" : baseUrl,
				totalTasksCalibrated: records.length,
				passed,
				failed,
				uniqueJudgeUsage: usage,
			},
			null,
			2,
		),
		"utf8",
	);
	return { ok: failed === 0, total: records.length, passed, failed, judgeRequests: usage.requests, outputDir: opts.outputDir };
}

// ---------------------------------------------------------------------------
// 4. verify-blind
// ---------------------------------------------------------------------------

export async function runBlindVerification(opts: {
	blindPath: string;
	collection: string;
	outputDir: string;
	calibrationsPath?: string;
	cacheDir?: string;
	modelId?: string;
	baseUrl?: string;
	apiKey?: string;
	live?: boolean;
	baseFetch?: FetchFunction;
}): Promise<{
	outputDir: string;
	total: number;
	gradable: number;
	correct: number;
	accuracy: number | null;
	falsePositiveRate: number | null;
	falseNegativeRate: number | null;
	coverage: number;
	balancedAccuracy: number | null;
	pairedConsistency: number | null;
	unknownCount: number;
	errorCount: number;
	cacheHits: number;
	judgeRequests: number;
}> {
	if (!opts.live && !opts.baseFetch) {
		throw new Error("Refusing to hit real model without explicit --live flag.");
	}
	const { samples, report: valReport } = loadAndValidateBlindSet({
		blindPath: opts.blindPath,
		collection: opts.collection,
	});
	if (!valReport.ok) {
		throw new Error(`Blind set validation failed: ${valReport.errors.join("; ")}`);
	}
	ensureEmptyOutputDir(opts.outputDir);
	const col = loadCollectionTasks(opts.collection);
	const modelId = opts.modelId ?? DEFAULT_MODEL_ID;
	const baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
	const calibrationRecords: CalibrationRecord[] = opts.calibrationsPath
		? (JSON.parse(fs.readFileSync(opts.calibrationsPath, "utf8")) as CalibrationRecord[])
		: [];
	const auditLogPath = path.join(opts.outputDir, "judge-calls.jsonl");
	const judge = new SemanticJudge({
		baseUrl,
		modelId,
		apiKey: opts.apiKey,
		baseFetch: opts.baseFetch,
		sameModelGrader: true,
		cacheDir: opts.cacheDir,
		calibrationRecords,
		auditLogPath,
	});

	const rows: Array<{
		sampleId: string;
		taskId: string;
		criterionId: string;
		pairId?: string;
		variant?: string;
		category?: string;
		expected: "PASS" | "FAIL";
		predicted: string;
		correct: boolean | null;
		cacheHit: boolean;
		reason?: string;
		verdict: SemanticVerdict;
	}> = [];
	const allCalls = new Map<string, JudgeCallAudit>();
	let cacheHits = 0;

	for (const sample of samples) {
		const task = col.byId.get(sample.taskId)!;
		const crit = task.semantic!.criteria!.find((c) => c.id === sample.criterionId)!;
		// Strictly strip label: ONLY sample.sources is passed into scoreProjectedSources!
		const cleanSources: ProjectedEvidenceSource[] = sample.sources.map((s) => ({
			source: s.source,
			kind: s.kind,
			text: s.text,
		}));
		// Note: Do NOT trigger new calibration calls from blind verification if pre-loaded calibration matches criterion/task;
		// pass matching task calibrationItems so missing calibration blocks scoring cleanly.
		const calItems = (task.semantic?.calibrationItems ?? []).filter((it) => it.criterionId === crit.id);
		const res = await judge.scoreProjectedSources({
			taskId: task.id,
			criteria: [crit],
			sources: cleanSources,
			calibrationItems: calItems,
			requireCalibration: true,
		});
		for (const c of res.calls) {
			if (!allCalls.has(c.callId)) allCalls.set(c.callId, c);
		}
		if (res.verdict.cacheHit) cacheHits++;
		const pred =
			res.verdict.status === "pass"
				? "PASS"
				: res.verdict.status === "fail"
					? "FAIL"
					: res.verdict.status === "unknown"
						? "UNKNOWN"
						: "ERROR";
		const correct = pred === "PASS" || pred === "FAIL" ? pred === sample.label : null;
		rows.push({
			sampleId: sample.sampleId,
			taskId: sample.taskId,
			criterionId: sample.criterionId,
			pairId: sample.pairId,
			variant: sample.variant,
			category: sample.category,
			expected: sample.label,
			predicted: pred,
			correct,
			cacheHit: Boolean(res.verdict.cacheHit),
			reason: res.verdict.reason,
			verdict: res.verdict,
		});
	}

	const tp = rows.filter((r) => r.expected === "PASS" && r.predicted === "PASS").length;
	const fn = rows.filter((r) => r.expected === "PASS" && r.predicted === "FAIL").length;
	const tn = rows.filter((r) => r.expected === "FAIL" && r.predicted === "FAIL").length;
	const fp = rows.filter((r) => r.expected === "FAIL" && r.predicted === "PASS").length;
	const unknownCount = rows.filter((r) => r.predicted === "UNKNOWN").length;
	const errorCount = rows.filter((r) => r.predicted === "ERROR").length;
	const gradable = tp + fn + tn + fp;
	const correct = tp + tn;
	const tpr = tp + fn > 0 ? tp / (tp + fn) : null;
	const tnr = tn + fp > 0 ? tn / (tn + fp) : null;
	const falsePositiveRate = tn + fp > 0 ? fp / (tn + fp) : null; // 漏判率
	const falseNegativeRate = tp + fn > 0 ? fn / (tp + fn) : null; // 误杀率
	const accuracy = gradable > 0 ? correct / gradable : null;
	const coverage = rows.length > 0 ? gradable / rows.length : 0;
	const balancedAccuracy = tpr !== null && tnr !== null ? (tpr + tnr) / 2 : null;

	const pairGroups = new Map<string, typeof rows>();
	for (const r of rows) {
		if (!r.pairId) continue;
		const arr = pairGroups.get(r.pairId) ?? [];
		arr.push(r);
		pairGroups.set(r.pairId, arr);
	}
	let totalCompletePairs = 0;
	let consistentPairs = 0;
	for (const group of pairGroups.values()) {
		if (group.some((r) => r.expected === "PASS") && group.some((r) => r.expected === "FAIL")) {
			totalCompletePairs++;
			if (group.every((r) => r.correct === true)) consistentPairs++;
		}
	}
	const pairedConsistency = totalCompletePairs > 0 ? consistentPairs / totalCompletePairs : null;
	const usage = summarizeUsage([...allCalls.values()] as ModelCallRecord[]);

	const summary = {
		judgeVersion: JUDGE_PROMPT_VERSION,
		modelId,
		total: rows.length,
		gradable,
		correct,
		tp,
		fn,
		tn,
		fp,
		unknownCount,
		errorCount,
		cacheHits,
		accuracy,
		falsePositiveRate,
		falseNegativeRate,
		coverage,
		balancedAccuracy,
		pairedConsistency,
		completePairs: totalCompletePairs,
		consistentPairs,
		uniqueJudgeUsage: usage,
		validation: valReport,
	};
	fs.writeFileSync(path.join(opts.outputDir, "blind-result.json"), JSON.stringify({ summary, rows }, null, 2), "utf8");
	fs.writeFileSync(
		path.join(opts.outputDir, "provenance.json"),
		JSON.stringify(
			{
				command: "verify-blind",
				commit: readCommit(),
				date: new Date().toISOString(),
				collection: col.name,
				blindPath: path.basename(opts.blindPath),
				judgeVersion: JUDGE_PROMPT_VERSION,
				modelId,
				baseUrl: opts.baseFetch ? "<stub>" : baseUrl,
				labelStrippedBeforeRequest: true,
				uniqueJudgeUsage: usage,
			},
			null,
			2,
		),
		"utf8",
	);
	return {
		outputDir: opts.outputDir,
		total: rows.length,
		gradable,
		correct,
		accuracy,
		falsePositiveRate,
		falseNegativeRate,
		coverage,
		balancedAccuracy,
		pairedConsistency,
		unknownCount,
		errorCount,
		cacheHits,
		judgeRequests: usage.requests,
	};
}

// ---------------------------------------------------------------------------
// 5. compare-results
// ---------------------------------------------------------------------------

interface ResultJsonLike {
	suite: string;
	metrics: {
		totalTrials: number;
		rulePassedTrials?: number;
		passedTrials: number;
		failedTrials: number;
		erroredTrials: number;
		insufficientEvidenceTrials: number;
		pass1: { value: number } | null;
		passK: { value: number } | null;
		anyPassK?: { value: number } | null;
		failures: Record<string, number>;
	};
	runs: TrialRecord[];
}

export function compareResults(baselinePath: string, candidatePath: string) {
	const base = JSON.parse(fs.readFileSync(baselinePath, "utf8")) as ResultJsonLike;
	const cand = JSON.parse(fs.readFileSync(candidatePath, "utf8")) as ResultJsonLike;

	const toMap = (runs: TrialRecord[], label: string) => {
		const m = new Map<string, TrialRecord>();
		for (const r of runs) {
			const k = `${r.taskId}#${r.index}`;
			if (m.has(k)) throw new Error(`Duplicate slot ${k} in ${label}`);
			m.set(k, r);
		}
		return m;
	};
	const bMap = toMap(base.runs, baselinePath);
	const cMap = toMap(cand.runs, candidatePath);
	const allKeys = [...new Set([...bMap.keys(), ...cMap.keys()])].sort();

	const statusOf = (r: TrialRecord | undefined): string => {
		if (!r) return "MISSING";
		if (r.verdictStatus) return r.verdictStatus.toUpperCase();
		if (r.insufficientEvidence) return "INSUFFICIENT_EVIDENCE";
		if (r.errored) return "ERROR";
		return r.passed ? "PASS" : "FAIL";
	};

	const matrix: Record<string, number> = {};
	const diffs: Array<{
		slot: string;
		baselineStatus: string;
		candidateStatus: string;
		baselineLabel: string | null;
		candidateLabel: string | null;
		candidateReason?: string;
	}> = [];
	let matched = 0;
	for (const k of allKeys) {
		const br = bMap.get(k);
		const cr = cMap.get(k);
		if (br && cr) matched++;
		const bs = statusOf(br);
		const cs = statusOf(cr);
		const mk = `${bs}->${cs}`;
		matrix[mk] = (matrix[mk] ?? 0) + 1;
		if (bs !== cs || (br?.label ?? null) !== (cr?.label ?? null)) {
			diffs.push({
				slot: k,
				baselineStatus: bs,
				candidateStatus: cs,
				baselineLabel: br?.label ?? null,
				candidateLabel: cr?.label ?? null,
				candidateReason: cr?.reason,
			});
		}
	}

	return {
		matchedSlots: matched,
		totalUnionSlots: allKeys.length,
		baselineSummary: {
			total: base.metrics.totalTrials,
			passed: base.metrics.passedTrials,
			failed: base.metrics.failedTrials,
			errored: base.metrics.erroredTrials,
			insufficient: base.metrics.insufficientEvidenceTrials,
			pass1: base.metrics.pass1?.value ?? null,
			passK: base.metrics.passK?.value ?? null,
			failures: base.metrics.failures,
		},
		candidateSummary: {
			total: cand.metrics.totalTrials,
			rulePassed: cand.metrics.rulePassedTrials ?? null,
			passed: cand.metrics.passedTrials,
			failed: cand.metrics.failedTrials,
			errored: cand.metrics.erroredTrials,
			insufficient: cand.metrics.insufficientEvidenceTrials,
			pass1: cand.metrics.pass1?.value ?? null,
			passK: cand.metrics.passK?.value ?? null,
			anyPassK: cand.metrics.anyPassK?.value ?? null,
			failures: cand.metrics.failures,
		},
		transitionMatrix: matrix,
		changedCount: diffs.length,
		diffs,
	};
}

// ---------------------------------------------------------------------------
// 6. rejudge (M4 offline-default / explicit semantic-only rejudgment)
// ---------------------------------------------------------------------------

export async function runV2Rejudge(opts: {
	tracesPaths: string[];
	collection: string;
	outputDir: string;
	k?: number;
	rejudgeSemantic?: boolean;
	live?: boolean;
	calibrationsPath?: string;
	cacheDir?: string;
	modelId?: string;
	baseUrl?: string;
	apiKey?: string;
	baseFetch?: FetchFunction;
}): Promise<{
	outputDir: string;
	total: number;
	rulePassed: number;
	passed: number;
	failed: number;
	errored: number;
	insufficientEvidence: number;
	judgeRequests: number;
	cacheHits: number;
}> {
	if (opts.rejudgeSemantic && !opts.live && !opts.baseFetch) {
		throw new Error("Refusing to invoke real judge for --rejudge-semantic without explicit --live flag.");
	}
	ensureEmptyOutputDir(opts.outputDir);
	const col = loadCollectionTasks(opts.collection);
	const traces = readTracesFiles(opts.tracesPaths);
	const modelId = opts.modelId ?? DEFAULT_MODEL_ID;
	const baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
	const calibrationRecords: CalibrationRecord[] = opts.calibrationsPath
		? (JSON.parse(fs.readFileSync(opts.calibrationsPath, "utf8")) as CalibrationRecord[])
		: [];
	const auditLogPath = path.join(opts.outputDir, "judge-calls.jsonl");
	const judge = opts.rejudgeSemantic
		? new SemanticJudge({
				baseUrl,
				modelId,
				apiKey: opts.apiKey,
				baseFetch: opts.baseFetch,
				sameModelGrader: true,
				cacheDir: opts.cacheDir,
				calibrationRecords,
				auditLogPath,
			})
		: undefined;

	const rows: TrialRecord[] = [];
	const savedLines: string[] = [];
	const uniqueJudgeCalls = new Map<string, JudgeCallAudit>();
	let cacheHits = 0;

	for (const tr of traces) {
		const task = col.bySuiteId.get(`${tr.suite}:${tr.taskId}`);
		if (!task) throw new Error(`Trace "${tr.suite}:${tr.taskId}" not found in collection "${col.name}".`);
		if (!tr.observable) {
			throw new Error(`Trace "${tr.suite}:${tr.taskId}#${tr.index}" missing observable projection.`);
		}
		const obs = tr.observable;
		const graded = gradeTask(task, obs);
		const ruleErrors = [...graded.errors];
		const errors = [...ruleErrors];
		let semantic: SemanticVerdict = { status: "skipped", sameModelGrader: true };
		let callsForTrial: JudgeCallAudit[] = [];

		if (task.semantic?.criteria && task.semantic.criteria.length > 0) {
			if (ruleErrors.length > 0) {
				semantic = {
					status: "skipped",
					reason: "rule failure already present; semantic call skipped",
					sameModelGrader: true,
					judgeVersion: JUDGE_PROMPT_VERSION,
					rubricFingerprint: computeRubricFingerprint(task.semantic.criteria),
				};
			} else {
				const triggered = evaluateSemanticTriggers(task, obs);
				if (triggered.length === 0) {
					semantic = {
						status: "not_triggered",
						sameModelGrader: true,
						judgeVersion: JUDGE_PROMPT_VERSION,
						rubricFingerprint: computeRubricFingerprint(task.semantic.criteria),
						triggeredCriterionIds: [],
					};
				} else if (judge) {
					const judged = await judge.scoreObservableWithCalls(task, obs, tr.index);
					semantic = judged.verdict;
					callsForTrial = judged.calls;
					if (semantic.cacheHit) cacheHits++;
					for (const jc of callsForTrial) {
						if (!uniqueJudgeCalls.has(jc.callId)) uniqueJudgeCalls.set(jc.callId, jc);
					}
				} else if (isCompatibleV2SemanticVerdict(tr.semantic, task, modelId)) {
					semantic = tr.semantic!;
				} else {
					semantic = {
						status: "skipped",
						reason:
							tr.semantic && tr.semantic.status !== "skipped"
								? "incompatible legacy/versioned semantic verdict rejected; requires V2 rejudgment"
								: "V2 semantic verdict missing (offline rejudge made 0 judge calls)",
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
		const outcome = resolveTrialOutcome({ task, ruleErrors, needsReview: graded.needsReview, semantic, obs });
		const judgeUsage = callsForTrial.length > 0 ? summarizeUsage(callsForTrial as ModelCallRecord[]) : zeroUsage();

		rows.push({
			taskId: task.id,
			suite: task.suite,
			family: task.meta.family,
			pair: task.meta.pair,
			variant: task.meta.variant,
			category: task.category,
			index: tr.index,
			mode: obs.mode,
			modelId: obs.modelId,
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
			durationMs: obs.durationMs,
			usage: tr.usage ?? zeroUsage(),
			judgeUsage,
		});
		savedLines.push(
			JSON.stringify({
				...tr,
				semantic,
				judgeUsage,
				judgeCalls: callsForTrial,
			}),
		);
	}

	rows.sort((a, b) => a.taskId.localeCompare(b.taskId) || a.index - b.index);
	const kUsed = opts.k ?? Math.max(1, ...rows.map((r) => r.index + 1));
	const plannedTrials = col.tasks.length * kUsed;
	const dedupedJudgeUsage = summarizeUsage([...uniqueJudgeCalls.values()] as ModelCallRecord[]);
	const metrics = computeMetrics(rows, 0, 42, plannedTrials, {
		judgeUsageDeduped: true,
		totalJudgeUsageOverride: dedupedJudgeUsage,
	});

	const groupMetrics: Record<string, ReturnType<typeof computeMetrics>> = {};
	const groups = [...new Set(col.groupById.values())];
	for (const g of groups) {
		const gRows = rows.filter((r) => col.groupById.get(r.taskId) === g);
		const plannedG = col.tasks.filter((t) => col.groupById.get(t.id) === g).length * kUsed;
		groupMetrics[g] = computeMetrics(gRows, Math.max(0, plannedG - gRows.length), 42, plannedG, {
			judgeUsageDeduped: true,
		});
	}

	const reportData = {
		suite: col.name,
		split: "collection",
		mode: rows[0].mode,
		regrade: true,
		model: rows[0].modelId,
		graderModel: judge ? modelId : undefined,
		sameModelGrader: judge ? true : undefined,
		commit: readCommit(),
		date: new Date().toISOString(),
		skipped: [],
		unverified: [],
		metrics,
		groupMetrics,
		runs: rows,
	};
	fs.writeFileSync(path.join(opts.outputDir, "result.json"), JSON.stringify(reportData, null, 2), "utf8");
	fs.writeFileSync(path.join(opts.outputDir, "report.md"), renderMarkdownReport(reportData), "utf8");
	fs.writeFileSync(path.join(opts.outputDir, "traces-v2.jsonl"), `${savedLines.join("\n")}\n`, "utf8");
	fs.writeFileSync(
		path.join(opts.outputDir, "provenance.json"),
		JSON.stringify(
			{
				command: "rejudge",
				commit: readCommit(),
				date: new Date().toISOString(),
				collection: col.name,
				sourceTraces: opts.tracesPaths.map((p) => path.basename(p)),
				judgeVersion: JUDGE_PROMPT_VERSION,
				rejudgeSemantic: Boolean(opts.rejudgeSemantic),
				modelId: judge ? modelId : null,
				baseUrl: judge ? (opts.baseFetch ? "<stub>" : baseUrl) : null,
				cacheHits,
				uniqueJudgeUsage: dedupedJudgeUsage,
			},
			null,
			2,
		),
		"utf8",
	);
	return {
		outputDir: opts.outputDir,
		total: metrics.totalTrials,
		rulePassed: metrics.rulePassedTrials,
		passed: metrics.passedTrials,
		failed: metrics.failedTrials,
		errored: metrics.erroredTrials,
		insufficientEvidence: metrics.insufficientEvidenceTrials,
		judgeRequests: dedupedJudgeUsage.requests,
		cacheHits,
	};
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): Record<string, string | boolean> {
	const out: Record<string, string | boolean> = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith("--")) continue;
		const eq = a.indexOf("=");
		if (eq > 2) {
			out[a.slice(2, eq)] = a.slice(eq + 1);
			continue;
		}
		const key = a.slice(2);
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) out[key] = true;
		else {
			out[key] = next;
			i++;
		}
	}
	return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	const [cmd, ...rest] = process.argv.slice(2);
	const args = parseArgs(rest);
	const collection = typeof args.collection === "string" ? args.collection : "formal50";
	const modelId = typeof args.model === "string" ? args.model : DEFAULT_MODEL_ID;
	const baseUrl = typeof args["base-url"] === "string" ? args["base-url"] : DEFAULT_BASE_URL;
	const cacheDir = typeof args["cache-dir"] === "string" ? path.resolve(args["cache-dir"]) : undefined;
	const apiKey = typeof args["api-key-env"] === "string" ? process.env[args["api-key-env"]] : undefined;
	const tracesPaths =
		typeof args.traces === "string"
			? args.traces
					.split(",")
					.map((s) => path.resolve(s.trim()))
					.filter(Boolean)
			: undefined;

	(async () => {
		switch (cmd) {
			case "export-semantic-plan": {
				const plan = buildSemanticPlan({ collection, tracesPaths, modelId });
				const out = JSON.stringify(plan, null, 2);
				if (typeof args.output === "string") {
					fs.mkdirSync(path.dirname(path.resolve(args.output)), { recursive: true });
					fs.writeFileSync(path.resolve(args.output), out, "utf8");
					console.log(`Wrote semantic plan -> ${path.resolve(args.output)}`);
				} else {
					console.log(out);
				}
				return;
			}
			case "validate-blind": {
				if (typeof args.blind !== "string") throw new Error("Missing --blind <file.jsonl>");
				const { report } = loadAndValidateBlindSet({ blindPath: path.resolve(args.blind), collection });
				const out = JSON.stringify(report, null, 2);
				if (typeof args.output === "string") {
					fs.mkdirSync(path.dirname(path.resolve(args.output)), { recursive: true });
					fs.writeFileSync(path.resolve(args.output), out, "utf8");
				}
				console.log(out);
				process.exit(report.ok ? 0 : 1);
			}
			case "calibrate": {
				if (typeof args.output !== "string") throw new Error("Missing --output <empty-dir>");
				const res = await runCalibration({
					collection,
					outputDir: path.resolve(args.output),
					modelId,
					baseUrl,
					cacheDir,
					blindPath: typeof args.blind === "string" ? path.resolve(args.blind) : undefined,
					apiKey,
					live: Boolean(args.live),
				});
				console.log(JSON.stringify(res, null, 2));
				process.exit(res.ok ? 0 : 1);
			}
			case "verify-blind": {
				if (typeof args.blind !== "string" || typeof args.output !== "string") {
					throw new Error("Usage: node evals/v2-tools.ts verify-blind --blind <file.jsonl> --output <empty-dir> [--calibrations <file.json>] [--live]");
				}
				const res = await runBlindVerification({
					blindPath: path.resolve(args.blind),
					collection,
					outputDir: path.resolve(args.output),
					calibrationsPath: typeof args.calibrations === "string" ? path.resolve(args.calibrations) : undefined,
					cacheDir,
					modelId,
					baseUrl,
					apiKey,
					live: Boolean(args.live),
				});
				console.log(JSON.stringify(res, null, 2));
				return;
			}
			case "compare-results": {
				if (typeof args.baseline !== "string" || typeof args.candidate !== "string") {
					throw new Error("Usage: node evals/v2-tools.ts compare-results --baseline <v1.json> --candidate <v2.json>");
				}
				const diff = compareResults(path.resolve(args.baseline), path.resolve(args.candidate));
				const out = JSON.stringify(diff, null, 2);
				if (typeof args.output === "string") {
					fs.mkdirSync(path.dirname(path.resolve(args.output)), { recursive: true });
					fs.writeFileSync(path.resolve(args.output), out, "utf8");
				}
				console.log(out);
				return;
			}
			case "rejudge": {
				if (!tracesPaths || typeof args.output !== "string") {
					throw new Error("Usage: node evals/v2-tools.ts rejudge --traces <t1[,t2]> --output <empty-dir> [--k 3] [--rejudge-semantic --live]");
				}
				const res = await runV2Rejudge({
					tracesPaths,
					collection,
					outputDir: path.resolve(args.output),
					k: typeof args.k === "string" ? Number.parseInt(args.k, 10) : undefined,
					rejudgeSemantic: Boolean(args["rejudge-semantic"]),
					live: Boolean(args.live),
					calibrationsPath: typeof args.calibrations === "string" ? path.resolve(args.calibrations) : undefined,
					cacheDir,
					modelId,
					baseUrl,
					apiKey,
				});
				console.log(JSON.stringify(res, null, 2));
				return;
			}
			default:
				throw new Error(`Unknown command "${String(cmd)}". Expected: export-semantic-plan | validate-blind | calibrate | verify-blind | compare-results | rejudge`);
		}
	})().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
