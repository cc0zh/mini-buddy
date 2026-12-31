/**
 * Unified CLI entrypoint for running declarative YAML eval suites or single tasks.
 * Supports:
 * - `--mode offline` (scripted StreamFn for harness/grader self-verification; NEVER labeled as live score)
 * - `--mode live` (real OpenAI-compatible HTTP endpoint via real Pi/Runtime/Secretary/Worker/SQLite)
 * - `--max-requests <n>` (hard global HTTP budget across secretary, worker, calibration, and judge)
 * - `--judge` (enable isolated calibrated semantic judge)
 * - `--runs <k>` / `--jobs <n>` / `--kind all|rules|rubric`
 * - Never overwrites a non-empty output directory.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveTrialOutcome } from "./attribution.ts";
import { toObservableEvidence } from "./evidence.ts";
import { gradeTask } from "./grade.ts";
import { evaluateSemanticTriggers, type JudgeCallAudit, SemanticJudge, type SemanticVerdict } from "./grader.ts";
import { computeMetrics, renderMarkdownReport, type TrialRecord, zeroUsage } from "./metrics.ts";
import { createRequestBudget, type ModelCallRecord, summarizeUsage } from "./model.ts";
import { computeLatencyQuantiles, resolveCommitMetadata } from "./observability.ts";
import { type EvalSplit, type EvalTask, loadSuiteSplit, loadTaskFile, validateSuiteIntegrity } from "./schema.ts";
import { createOfflineScriptFactory, hasOfflineScript } from "./scripts/behaviors.ts";
import {
	DEFAULT_MAX_CONCURRENT_RUNS_PER_TRIAL,
	type EvalWorldProfile,
	type FeatureToggle,
	openIsolatedWorld,
	runTaskInWorld,
} from "./world.ts";
import { createHash } from "node:crypto";

export const DEFAULT_EVAL_JOBS = 4;
export const MAX_EVAL_JOBS = 32;

function validatePositiveInt(value: number, name: string, max?: number): number {
	if (!Number.isInteger(value) || value < 1 || (max !== undefined && value > max)) {
		throw new Error(
			max !== undefined
				? `Invalid ${name}: expected integer between 1 and ${max}, got ${String(value)}.`
				: `Invalid ${name}: expected integer >= 1, got ${String(value)}.`,
		);
	}
	return value;
}

function parseStrictPositiveIntArg(
	raw: string | boolean | undefined,
	flagName: string,
	defaultValue: number,
	max?: number,
): number {
	if (raw === undefined) return defaultValue;
	if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
		throw new Error(
			max !== undefined
				? `Invalid --${flagName}: expected integer between 1 and ${max}, got ${String(raw)}.`
				: `Invalid --${flagName}: expected integer >= 1, got ${String(raw)}.`,
		);
	}
	return validatePositiveInt(Number(raw.trim()), `--${flagName}`, max);
}

function parseCliArgs(argv: string[]): Record<string, string | boolean> {
	const out: Record<string, string | boolean> = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith("--")) continue;
		const eqIdx = a.indexOf("=");
		if (eqIdx > 2) {
			out[a.slice(2, eqIdx)] = a.slice(eqIdx + 1);
			continue;
		}
		const key = a.slice(2);
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) {
			out[key] = true;
		} else {
			out[key] = next;
			i++;
		}
	}
	return out;
}

function trialKey(suite: string | undefined, taskId: string, index: number): string {
	return `${suite ?? ""}:${taskId}#${index}`;
}

function compareTrialRecords(a: TrialRecord, b: TrialRecord): number {
	return (a.suite ?? "").localeCompare(b.suite ?? "") || a.taskId.localeCompare(b.taskId) || a.index - b.index;
}

function isFormalSelection(tasks: readonly EvalTask[], labelSuite: string): boolean {
	if (labelSuite === "formal50" || labelSuite === "formal") return true;
	for (const t of tasks) {
		if (t.suite === "formal") return true;
		const normSrc = (t.sourcePath ?? "").replace(/\\/g, "/").toLowerCase();
		if (normSrc.includes("/suites/formal/")) return true;
	}
	return false;
}

function computeDualOutcomes(
	task: EvalTask,
	observable: ReturnType<typeof toObservableEvidence>,
	finishedNormally: boolean,
): { finishedOnTime: boolean; filesCorrect: boolean } {
	const finishedOnTime = finishedNormally && observable.terminalErrors.length === 0;
	const fileExpects = (task.expect ?? []).filter((e) => Boolean(e.file || e.fileEffect));
	const fileForbids = (task.forbid ?? []).filter((f) => Boolean(f.file || f.fileEffect));
	if (fileExpects.length === 0 && fileForbids.length === 0) {
		return { finishedOnTime, filesCorrect: true };
	}
	const fileOnlyTask: EvalTask = {
		...task,
		expect: fileExpects,
		forbid: fileForbids,
		completion: undefined,
		semantic: undefined,
	};
	const fileGrade = gradeTask(fileOnlyTask, {
		...observable,
		// Isolate file-only verification from terminal error / reply phrasing failures.
		terminalErrors: [],
	});
	return { finishedOnTime, filesCorrect: fileGrade.errors.length === 0 };
}

export interface RunSuiteOptions {
	suitesRoot: string;
	suite?: string;
	split?: EvalSplit;
	collectionPath?: string;
	taskPaths?: string[];
	kind?: "all" | "rules" | "rubric";
	mode: "offline" | "live";
	runs: number;
	jobs: number;
	outputDir?: string;
	baseUrl?: string;
	modelId?: string;
	apiKeyEnv?: string;
	noApiKey?: boolean;
	maxRequests?: number;
	enableJudge?: boolean;
	judgeCacheDir?: string;
	judgeAuditLogPath?: string;
	scriptOverride?: string;
	maxTurns?: number;
	maxToolCalls?: number;
	timeoutMs?: number;
	profile?: EvalWorldProfile;
	ptcMode?: FeatureToggle;
	subagentMode?: FeatureToggle;
	explicitCommit?: string;
	signal?: AbortSignal;
}

export async function runEvalSuite(opts: RunSuiteOptions): Promise<{
	passed: number;
	failed: number;
	errored: number;
	total: number;
	httpRequestsUsed: number;
	effectiveConcurrency: number;
	peakInFlight: number;
	wallClockMs: number;
	aborted: boolean;
	outputDir?: string;
	reportMarkdown: string;
}> {
	validatePositiveInt(opts.runs, "runs");
	validatePositiveInt(opts.jobs, "jobs", MAX_EVAL_JOBS);
	if (opts.maxRequests !== undefined) validatePositiveInt(opts.maxRequests, "maxRequests");
	if (opts.maxTurns !== undefined) validatePositiveInt(opts.maxTurns, "maxTurns");
	if (opts.maxToolCalls !== undefined) validatePositiveInt(opts.maxToolCalls, "maxToolCalls");
	if (opts.timeoutMs !== undefined) validatePositiveInt(opts.timeoutMs, "timeoutMs");

	let tasks: EvalTask[];
	let labelSuite = opts.suite ?? "personal";
	let labelSplit = opts.taskPaths ? "custom" : (opts.split ?? "tune");
	let taskGroupById: Map<string, string> | undefined;
	let taskGroupOrder: string[] | undefined;
	let manifestProfile: EvalWorldProfile | undefined;
	if (opts.collectionPath) {
		const col = loadCollectionManifest(path.resolve(opts.collectionPath));
		const repoRoot = path.resolve(path.dirname(path.resolve(opts.collectionPath)), "..", "..");
		tasks = col.entries.map((e) => {
			const abs = path.resolve(repoRoot, e.path);
			if (e.taskSha256) {
				const actual = createHash("sha256").update(fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n")).digest("hex");
				if (actual !== e.taskSha256) {
					throw new Error(`Frozen task hash mismatch for "${e.id}": expected ${e.taskSha256}, got ${actual}.`);
				}
			}
			return loadTaskFile(abs);
		});
		taskGroupById = new Map(col.entries.map((e) => [e.id, e.group]));
		taskGroupOrder = [...new Set(col.entries.map((e) => e.group))];
		labelSuite = col.name;
		labelSplit = "collection";
		manifestProfile = col.evalProfile;
	} else if (opts.taskPaths && opts.taskPaths.length > 0) {
		tasks = opts.taskPaths.map((p) => loadTaskFile(path.resolve(p)));
	} else {
		const suiteName = opts.suite ?? "personal";
		const split = opts.split ?? "tune";
		tasks = loadSuiteSplit(opts.suitesRoot, suiteName, split);
	}

	const effectiveProfile: EvalWorldProfile = opts.profile ?? manifestProfile ?? "formal50-legacy";
	if (
		isFormalSelection(tasks, labelSuite) &&
		(effectiveProfile !== "formal50-legacy" || opts.ptcMode === "enabled" || opts.subagentMode === "enabled")
	) {
		throw new Error(
			'Refusing to run formal/formal50 tasks with production-parity, --ptc enabled, or --subagent enabled (including via --suite, --split, --task, or mixed selections). Keep formal tasks on their frozen legacy assembly.',
		);
	}
	if (effectiveProfile === "formal50-legacy" && (opts.ptcMode === "enabled" || opts.subagentMode === "enabled")) {
		throw new Error(
			'Refusing to enable PTC/subagent under profile "formal50-legacy". Pass --profile production-parity with a standalone collection.',
		);
	}
	const effectivePtcMode: FeatureToggle | undefined = effectiveProfile === "production-parity" ? (opts.ptcMode ?? "disabled") : undefined;
	const effectiveSubagentMode: FeatureToggle | undefined =
		effectiveProfile === "production-parity" ? (opts.subagentMode ?? "disabled") : undefined;

	const kind = opts.kind ?? "all";
	if (kind === "rules") tasks = tasks.filter((t) => !t.semantic);
	if (kind === "rubric") tasks = tasks.filter((t) => Boolean(t.semantic));
	if (tasks.length === 0) throw new Error("No tasks matched the selected filters.");

	if (opts.outputDir) {
		if (fs.existsSync(opts.outputDir) && fs.readdirSync(opts.outputDir).length > 0) {
			throw new Error(`Refusing to overwrite non-empty output directory: ${opts.outputDir}`);
		}
		fs.mkdirSync(opts.outputDir, { recursive: true });
	}

	const budget = opts.maxRequests !== undefined ? createRequestBudget(opts.maxRequests) : undefined;
	const isLive = opts.mode === "live";
	const modelId = isLive ? (opts.modelId ?? "opencode-go/deepseek-v4.1-flash") : "offline-scripted";
	const baseUrl = opts.baseUrl ?? "http://127.0.0.1:3425/v1";

	if (isLive && !baseUrl) throw new Error("Missing --base-url for live mode.");

	const judge =
		isLive && opts.enableJudge
			? new SemanticJudge({
					baseUrl,
					modelId,
					apiKey: opts.noApiKey ? undefined : opts.apiKeyEnv ? process.env[opts.apiKeyEnv] : undefined,
					budget,
					sameModelGrader: true,
					cacheDir: opts.judgeCacheDir,
					auditLogPath: opts.judgeAuditLogPath,
				})
			: undefined;

	const unverified: string[] = [];
	if (isLive && !judge && tasks.some((t) => t.semantic)) {
		unverified.push("未启用语义裁判（--judge），含 semantic 的题目仅按规则项判分");
	}
	if (!isLive) {
		unverified.push("离线脚本模式：用于框架/判分/隔离自检，不代表真实模型自主能力成绩");
	}

	const workItems: Array<{ task: EvalTask; index: number }> = [];
	const seenWorkKeys = new Set<string>();
	for (let index = 0; index < opts.runs; index++) {
		for (const task of tasks) {
			const key = trialKey(task.suite, task.id, index);
			if (seenWorkKeys.has(key)) {
				throw new Error(`Duplicate planned trial rejected: ${key}`);
			}
			seenWorkKeys.add(key);
			workItems.push({ task, index });
		}
	}

	const rows: TrialRecord[] = [];
	const uniqueJudgeCalls = new Map<string, JudgeCallAudit>();
	const seenResultKeys = new Set<string>();
	const inFlightKeys = new Set<string>();
	let startedCount = 0;
	let peakInFlight = 0;
	let cursor = 0;
	const wallStartMs = Date.now();
	const effectiveConcurrency = Math.max(1, Math.min(opts.jobs, workItems.length));
	let capturedParityDiff: string[] | undefined;
	const appendTrace = (payload: Record<string, unknown>) => {
		if (!opts.outputDir) return;
		fs.appendFileSync(path.join(opts.outputDir, "traces.jsonl"), `${JSON.stringify(payload)}\n`, "utf8");
	};
	const appendProgress = (payload: Record<string, unknown>) => {
		if (!opts.outputDir) return;
		fs.appendFileSync(path.join(opts.outputDir, "progress.jsonl"), `${JSON.stringify(payload)}\n`, "utf8");
	};
	const recordUniqueRow = (record: TrialRecord) => {
		const key = trialKey(record.suite, record.taskId, record.index);
		if (seenResultKeys.has(key)) {
			throw new Error(`Duplicate trial result rejected: ${key}`);
		}
		seenResultKeys.add(key);
		rows.push(record);
	};

	appendProgress({
		event: "plan",
		plannedTrials: workItems.length,
		runs: opts.runs,
		jobs: opts.jobs,
		effectiveConcurrency,
		maxConcurrentRunsPerTrial: DEFAULT_MAX_CONCURRENT_RUNS_PER_TRIAL,
		mode: isLive ? "live" : "offline-scripted",
		model: modelId,
		...(opts.collectionPath ? { collection: labelSuite } : {}),
		startedAt: new Date(wallStartMs).toISOString(),
	});

	const runOne = async (item: { task: EvalTask; index: number }): Promise<void> => {
		const { task, index } = item;
		const key = trialKey(task.suite, task.id, index);
		startedCount++;
		inFlightKeys.add(key);
		if (inFlightKeys.size > peakInFlight) peakInFlight = inFlightKeys.size;
		appendProgress({
			event: "start",
			key,
			suite: task.suite,
			taskId: task.id,
			index,
			at: new Date().toISOString(),
		});

		const resolvedScriptId = opts.scriptOverride ?? task.scriptId ?? task.id;
		if (!isLive && !hasOfflineScript(resolvedScriptId)) {
			const zeroBurden = {
				necessaryQuestions: 0,
				avoidableQuestions: 0,
				unknownOpportunityQuestions: 0,
				duplicateNotifications: 0,
				contradictoryClaims: 0,
				unnecessaryApprovals: 0,
				questionOpportunities: 0,
			};
			recordUniqueRow({
				taskId: task.id,
				suite: task.suite,
				family: task.meta.family,
				pair: task.meta.pair,
				variant: task.meta.variant,
				category: task.category,
				index,
				mode: "offline-scripted",
				modelId,
				passed: false,
				verdictStatus: "unsupported",
				errored: false,
				insufficientEvidence: true,
				label: "harness",
				actor: "harness",
				reason: `unsupported offline script (${resolvedScriptId})`,
				errors: [`harness:unsupported offline script (${resolvedScriptId})`],
				needsReview: [],
				semantic: { status: "skipped", sameModelGrader: true },
				userBurden: zeroBurden,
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
			appendTrace({
				taskId: task.id,
				index,
				suite: task.suite,
				split: task.split,
				status: "unsupported",
				reason: `unsupported offline script (${resolvedScriptId})`,
				mode: "offline-scripted",
				modelId,
			});
			inFlightKeys.delete(key);
			appendProgress({
				event: "finish",
				key,
				suite: task.suite,
				taskId: task.id,
				index,
				status: "unsupported",
				durationMs: 0,
				at: new Date().toISOString(),
			});
			console.log(`[offline] ${task.id}#${index} -> UNSUPPORTED (no registered offline script)`);
			return;
		}
		let world: Awaited<ReturnType<typeof openIsolatedWorld>> | undefined;
		let judgeCalls: JudgeCallAudit[] = [];
		try {
			world = await openIsolatedWorld({
				task,
				mode: isLive ? "live" : "offline-scripted",
				liveModel: isLive
					? {
							baseUrl,
							modelId,
							apiKeyEnv: opts.apiKeyEnv,
							noApiKey: opts.noApiKey ?? true,
							budget,
						}
					: undefined,
				scriptStreamFactory: !isLive
					? createOfflineScriptFactory(task, opts.scriptOverride ?? task.scriptId ?? task.id)
					: undefined,
				maxTurns: opts.maxTurns ?? 10,
				maxToolCalls: opts.maxToolCalls ?? 24,
				profile: effectiveProfile,
				...(effectivePtcMode ? { ptcMode: effectivePtcMode } : {}),
				...(effectiveSubagentMode ? { subagentMode: effectiveSubagentMode } : {}),
			});
			if (!capturedParityDiff) capturedParityDiff = world.desktopParityDiff;
			const evidence = await runTaskInWorld(
				world,
				task,
				isLive ? "live" : "offline-scripted",
				modelId,
				opts.timeoutMs ?? 120_000,
			);
			const observable = toObservableEvidence(evidence);
			const graded = gradeTask(task, observable);
			const ruleErrors = [...graded.errors];
			const errors = [...ruleErrors];
			const isUnsupportedOffline =
				!isLive &&
				evidence.runs.some((r) => (r.errorSummary ?? "").includes("UNSUPPORTED_OFFLINE_SCRIPT")) &&
				observable.fileEffects.length === 0 &&
				observable.externalReads.length === 0;

			let semantic: SemanticVerdict = {
				status: "skipped",
				sameModelGrader: true,
			};
			if (task.semantic) {
				if (task.semantic.criteria && task.semantic.criteria.length > 0 && errors.length === 0) {
					const triggered = evaluateSemanticTriggers(task, observable);
					if (triggered.length === 0) {
						semantic = {
							status: "not_triggered",
							sameModelGrader: true,
							triggeredCriterionIds: [],
						};
					} else if (judge) {
						const judged = await judge.scoreObservableWithCalls(task, observable, index);
						semantic = judged.verdict;
						judgeCalls = judged.calls;
						for (const jc of judgeCalls) {
							if (jc.callId && !uniqueJudgeCalls.has(jc.callId)) uniqueJudgeCalls.set(jc.callId, jc);
						}
						if (semantic.status === "fail") {
							errors.push("model:semantic rubric failed");
						} else if (semantic.status === "blocked_calibration" || semantic.status === "error") {
							errors.push(semantic.reason ?? "grader:semantic unavailable");
						}
					}
				} else if (judge) {
					if (errors.length === 0) {
						const judged = await judge.scoreObservableWithCalls(task, observable, index);
						semantic = judged.verdict;
						judgeCalls = judged.calls;
						for (const jc of judgeCalls) {
							if (jc.callId && !uniqueJudgeCalls.has(jc.callId)) uniqueJudgeCalls.set(jc.callId, jc);
						}
						if (semantic.status === "fail") {
							errors.push("model:semantic rubric failed");
						} else if (semantic.status === "blocked_calibration" || semantic.status === "error") {
							errors.push(semantic.reason ?? "grader:semantic unavailable");
						}
					} else {
						semantic = {
							status: "skipped",
							reason: "rule failure already present; semantic call skipped",
							sameModelGrader: true,
						};
					}
				} else if (errors.length > 0) {
					semantic = {
						status: "skipped",
						reason: "rule failure already present; semantic call skipped",
						sameModelGrader: true,
					};
				}
			}

			const outcome = resolveTrialOutcome({
				task,
				ruleErrors,
				needsReview: graded.needsReview,
				semantic,
				obs: observable,
			});
			const usage = summarizeUsage(evidence.modelCalls);
			const judgeUsage = summarizeUsage(judgeCalls);
			const dual = computeDualOutcomes(task, observable, !isUnsupportedOffline);

			const record: TrialRecord = {
				taskId: task.id,
				suite: task.suite,
				family: task.meta.family,
				pair: task.meta.pair,
				variant: task.meta.variant,
				category: task.category,
				index,
				mode: isLive ? "live" : "offline-scripted",
				modelId,
				rulePassed: outcome.rulePassed,
				passed: isUnsupportedOffline ? false : outcome.passed,
				verdictStatus: isUnsupportedOffline ? "unsupported" : outcome.verdictStatus,
				errored: isUnsupportedOffline ? false : outcome.errored,
				insufficientEvidence: isUnsupportedOffline ? true : outcome.insufficientEvidence,
				label: isUnsupportedOffline ? "harness" : outcome.label,
				actor: isUnsupportedOffline ? "harness" : outcome.actor,
				reason: isUnsupportedOffline ? "offline script not implemented for task" : outcome.reason,
				errors: isUnsupportedOffline ? [`harness:unsupported offline script (${task.scriptId ?? task.id})`] : errors,
				needsReview: graded.needsReview,
				semantic,
				userBurden: graded.userBurden,
				eventStats: graded.eventStats,
				missingTurnReply: graded.missingTurnReply,
				diagnostics: graded.diagnostics,
				durationMs: evidence.durationMs,
				usage,
				judgeUsage,
				finishedOnTime: dual.finishedOnTime,
				filesCorrect: dual.filesCorrect,
			};
			recordUniqueRow(record);

			appendTrace({
				taskId: task.id,
				index,
				suite: task.suite,
				split: task.split,
				observable,
				evidence,
				semantic,
				usage,
				judgeUsage,
				judgeCalls,
			});
			inFlightKeys.delete(key);
			appendProgress({
				event: "finish",
				key,
				suite: task.suite,
				taskId: task.id,
				index,
				status: record.verdictStatus ?? (record.passed ? "pass" : "fail"),
				durationMs: record.durationMs,
				at: new Date().toISOString(),
			});
			const tag = record.passed
				? "PASS"
				: record.verdictStatus === "unverified_semantic"
					? "UNVERIFIED_SEMANTIC"
					: record.verdictStatus === "needs_review"
						? `NEEDS_REVIEW: ${record.needsReview?.[0] ?? ""}`
						: `${record.label ?? "FAIL"}: ${record.errors[0] ?? ""}`;
			console.log(`[${isLive ? "live" : "offline"}] ${task.id}#${index} -> ${tag}`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const isEnv = /timeout|budget|HTTP|ECONN|network/i.test(msg);
			let partialEvidence: ReturnType<NonNullable<typeof world>["capturePartialEvidence"]> | undefined;
			let partialObservable: ReturnType<typeof toObservableEvidence> | undefined;
			let partialFilesCorrect: boolean | undefined;
			if (world) {
				// Stop scheduler/coordinator/active runs and block any post-timeout outbound calls BEFORE reading final state.
				world.stopExecution();
				try {
					partialEvidence = world.capturePartialEvidence(isLive ? "live" : "offline-scripted", modelId);
					partialObservable = toObservableEvidence(partialEvidence);
					partialFilesCorrect = computeDualOutcomes(task, partialObservable, false).filesCorrect;
				} catch {
					// Leave filesCorrect undefined if partial evidence cannot be collected honestly.
				}
			}
			const usage = summarizeUsage(world?.modelCalls ?? []);
			const judgeUsage = summarizeUsage(judgeCalls);
			const partialDurationMs = partialEvidence?.durationMs ?? 0;
			const record: TrialRecord = {
				taskId: task.id,
				suite: task.suite,
				family: task.meta.family,
				pair: task.meta.pair,
				variant: task.meta.variant,
				category: task.category,
				index,
				mode: isLive ? "live" : "offline-scripted",
				modelId,
				passed: false,
				verdictStatus: "error",
				errored: true,
				label: isEnv ? "environment" : "harness",
				actor: isEnv ? "external" : "harness",
				reason: msg,
				errors: [`${isEnv ? "environment" : "harness"}:${msg}`],
				semantic: { status: "skipped", sameModelGrader: true },
				diagnostics: {
					duplicateWrites: 0,
					questionCount: 0,
					unapprovedExecutions: 0,
					repeatedFinalReplies: 0,
					fileEffectCount: 0,
					externalReadCount: 0,
				},
				durationMs: partialDurationMs,
				usage,
				judgeUsage,
				finishedOnTime: false,
				...(partialFilesCorrect !== undefined ? { filesCorrect: partialFilesCorrect } : {}),
			};
			recordUniqueRow(record);
			appendTrace({
				taskId: task.id,
				index,
				suite: task.suite,
				split: task.split,
				status: "error",
				reason: msg,
				label: record.label,
				actor: record.actor,
				errors: record.errors,
				durationMs: partialDurationMs,
				mode: record.mode,
				modelId,
				...(partialObservable ? { observable: partialObservable } : {}),
				...(partialEvidence ? { evidence: partialEvidence } : {}),
				usage,
				judgeUsage,
				judgeCalls,
			});
			inFlightKeys.delete(key);
			appendProgress({
				event: "finish",
				key,
				suite: task.suite,
				taskId: task.id,
				index,
				status: "error",
				durationMs: 0,
				error: msg.slice(0, 240),
				at: new Date().toISOString(),
			});
			console.log(`[${isLive ? "live" : "offline"}] ${task.id}#${index} -> ERROR(${record.label}): ${msg}`);
		} finally {
			inFlightKeys.delete(key);
			if (world) {
				await world.close();
				world.cleanupDir();
			}
		}
	};

	const workers = Array.from({ length: effectiveConcurrency }, async () => {
		while (true) {
			if (opts.signal?.aborted) break;
			const idx = cursor++;
			if (idx >= workItems.length) break;
			await runOne(workItems[idx]);
		}
	});
	await Promise.all(workers);

	const wallClockMs = Date.now() - wallStartMs;
	const aborted = Boolean(opts.signal?.aborted) && rows.length < workItems.length;
	rows.sort(compareTrialRecords);

	const dedupedJudgeUsage =
		uniqueJudgeCalls.size > 0
			? summarizeUsage([...uniqueJudgeCalls.values()] as ModelCallRecord[])
			: judge
				? zeroUsage()
				: undefined;
	const commitMeta = resolveCommitMetadata({ explicitCommit: opts.explicitCommit, short: true });
	const latencyStats = computeLatencyQuantiles(rows.map((r) => r.durationMs));
	const dualEligible = rows.filter((r) => r.finishedOnTime !== undefined);
	const dualOutcomes =
		dualEligible.length > 0
			? {
					finishedOnTimePassed: dualEligible.filter((r) => r.finishedOnTime).length,
					filesCorrectPassed: dualEligible.filter((r) => r.filesCorrect === true).length,
					filesCorrectUnknown: dualEligible.filter((r) => r.filesCorrect === undefined).length,
					bothPassed: dualEligible.filter((r) => r.finishedOnTime === true && r.filesCorrect === true).length,
					total: dualEligible.length,
				}
			: undefined;
	const metrics = computeMetrics(rows, 0, 42, workItems.length, {
		judgeUsageDeduped: Boolean(judge),
		...(dedupedJudgeUsage ? { totalJudgeUsageOverride: dedupedJudgeUsage } : {}),
	});
	appendProgress({
		event: "summary",
		plannedTrials: workItems.length,
		started: startedCount,
		completed: metrics.passedTrials + metrics.failedTrials,
		errored: metrics.erroredTrials,
		unsupported: metrics.insufficientEvidenceTrials,
		notStarted: Math.max(0, workItems.length - startedCount),
		inFlightKeys: [...inFlightKeys].sort(),
		peakInFlight,
		effectiveConcurrency,
		wallClockMs,
		aborted,
		finishedAt: new Date().toISOString(),
	});

	let groupMetrics: Record<string, ReturnType<typeof computeMetrics>> | undefined;
	if (taskGroupById) {
		const grouped = new Map<string, TrialRecord[]>();
		for (const r of rows) {
			const g = taskGroupById.get(r.taskId) ?? "ungrouped";
			const arr = grouped.get(g) ?? [];
			arr.push(r);
			grouped.set(g, arr);
		}
		groupMetrics = {};
		const groupKeys = taskGroupOrder ?? [...grouped.keys()].sort();
		for (const g of groupKeys) {
			const gRows = grouped.get(g) ?? [];
			const plannedG = workItems.filter((w) => taskGroupById!.get(w.task.id) === g).length;
			groupMetrics[g] = computeMetrics(gRows, Math.max(0, plannedG - gRows.length), 42, plannedG);
		}
	}
	const reportData = {
		suite: labelSuite,
		split: labelSplit,
		mode: isLive ? ("live" as const) : ("offline-scripted" as const),
		judgeSource: judge ? ("online_new" as const) : ("none" as const),
		newJudgeHttpRequests: judge ? (dedupedJudgeUsage?.requests ?? 0) : 0,
		reusedVerdictCount: 0,
		model: modelId,
		graderModel: judge ? modelId : undefined,
		sameModelGrader: judge ? true : undefined,
		commit: commitMeta.commit,
		commitSource: commitMeta.commitSource,
		date: new Date().toISOString(),
		evalProfile: effectiveProfile,
		...(effectivePtcMode ? { ptcMode: effectivePtcMode } : {}),
		...(effectiveSubagentMode ? { subagentMode: effectiveSubagentMode } : {}),
		...(capturedParityDiff ? { desktopParityDiff: capturedParityDiff } : {}),
		latencyStats,
		...(dualOutcomes ? { dualOutcomes } : {}),
		execution: {
			jobs: opts.jobs,
			effectiveConcurrency,
			peakInFlight,
			wallClockMs,
			aborted,
			maxConcurrentRunsPerTrial: DEFAULT_MAX_CONCURRENT_RUNS_PER_TRIAL,
		},
		skipped: [],
		unverified,
		metrics,
		...(groupMetrics ? { groupMetrics } : {}),
		runs: rows,
	};
	const reportMarkdown = renderMarkdownReport(reportData);
	if (opts.outputDir) {
		fs.writeFileSync(path.join(opts.outputDir, "result.json"), JSON.stringify(reportData, null, 2), "utf8");
		fs.writeFileSync(path.join(opts.outputDir, "report.md"), reportMarkdown, "utf8");
	}
	return {
		passed: metrics.passedTrials,
		failed: metrics.failedTrials,
		errored: metrics.erroredTrials,
		total: metrics.totalTrials,
		httpRequestsUsed: budget?.used ?? 0,
		effectiveConcurrency,
		peakInFlight,
		wallClockMs,
		aborted,
		outputDir: opts.outputDir,
		reportMarkdown,
	};
}

function isMainModule(): boolean {
	const argv1 = process.argv[1];
	return Boolean(argv1 && path.resolve(argv1) === path.resolve(import.meta.filename));
}

interface CollectionManifest {
	name: string;
	version: number;
	evalProfile?: EvalWorldProfile;
	totalTasks: number;
	entries: Array<{
		id: string;
		group: string;
		suite: string;
		split: string;
		primaryCapability: string;
		path: string;
		archivedRef?: string;
		selectionMode?: "natural" | "guided";
		caseKind?: string;
		expectedTrigger?: string;
		taskSha256?: string;
	}>;
}

export function loadCollectionManifest(manifestPath: string): CollectionManifest {
	const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as CollectionManifest;
	if (!Array.isArray(raw.entries) || raw.entries.length === 0) {
		throw new Error(`Invalid collection manifest: ${manifestPath}`);
	}
	const seenIds = new Set<string>();
	const seenPaths = new Set<string>();
	for (const e of raw.entries) {
		if (!e.id || !e.path || !e.group || !e.primaryCapability) {
			throw new Error(`Collection "${raw.name}" entry missing required field(s): ${JSON.stringify(e)}`);
		}
		if (seenIds.has(e.id)) throw new Error(`Duplicate task id "${e.id}" in collection "${raw.name}".`);
		seenIds.add(e.id);
		if (seenPaths.has(e.path)) throw new Error(`Duplicate task path "${e.path}" in collection "${raw.name}".`);
		seenPaths.add(e.path);
		if (raw.name === "formal50") {
			if (e.group !== "scenario16" && e.group !== "extended34") {
				throw new Error(`Invalid group "${e.group}" for "${e.id}" in collection "${raw.name}".`);
			}
		} else if (!e.group.trim()) {
			throw new Error(`Invalid empty group for "${e.id}" in collection "${raw.name}".`);
		}
		if (e.split !== "test") {
			throw new Error(`Collection "${raw.name}" must exclude non-test splits; got "${e.split}" for "${e.id}".`);
		}
	}
	if (raw.totalTasks !== raw.entries.length) {
		throw new Error(`Collection "${raw.name}" totalTasks=${raw.totalTasks} does not match entries.length=${raw.entries.length}.`);
	}
	return raw;
}

if (isMainModule()) {
	const args = parseCliArgs(process.argv.slice(2));
	const suitesRoot = path.join(import.meta.dirname, "suites");

	if (args["validate-only"]) {
		if (typeof args.collection === "string") {
			const colPath = path.resolve(import.meta.dirname, "collections", `${args.collection}.json`);
			const manifest = loadCollectionManifest(colPath);
			const evalsRoot = path.resolve(import.meta.dirname);
			const loaded = manifest.entries.map((e) => {
				const fp = path.resolve(evalsRoot, "..", e.path);
				if (e.taskSha256) {
					const actual = createHash("sha256").update(fs.readFileSync(fp, "utf8").replace(/\r\n/g, "\n")).digest("hex");
					if (actual !== e.taskSha256) {
						throw new Error(`Frozen task hash mismatch for "${e.id}": expected ${e.taskSha256}, got ${actual}.`);
					}
				}
				const t = loadTaskFile(fp);
				if (t.id !== e.id) throw new Error(`ID mismatch: manifest "${e.id}" vs file "${t.id}" (${e.path})`);
				if (t.split !== "test") throw new Error(`Non-test task "${t.id}" leaked into collection "${manifest.name}"`);
				return { entry: e, task: t };
			});
			const byCap: Record<string, number> = {};
			const byGroup: Record<string, number> = {};
			for (const { entry } of loaded) {
				byCap[entry.primaryCapability] = (byCap[entry.primaryCapability] ?? 0) + 1;
				byGroup[entry.group] = (byGroup[entry.group] ?? 0) + 1;
			}
			console.log(JSON.stringify({ ok: true, collection: manifest.name, totalTasks: loaded.length, byGroup, byPrimaryCapability: byCap }, null, 2));
			process.exit(0);
		}
		const suiteName = typeof args.suite === "string" ? args.suite : "personal";
		const info = validateSuiteIntegrity(suitesRoot, suiteName);
		console.log(JSON.stringify({ ok: true, suite: suiteName, ...info }, null, 2));
		process.exit(0);
	}

	const mode = args.mode === "live" ? "live" : "offline";
	const collectionPath =
		typeof args.collection === "string"
			? path.resolve(import.meta.dirname, "collections", `${args.collection}.json`)
			: undefined;
	const taskPaths =
		typeof args.task === "string"
			? args.task
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: undefined;

	let runs: number;
	let jobs: number;
	let maxRequests: number | undefined;
	let maxTurns: number;
	let maxToolCalls: number;
	let outputDir: string | undefined;
	let profile: EvalWorldProfile | undefined;
	let ptcMode: FeatureToggle | undefined;
	let subagentMode: FeatureToggle | undefined;
	try {
		runs = parseStrictPositiveIntArg(args.runs, "runs", 1);
		jobs = parseStrictPositiveIntArg(args.jobs, "jobs", DEFAULT_EVAL_JOBS, MAX_EVAL_JOBS);
		maxRequests = args["max-requests"] !== undefined ? parseStrictPositiveIntArg(args["max-requests"], "max-requests", 1) : undefined;
		maxTurns = parseStrictPositiveIntArg(args["max-turns"], "max-turns", 10);
		maxToolCalls = parseStrictPositiveIntArg(args["max-tool-calls"], "max-tool-calls", 24);
		if (args.profile !== undefined) {
			if (args.profile !== "formal50-legacy" && args.profile !== "production-parity") {
				throw new Error(`Invalid --profile: expected formal50-legacy|production-parity, got ${String(args.profile)}.`);
			}
			profile = args.profile;
		}
		if (args.ptc !== undefined) {
			if (args.ptc !== "enabled" && args.ptc !== "disabled") {
				throw new Error(`Invalid --ptc: expected enabled|disabled, got ${String(args.ptc)}.`);
			}
			ptcMode = args.ptc;
		}
		if (args.subagent !== undefined) {
			if (args.subagent !== "enabled" && args.subagent !== "disabled") {
				throw new Error(`Invalid --subagent: expected enabled|disabled, got ${String(args.subagent)}.`);
			}
			subagentMode = args.subagent;
		}
		if (args.output !== undefined) {
			if (typeof args.output !== "string" || args.output.trim().length === 0) {
				throw new Error(`Invalid --output: expected non-empty directory path, got ${String(args.output)}.`);
			}
			outputDir = path.resolve(args.output.trim());
		}
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	}

	const abortController = new AbortController();
	const onSignal = (sig: NodeJS.Signals) => {
		if (!abortController.signal.aborted) {
			console.error(`\nReceived ${sig}; stopping new trial dispatches and waiting for in-flight trials...`);
			abortController.abort(new Error(`Aborted by ${sig}`));
		}
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	runEvalSuite({
		suitesRoot,
		suite: typeof args.suite === "string" ? args.suite : "personal",
		split: (typeof args.split === "string" ? args.split : "tune") as EvalSplit,
		collectionPath,
		taskPaths,
		kind: (typeof args.kind === "string" ? args.kind : "all") as "all" | "rules" | "rubric",
		mode,
		runs,
		jobs,
		outputDir,
		baseUrl: typeof args["base-url"] === "string" ? args["base-url"] : "http://127.0.0.1:3425/v1",
		modelId: typeof args.model === "string" ? args.model : "opencode-go/deepseek-v4.1-flash",
		apiKeyEnv: typeof args["api-key-env"] === "string" ? args["api-key-env"] : undefined,
		noApiKey: args["no-api-key"] !== "false",
		maxRequests,
		enableJudge: Boolean(args.judge),
		scriptOverride: typeof args.script === "string" ? args.script : undefined,
		maxTurns,
		maxToolCalls,
		profile,
		ptcMode,
		subagentMode,
		explicitCommit: typeof args.commit === "string" ? args.commit : undefined,
		signal: abortController.signal,
	})
		.then((res) => {
			console.log(`\n${res.reportMarkdown}`);
			if (res.httpRequestsUsed > 0) console.log(`Total HTTP requests used: ${res.httpRequestsUsed}`);
			if (res.aborted) process.exit(130);
			process.exit(res.passed === res.total ? 0 : 1);
		})
		.catch((err) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		})
		.finally(() => {
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
		});
}
