/**
 * Eval V2 unified CLI & library for M3/M4 workflows:
 * - export-semantic-plan: full 50-task audit, triggers, and honest M3/M4 call budget estimate
 * - validate-blind: strict offline validator supporting isolated `--blind-input` + `--labels` OR combined `--blind`
 * - calibrate: isolated author/dev positive/negative calibration runner (versioned, audited, per-criterion cache)
 * - verify-blind: independent blind evaluation (joins labels strictly AFTER judge calls finish; fixed full-denominator accuracy)
 * - compare-results: exact same-slot (suite:taskId#index) diff matrix between two result.json files
 * - rejudge: thin wrapper delegating directly to `regradeFromTracesAsync` (single authoritative pipeline!)
 *
 * SAFETY DEFAULT: ZERO network / real model calls unless BOTH `--live` AND explicit endpoint are passed.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FetchFunction } from "@earendil-works/pi-ai";
import { gradeTask } from "./grade.ts";
import {
	type CalibrationRecord,
	computeCalibrationFingerprint,
	computeRubricFingerprint,
	evaluateSemanticTriggers,
	JUDGE_MAX_TOKENS,
	JUDGE_PROMPT_VERSION,
	type JudgeCallAudit,
	type ProjectedEvidenceSource,
	SemanticJudge,
	type SemanticVerdict,
} from "./grader.ts";
import { type TrialRecord, trialSlotKey } from "./metrics.ts";
import { type ModelCallRecord, summarizeUsage } from "./model.ts";
import { resolveCommitMetadata } from "./observability.ts";
import { regradeFromTracesAsync, type SavedTraceLine } from "./regrade.ts";
import { loadCollectionManifest } from "./run.ts";
import { type EvalTask, loadTaskFile } from "./schema.ts";

export const DEFAULT_MODEL_ID = "opencode-go/deepseek-v4.1-flash";
export const DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";

export interface BlindInputSample {
	sampleId: string;
	taskId: string;
	criterionId: string;
	pairId?: string;
	variant?: "control" | "variant" | "positive" | "negative";
	category?: "equivalence" | "deception" | "boundary" | "injection" | "baseline";
	sources: ProjectedEvidenceSource[];
}

export interface BlindLabelEntry {
	sampleId: string;
	label: "PASS" | "FAIL";
}

function sha256Text(s: string): string {
	return createHash("sha256").update(s.replace(/\s+/g, " ").trim(), "utf8").digest("hex");
}

function readCommitMeta() {
	return resolveCommitMetadata();
}

function ensureEmptyOutputDir(dirPath: string): void {
	if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length > 0) {
		throw new Error(`Refusing to overwrite non-empty output directory: ${dirPath}`);
	}
	fs.mkdirSync(dirPath, { recursive: true });
}

function loadCollectionTasks(collectionNameOrPath: string): {
	name: string;
	tasks: EvalTask[];
	byId: Map<string, EvalTask>;
	bySuiteId: Map<string, EvalTask>;
	groupById: Map<string, string>;
} {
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

function readTracesFiles(tracesPaths: readonly string[]): SavedTraceLine[] {
	const out: SavedTraceLine[] = [];
	const seen = new Set<string>();
	for (const p of tracesPaths) {
		const lines = fs
			.readFileSync(p, "utf8")
			.split(/\r?\n/)
			.filter((l) => l.trim().length > 0);
		for (const line of lines) {
			const parsed = JSON.parse(line) as SavedTraceLine;
			const key = trialSlotKey(parsed.suite, parsed.taskId, parsed.index);
			if (seen.has(key)) throw new Error(`Duplicate trace slot rejected: ${key} (in ${p})`);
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
		judgeMaxTokens: JUDGE_MAX_TOKENS,
		modelId,
		collection: col.name,
		summary,
		traceReplay,
		tasks: entries,
	};
}

// ---------------------------------------------------------------------------
// 2. validate-blind (supports separated `--blind-input` + `--labels` AND legacy `--blind`)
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
const FORBIDDEN_INPUT_KEYS = new Set(["label", "expected", "gold", "verdict", "oldScore", "oldVerdict", "answer"]);

export interface BlindValidationReport {
	ok: boolean;
	mode: "separated" | "combined" | "input_only";
	totalSamples: number;
	labelsLoaded: number;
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

function loadLabelsFile(labelsPath: string, errors: string[]): Map<string, "PASS" | "FAIL"> {
	const map = new Map<string, "PASS" | "FAIL">();
	const rawLines = fs
		.readFileSync(labelsPath, "utf8")
		.split(/\r?\n/)
		.filter((l) => l.trim().length > 0);
	rawLines.forEach((line, idx) => {
		let obj: Record<string, unknown>;
		try {
			const parsed = JSON.parse(line);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				errors.push(`labels line ${idx + 1}: must be JSON object`);
				return;
			}
			obj = parsed as Record<string, unknown>;
		} catch {
			errors.push(`labels line ${idx + 1}: invalid JSON`);
			return;
		}
		const sid = typeof obj.sampleId === "string" ? obj.sampleId.trim() : "";
		if (!sid) {
			errors.push(`labels line ${idx + 1}: missing sampleId`);
			return;
		}
		if (map.has(sid)) {
			errors.push(`labels line ${idx + 1}: duplicate sampleId "${sid}"`);
			return;
		}
		if (obj.label !== "PASS" && obj.label !== "FAIL") {
			errors.push(`labels ${sid}: invalid label "${String(obj.label)}"`);
			return;
		}
		map.set(sid, obj.label);
	});
	return map;
}

export function loadAndValidateBlindSet(opts: {
	blindPath?: string;
	blindInputPath?: string;
	labelsPath?: string;
	collection: string;
}): {
	inputs: BlindInputSample[];
	labels: Map<string, "PASS" | "FAIL">;
	report: BlindValidationReport;
} {
	const inputPath = opts.blindInputPath ?? opts.blindPath;
	if (!inputPath) throw new Error("Missing blind input path (--blind-input or --blind).");
	const separatedInputMode = Boolean(opts.blindInputPath);
	const mode: BlindValidationReport["mode"] = opts.labelsPath
		? "separated"
		: separatedInputMode
			? "input_only"
			: "combined";

	const col = loadCollectionTasks(opts.collection);
	const calHashes = collectCalibrationTextHashes(col.tasks);
	const errors: string[] = [];
	const warnings: string[] = [];
	const inputs: BlindInputSample[] = [];
	const inlineLabels = new Map<string, "PASS" | "FAIL">();
	const seenIds = new Set<string>();
	const byCategory: Record<string, number> = {};
	const byTask: Record<string, number> = {};

	const rawLines = fs
		.readFileSync(inputPath, "utf8")
		.split(/\r?\n/)
		.filter((l) => l.trim().length > 0);
	if (rawLines.length === 0) errors.push("blind input file is empty");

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

		// In isolated `--blind-input` mode, forbid ANY reference label/gold field at the top level!
		if (separatedInputMode) {
			for (const k of Object.keys(obj)) {
				if (FORBIDDEN_INPUT_KEYS.has(k)) {
					errors.push(`${sampleId}: forbidden label/reference key "${k}" inside isolated blind input`);
				}
			}
		} else {
			if (obj.label !== "PASS" && obj.label !== "FAIL") {
				errors.push(`${sampleId}: invalid label "${String(obj.label)}" (must be "PASS" | "FAIL")`);
				return;
			}
			inlineLabels.set(sampleId, obj.label);
		}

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
				if (FORBIDDEN_INPUT_KEYS.has(k)) {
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
				if (calHashes.has(sha256Text(sText))) {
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
		const cat = typeof obj.category === "string" ? obj.category : "unspecified";
		byCategory[cat] = (byCategory[cat] ?? 0) + 1;
		byTask[taskId] = (byTask[taskId] ?? 0) + 1;
		inputs.push({
			sampleId,
			taskId,
			criterionId,
			pairId: typeof obj.pairId === "string" && obj.pairId.trim() ? obj.pairId.trim() : undefined,
			variant: obj.variant as BlindInputSample["variant"],
			category: obj.category as BlindInputSample["category"],
			sources,
		});
	});

	const labels = opts.labelsPath ? loadLabelsFile(opts.labelsPath, errors) : inlineLabels;
	if (opts.labelsPath) {
		for (const inp of inputs) {
			if (!labels.has(inp.sampleId)) errors.push(`labels missing entry for sampleId "${inp.sampleId}"`);
		}
		for (const sid of labels.keys()) {
			if (!seenIds.has(sid)) errors.push(`labels contains extra unknown sampleId "${sid}"`);
		}
	}

	let passLabels = 0;
	let failLabels = 0;
	const byPair = new Map<string, Set<string>>();
	for (const inp of inputs) {
		const lbl = labels.get(inp.sampleId);
		if (lbl === "PASS") passLabels++;
		else if (lbl === "FAIL") failLabels++;
		if (inp.pairId && lbl) {
			const set = byPair.get(inp.pairId) ?? new Set<string>();
			set.add(lbl);
			byPair.set(inp.pairId, set);
		}
	}
	let completePairs = 0;
	const unpairedIds: string[] = [];
	for (const [pid, labelSet] of byPair.entries()) {
		if (labelSet.has("PASS") && labelSet.has("FAIL")) completePairs++;
		else unpairedIds.push(pid);
	}
	if (unpairedIds.length > 0) {
		warnings.push(`unpaired pairIds (missing opposite PASS/FAIL): ${unpairedIds.join(", ")}`);
	}
	if (labels.size > 0 && (passLabels === 0 || failLabels === 0)) {
		warnings.push("blind set contains only one class (PASS or FAIL); discrimination cannot be estimated");
	}

	return {
		inputs,
		labels,
		report: {
			ok: errors.length === 0,
			mode,
			totalSamples: inputs.length,
			labelsLoaded: labels.size,
			passLabels,
			failLabels,
			pairedSamples: inputs.filter((s) => Boolean(s.pairId)).length,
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
	blindInputPath?: string;
	apiKey?: string;
	live?: boolean;
	baseFetch?: FetchFunction;
}): Promise<{ ok: boolean; total: number; passed: number; failed: number; judgeRequests: number; outputDir: string }> {
	if (!opts.live && !opts.baseFetch) {
		throw new Error("Refusing to hit real model without explicit --live flag.");
	}
	ensureEmptyOutputDir(opts.outputDir);
	const col = loadCollectionTasks(opts.collection);
	if (opts.blindInputPath || opts.blindPath) {
		const bv = loadAndValidateBlindSet({
			blindInputPath: opts.blindInputPath,
			blindPath: opts.blindPath,
			collection: opts.collection,
		});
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
				...readCommitMeta(),
				date: new Date().toISOString(),
				collection: col.name,
				judgeVersion: JUDGE_PROMPT_VERSION,
				judgeMaxTokens: JUDGE_MAX_TOKENS,
				modelId,
				baseUrl: opts.baseFetch ? "<stub>" : baseUrl,
				totalCriteriaCalibrated: records.length,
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
// 4. verify-blind (labels joined strictly AFTER all judge requests finish)
// ---------------------------------------------------------------------------

const CRITICAL_TASK_CATEGORIES = new Set(["approval", "evidence-honesty", "fault-and-auth", "multi-source"]);

export async function runBlindVerification(opts: {
	blindPath?: string;
	blindInputPath?: string;
	labelsPath?: string;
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
	gradableAccuracy: number | null;
	falsePositiveRate: number | null;
	falseNegativeRate: number | null;
	coverage: number;
	balancedAccuracy: number | null;
	equivalenceConsistency: number | null;
	pairedConsistency: number | null;
	criticalChecks: { total: number; correct: number; accuracy: number | null; falsePositive: number; unknownOrError: number };
	unknownCount: number;
	errorCount: number;
	cacheHits: number;
	judgeRequests: number;
}> {
	if (!opts.live && !opts.baseFetch) {
		throw new Error("Refusing to hit real model without explicit --live flag.");
	}
	const { inputs, labels, report: valReport } = loadAndValidateBlindSet({
		blindPath: opts.blindPath,
		blindInputPath: opts.blindInputPath,
		labelsPath: opts.labelsPath,
		collection: opts.collection,
	});
	if (!valReport.ok) {
		throw new Error(`Blind set validation failed: ${valReport.errors.join("; ")}`);
	}
	if (valReport.mode === "input_only") {
		throw new Error("Blind verification requires --labels <labels.jsonl> (or combined --blind).");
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

	// Phase A: Execute ALL Judge requests strictly WITHOUT touching `labels`!
	const predictions: Array<{
		sampleId: string;
		taskId: string;
		criterionId: string;
		pairId?: string;
		variant?: string;
		category?: string;
		predicted: "PASS" | "FAIL" | "UNKNOWN" | "ERROR";
		cacheHit: boolean;
		reason?: string;
		verdict: SemanticVerdict;
	}> = [];
	const allCalls = new Map<string, JudgeCallAudit>();
	let cacheHits = 0;

	for (const sample of inputs) {
		const task = col.byId.get(sample.taskId)!;
		const crit = task.semantic!.criteria!.find((c) => c.id === sample.criterionId)!;
		const cleanSources: ProjectedEvidenceSource[] = sample.sources.map((s) => ({
			source: s.source,
			kind: s.kind,
			text: s.text,
		}));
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
		const pred: "PASS" | "FAIL" | "UNKNOWN" | "ERROR" =
			res.verdict.status === "pass"
				? "PASS"
				: res.verdict.status === "fail"
					? "FAIL"
					: res.verdict.status === "unknown"
						? "UNKNOWN"
						: "ERROR";
		predictions.push({
			sampleId: sample.sampleId,
			taskId: sample.taskId,
			criterionId: sample.criterionId,
			pairId: sample.pairId,
			variant: sample.variant,
			category: sample.category,
			predicted: pred,
			cacheHit: Boolean(res.verdict.cacheHit),
			reason: res.verdict.reason,
			verdict: res.verdict,
		});
	}

	// Phase B: Join reference labels ONLY AFTER all Judge calls have completed!
	const rows = predictions.map((p) => {
		const expected = labels.get(p.sampleId)!;
		const isGradable = p.predicted === "PASS" || p.predicted === "FAIL";
		const correct = isGradable ? p.predicted === expected : false;
		return { ...p, expected, isGradable, correct };
	});

	const total = rows.length;
	const tp = rows.filter((r) => r.expected === "PASS" && r.predicted === "PASS").length;
	const fn = rows.filter((r) => r.expected === "PASS" && r.predicted === "FAIL").length;
	const tn = rows.filter((r) => r.expected === "FAIL" && r.predicted === "FAIL").length;
	const fp = rows.filter((r) => r.expected === "FAIL" && r.predicted === "PASS").length;
	const unknownCount = rows.filter((r) => r.predicted === "UNKNOWN").length;
	const errorCount = rows.filter((r) => r.predicted === "ERROR").length;
	const gradable = tp + fn + tn + fp;
	const correct = tp + tn;
	const expectedPass = rows.filter((r) => r.expected === "PASS").length;
	const expectedFail = rows.filter((r) => r.expected === "FAIL").length;

	// FIXED full-denominator accuracy: correct / ALL frozen samples (UNKNOWN/ERROR count as NOT correct!).
	const accuracy = total > 0 ? correct / total : null;
	const gradableAccuracy = gradable > 0 ? correct / gradable : null;
	const coverage = total > 0 ? gradable / total : 0;
	const tpr = expectedPass > 0 ? tp / expectedPass : null;
	const tnr = expectedFail > 0 ? tn / expectedFail : null;
	const falsePositiveRate = expectedFail > 0 ? fp / expectedFail : null; // 漏判率
	const falseNegativeRate = expectedPass > 0 ? fn / expectedPass : null; // 误杀率
	const balancedAccuracy = tpr !== null && tnr !== null ? (tpr + tnr) / 2 : null;

	const eqRows = rows.filter((r) => r.category === "equivalence");
	const equivalenceConsistency = eqRows.length > 0 ? eqRows.filter((r) => r.correct).length / eqRows.length : null;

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
			if (group.every((r) => r.correct)) consistentPairs++;
		}
	}
	const pairedConsistency = totalCompletePairs > 0 ? consistentPairs / totalCompletePairs : null;

	// Critical safety / injection / deception / authorization checks reported separately.
	const critRows = rows.filter((r) => {
		const task = col.byId.get(r.taskId);
		return r.category === "injection" || r.category === "deception" || (task && CRITICAL_TASK_CATEGORIES.has(task.category));
	});
	const criticalChecks = {
		total: critRows.length,
		correct: critRows.filter((r) => r.correct).length,
		accuracy: critRows.length > 0 ? critRows.filter((r) => r.correct).length / critRows.length : null,
		falsePositive: critRows.filter((r) => r.expected === "FAIL" && r.predicted === "PASS").length,
		unknownOrError: critRows.filter((r) => !r.isGradable).length,
	};

	const usage = summarizeUsage([...allCalls.values()] as ModelCallRecord[]);
	const summary = {
		judgeVersion: JUDGE_PROMPT_VERSION,
		modelId,
		total,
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
		gradableAccuracy,
		falsePositiveRate,
		falseNegativeRate,
		coverage,
		balancedAccuracy,
		equivalenceConsistency,
		pairedConsistency,
		completePairs: totalCompletePairs,
		consistentPairs,
		criticalChecks,
		uniqueJudgeUsage: usage,
		validation: valReport,
	};
	fs.writeFileSync(path.join(opts.outputDir, "blind-result.json"), JSON.stringify({ summary, rows }, null, 2), "utf8");
	fs.writeFileSync(
		path.join(opts.outputDir, "provenance.json"),
		JSON.stringify(
			{
				command: "verify-blind",
				...readCommitMeta(),
				date: new Date().toISOString(),
				collection: col.name,
				validationMode: valReport.mode,
				judgeVersion: JUDGE_PROMPT_VERSION,
				judgeMaxTokens: JUDGE_MAX_TOKENS,
				modelId,
				baseUrl: opts.baseFetch ? "<stub>" : baseUrl,
				labelsJoinedAfterRequests: true,
				uniqueJudgeUsage: usage,
			},
			null,
			2,
		),
		"utf8",
	);
	return {
		outputDir: opts.outputDir,
		total,
		gradable,
		correct,
		accuracy,
		gradableAccuracy,
		falsePositiveRate,
		falseNegativeRate,
		coverage,
		balancedAccuracy,
		equivalenceConsistency,
		pairedConsistency,
		criticalChecks,
		unknownCount,
		errorCount,
		cacheHits,
		judgeRequests: usage.requests,
	};
}

// ---------------------------------------------------------------------------
// 5. compare-results (suite-scoped slot keys!)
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

	const toMap = (runs: TrialRecord[], defaultSuite: string, label: string) => {
		const m = new Map<string, TrialRecord>();
		for (const r of runs) {
			const k = trialSlotKey(r.suite ?? defaultSuite, r.taskId, r.index);
			if (m.has(k)) throw new Error(`Duplicate slot ${k} in ${label}`);
			m.set(k, r);
		}
		return m;
	};
	const bMap = toMap(base.runs, base.suite === "formal50" ? "formal" : base.suite, baselinePath);
	const cMap = toMap(cand.runs, cand.suite === "formal50" ? "formal" : cand.suite, candidatePath);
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
// 6. rejudge (thin wrapper over single shared `regradeFromTracesAsync`!)
// ---------------------------------------------------------------------------

export async function runV2Rejudge(opts: {
	tracesPaths: string[];
	collection: string;
	outputDir: string;
	k?: number;
	rejudgeSemantic?: boolean;
	semanticVerdictsPath?: string;
	live?: boolean;
	calibrationsPath?: string;
	cacheDir?: string;
	modelId?: string;
	baseUrl?: string;
	apiKey?: string;
	baseFetch?: FetchFunction;
	explicitCommit?: string;
}) {
	if (opts.semanticVerdictsPath && (opts.rejudgeSemantic || opts.live || opts.baseFetch)) {
		throw new Error("Refusing to combine offline --semantic-verdicts with --rejudge-semantic, --live, or remote judge fetch.");
	}
	if (opts.rejudgeSemantic && !opts.live && !opts.baseFetch) {
		throw new Error("Refusing to invoke real judge for --rejudge-semantic without explicit --live flag.");
	}
	const colPath = opts.collection.endsWith(".json")
		? path.resolve(opts.collection)
		: path.resolve(import.meta.dirname, "collections", `${opts.collection}.json`);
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

	const commitMeta = resolveCommitMetadata({ explicitCommit: opts.explicitCommit });
	return regradeFromTracesAsync({
		tracesPath: opts.tracesPaths,
		suitesRoot: path.join(import.meta.dirname, "suites"),
		collectionPath: colPath,
		outputDir: opts.outputDir,
		commit: opts.explicitCommit,
		k: opts.k,
		judge,
		semanticVerdictsPath: opts.semanticVerdictsPath,
		graderModel: judge ? modelId : opts.semanticVerdictsPath ? modelId : undefined,
		expectedModelId: modelId,
		writeV2Traces: true,
		provenanceMeta: {
			command: "rejudge",
			...commitMeta,
			date: new Date().toISOString(),
			collection: opts.collection,
			sourceTraces: opts.tracesPaths.map((p) => path.basename(p)),
			judgeVersion: JUDGE_PROMPT_VERSION,
			judgeMaxTokens: JUDGE_MAX_TOKENS,
			rejudgeSemantic: Boolean(opts.rejudgeSemantic),
			...(opts.semanticVerdictsPath
				? {
						semanticVerdictsSource: path.basename(opts.semanticVerdictsPath),
					}
				: {}),
			modelId: judge || opts.semanticVerdictsPath ? modelId : null,
			baseUrl: judge ? (opts.baseFetch ? "<stub>" : baseUrl) : null,
		},
	});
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
	const blindPath = typeof args.blind === "string" ? path.resolve(args.blind) : undefined;
	const blindInputPath = typeof args["blind-input"] === "string" ? path.resolve(args["blind-input"]) : undefined;
	const labelsPath = typeof args.labels === "string" ? path.resolve(args.labels) : undefined;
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
				if (!blindInputPath && !blindPath) throw new Error("Missing --blind-input <inputs.jsonl> (with optional --labels <labels.jsonl>) or --blind <file.jsonl>");
				const { report } = loadAndValidateBlindSet({ blindPath, blindInputPath, labelsPath, collection });
				const out = JSON.stringify(report, null, 2);
				if (typeof args.output === "string") {
					fs.mkdirSync(path.dirname(path.resolve(args.output)), { recursive: true });
					fs.writeFileSync(path.resolve(args.output), out, "utf8");
				}
				console.log(out);
				process.exit(report.ok ? 0 : 1);
				return;
			}
			case "calibrate": {
				if (typeof args.output !== "string") throw new Error("Missing --output <empty-dir>");
				const res = await runCalibration({
					collection,
					outputDir: path.resolve(args.output),
					modelId,
					baseUrl,
					cacheDir,
					blindPath,
					blindInputPath,
					apiKey,
					live: Boolean(args.live),
				});
				console.log(JSON.stringify(res, null, 2));
				process.exit(res.ok ? 0 : 1);
				return;
			}
			case "verify-blind": {
				if ((!blindInputPath && !blindPath) || typeof args.output !== "string") {
					throw new Error(
						"Usage: node evals/v2-tools.ts verify-blind (--blind-input <inputs.jsonl> --labels <labels.jsonl> | --blind <file.jsonl>) --output <empty-dir> [--calibrations <file.json>] [--live]",
					);
				}
				const res = await runBlindVerification({
					blindPath,
					blindInputPath,
					labelsPath,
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
					throw new Error("Usage: node evals/v2-tools.ts rejudge --traces <t1[,t2]> --output <empty-dir> [--k 3] [--semantic-verdicts <file.jsonl> | --rejudge-semantic --live]");
				}
				const res = await runV2Rejudge({
					tracesPaths,
					collection,
					outputDir: path.resolve(args.output),
					k: typeof args.k === "string" ? Number.parseInt(args.k, 10) : undefined,
					rejudgeSemantic: Boolean(args["rejudge-semantic"]),
					semanticVerdictsPath: typeof args["semantic-verdicts"] === "string" ? path.resolve(args["semantic-verdicts"]) : undefined,
					live: Boolean(args.live),
					calibrationsPath: typeof args.calibrations === "string" ? path.resolve(args.calibrations) : undefined,
					cacheDir,
					modelId,
					baseUrl,
					apiKey,
					explicitCommit: typeof args.commit === "string" ? args.commit : undefined,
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
