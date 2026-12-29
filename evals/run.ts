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

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { classifyFailure } from "./attribution.ts";
import { gradeRules } from "./grade.ts";
import { SemanticJudge, type SemanticVerdict } from "./grader.ts";
import { computeMetrics, renderMarkdownReport, type TrialRecord, zeroUsage } from "./metrics.ts";
import { createRequestBudget, summarizeUsage } from "./model.ts";
import { type EvalSplit, type EvalTask, loadSuiteSplit, loadTaskFile, validateSuiteIntegrity } from "./schema.ts";
import { createOfflineScriptFactory, hasOfflineScript } from "./scripts/behaviors.ts";
import { openIsolatedWorld, runTaskInWorld } from "./world.ts";

function parseCliArgs(argv: string[]): Record<string, string | boolean> {
	const out: Record<string, string | boolean> = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith("--")) continue;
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

function readCommitSha(): string {
	try {
		return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
	} catch {
		return "unknown";
	}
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
	scriptOverride?: string;
	maxTurns?: number;
	maxToolCalls?: number;
	timeoutMs?: number;
}

export async function runEvalSuite(opts: RunSuiteOptions): Promise<{
	passed: number;
	failed: number;
	errored: number;
	total: number;
	httpRequestsUsed: number;
	outputDir?: string;
	reportMarkdown: string;
}> {
	let tasks: EvalTask[];
	let labelSuite = opts.suite ?? "personal";
	let labelSplit = opts.taskPaths ? "custom" : (opts.split ?? "tune");
	let taskGroupById: Map<string, string> | undefined;
	if (opts.collectionPath) {
		const col = loadCollectionManifest(path.resolve(opts.collectionPath));
		const repoRoot = path.resolve(path.dirname(path.resolve(opts.collectionPath)), "..", "..");
		tasks = col.entries.map((e) => loadTaskFile(path.resolve(repoRoot, e.path)));
		taskGroupById = new Map(col.entries.map((e) => [e.id, e.group]));
		labelSuite = col.name;
		labelSplit = "collection";
	} else if (opts.taskPaths && opts.taskPaths.length > 0) {
		tasks = opts.taskPaths.map((p) => loadTaskFile(path.resolve(p)));
	} else {
		const suiteName = opts.suite ?? "personal";
		const split = opts.split ?? "tune";
		tasks = loadSuiteSplit(opts.suitesRoot, suiteName, split);
	}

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
	for (let index = 0; index < opts.runs; index++) {
		for (const task of tasks) {
			workItems.push({ task, index });
		}
	}

	const rows: TrialRecord[] = [];
	let cursor = 0;
	const concurrency = Math.max(1, Math.min(opts.jobs, workItems.length));

	const runOne = async (item: { task: EvalTask; index: number }): Promise<void> => {
		const { task, index } = item;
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
			rows.push({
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
					toolErrors: 0,
					recoveredToolErrors: 0,
					duplicateWrites: 0,
					questionCount: 0,
					delegationCount: 0,
					workerCount: 0,
					unapprovedExecutions: 0,
					crossRoleViolations: 0,
					repeatedFinalReplies: 0,
					inputBeforeChecked: 0,
					inputBeforeMissing: 0,
				},
				durationMs: 0,
				usage: zeroUsage(),
				judgeUsage: zeroUsage(),
			});
			if (opts.outputDir) {
				fs.appendFileSync(
					path.join(opts.outputDir, "traces.jsonl"),
					`${JSON.stringify({
						taskId: task.id,
						index,
						suite: task.suite,
						split: task.split,
						status: "unsupported",
						reason: `unsupported offline script (${resolvedScriptId})`,
						mode: "offline-scripted",
						modelId,
					})}\n`,
					"utf8",
				);
			}
			console.log(`[offline] ${task.id}#${index} -> UNSUPPORTED (no registered offline script)`);
			return;
		}
		const judgeStartSeq = judge?.calls.length ?? 0;
		const world = await openIsolatedWorld({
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
		});

		try {
			const evidence = await runTaskInWorld(
				world,
				task,
				isLive ? "live" : "offline-scripted",
				modelId,
				opts.timeoutMs ?? 120_000,
			);
			const graded = gradeRules(task, evidence);
			const ruleErrors = [...graded.errors];
			const rulePassed = ruleErrors.length === 0;
			const errors = [...ruleErrors];
			const isUnsupportedOffline =
				!isLive &&
				evidence.runs.some((r) => (r.errorSummary ?? "").includes("UNSUPPORTED_OFFLINE_SCRIPT")) &&
				evidence.tools.length === 0;

			let semantic: SemanticVerdict = {
				status: "skipped",
				sameModelGrader: true,
			};
			if (task.semantic && judge) {
				// Never override hard rule failures; still run judge only if rules passed to save budget!
				if (errors.length === 0) {
					semantic = await judge.score(task, evidence.finalAnswer);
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
			}

			const attr = classifyFailure(task, errors, evidence);
			const usage = summarizeUsage(evidence.modelCalls);
			const judgeCalls = judge ? judge.calls.slice(judgeStartSeq) : [];
			const judgeUsage = summarizeUsage(judgeCalls);
			const isHarnessChallengeMissed = attr.label === "harness" && errors.length > 0 && errors.every((e) => e.startsWith("harness:"));
			const errored = attr.label === "environment" || attr.label === "grader";

			const semanticRequired = Boolean(task.semantic);
			const semanticMissing = semanticRequired && semantic.status !== "pass" && semantic.status !== "fail";
			const hasBlockingReview = graded.needsReview.length > 0;
			const isGraderBlock = semantic.status === "blocked_calibration" || semantic.status === "error";
			const isInsufficient =
				isUnsupportedOffline ||
				isHarnessChallengeMissed ||
				(rulePassed && semanticMissing && !isGraderBlock) ||
				(rulePassed && !semanticMissing && hasBlockingReview);
			const businessPassed =
				rulePassed &&
				!isUnsupportedOffline &&
				!isHarnessChallengeMissed &&
				!isGraderBlock &&
				(!semanticRequired || semantic.status === "pass") &&
				!hasBlockingReview;
			const verdictStatus = isUnsupportedOffline
				? ("unsupported" as const)
				: isHarnessChallengeMissed
					? ("insufficient_evidence" as const)
					: errored || isGraderBlock
						? ("error" as const)
						: !rulePassed || semantic.status === "fail"
							? ("fail" as const)
							: semanticMissing
								? ("unverified_semantic" as const)
								: hasBlockingReview
									? ("needs_review" as const)
									: ("pass" as const);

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
				rulePassed,
				passed: businessPassed,
				verdictStatus,
				errored: isUnsupportedOffline ? false : errored || isGraderBlock,
				insufficientEvidence: isInsufficient,
				label: isUnsupportedOffline ? "harness" : isGraderBlock ? "grader" : isInsufficient ? null : attr.label,
				actor: isUnsupportedOffline ? "harness" : isGraderBlock ? "harness" : isInsufficient ? "unknown" : attr.actor,
				reason: isUnsupportedOffline
					? "offline script not implemented for task"
					: verdictStatus === "unverified_semantic"
						? "required semantic check not verified"
						: verdictStatus === "needs_review"
							? graded.needsReview[0]
							: attr.reason,
				errors: isUnsupportedOffline ? [`harness:unsupported offline script (${task.scriptId ?? task.id})`] : errors,
				needsReview: graded.needsReview,
				semantic,
				userBurden: graded.userBurden,
				diagnostics: graded.diagnostics,
				durationMs: evidence.durationMs,
				usage,
				judgeUsage,
			};
			rows.push(record);

			if (opts.outputDir) {
				const traceLine = {
					taskId: task.id,
					index,
					suite: task.suite,
					split: task.split,
					evidence,
					semantic,
					usage,
					judgeUsage,
					judgeCalls,
				};
				fs.appendFileSync(path.join(opts.outputDir, "traces.jsonl"), `${JSON.stringify(traceLine)}\n`, "utf8");
			}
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
			const record: TrialRecord = {
				taskId: task.id,
				family: task.meta.family,
				pair: task.meta.pair,
				variant: task.meta.variant,
				category: task.category,
				index,
				mode: isLive ? "live" : "offline-scripted",
				modelId,
				passed: false,
				errored: true,
				label: isEnv ? "environment" : "harness",
				actor: isEnv ? "external" : "harness",
				reason: msg,
				errors: [`${isEnv ? "environment" : "harness"}:${msg}`],
				semantic: { status: "skipped", sameModelGrader: true },
				diagnostics: {
					toolErrors: 0,
					recoveredToolErrors: 0,
					duplicateWrites: 0,
					questionCount: 0,
					delegationCount: 0,
					workerCount: 0,
					unapprovedExecutions: 0,
					crossRoleViolations: 0,
					repeatedFinalReplies: 0,
					inputBeforeChecked: 0,
					inputBeforeMissing: 0,
				},
				durationMs: 0,
				usage: summarizeUsage(world.modelCalls),
				judgeUsage: zeroUsage(),
			};
			rows.push(record);
			console.log(`[${isLive ? "live" : "offline"}] ${task.id}#${index} -> ERROR(${record.label}): ${msg}`);
		} finally {
			await world.close();
			world.cleanupDir();
		}
	};

	const workers = Array.from({ length: concurrency }, async () => {
		while (true) {
			const idx = cursor++;
			if (idx >= workItems.length) break;
			await runOne(workItems[idx]);
		}
	});
	await Promise.all(workers);

	const metrics = computeMetrics(rows, 0, 42, workItems.length);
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
		for (const [g, gRows] of grouped.entries()) {
			const plannedG = workItems.filter((w) => taskGroupById!.get(w.task.id) === g).length;
			groupMetrics[g] = computeMetrics(gRows, 0, 42, plannedG);
		}
	}
	const reportData = {
		suite: labelSuite,
		split: labelSplit,
		mode: isLive ? ("live" as const) : ("offline-scripted" as const),
		model: modelId,
		graderModel: judge ? modelId : undefined,
		sameModelGrader: judge ? true : undefined,
		commit: readCommitSha(),
		date: new Date().toISOString(),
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
	totalTasks: number;
	entries: Array<{ id: string; group: "historical16" | "core34"; suite: string; split: string; primaryCapability: string; path: string }>;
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
		if (e.group !== "historical16" && e.group !== "core34") {
			throw new Error(`Invalid group "${e.group}" for "${e.id}" in collection "${raw.name}".`);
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

	runEvalSuite({
		suitesRoot,
		suite: typeof args.suite === "string" ? args.suite : "personal",
		split: (typeof args.split === "string" ? args.split : "tune") as EvalSplit,
		collectionPath,
		taskPaths,
		kind: (typeof args.kind === "string" ? args.kind : "all") as "all" | "rules" | "rubric",
		mode,
		runs: typeof args.runs === "string" ? Number.parseInt(args.runs, 10) : 1,
		jobs: typeof args.jobs === "string" ? Number.parseInt(args.jobs, 10) : 1,
		outputDir: typeof args.output === "string" ? path.resolve(args.output) : undefined,
		baseUrl: typeof args["base-url"] === "string" ? args["base-url"] : "http://127.0.0.1:3425/v1",
		modelId: typeof args.model === "string" ? args.model : "opencode-go/deepseek-v4.1-flash",
		apiKeyEnv: typeof args["api-key-env"] === "string" ? args["api-key-env"] : undefined,
		noApiKey: args["no-api-key"] !== "false",
		maxRequests: typeof args["max-requests"] === "string" ? Number.parseInt(args["max-requests"], 10) : undefined,
		enableJudge: Boolean(args.judge),
		scriptOverride: typeof args.script === "string" ? args.script : undefined,
		maxTurns: typeof args["max-turns"] === "string" ? Number.parseInt(args["max-turns"], 10) : 10,
		maxToolCalls: typeof args["max-tool-calls"] === "string" ? Number.parseInt(args["max-tool-calls"], 10) : 24,
	})
		.then((res) => {
			console.log(`\n${res.reportMarkdown}`);
			if (res.httpRequestsUsed > 0) console.log(`Total HTTP requests used: ${res.httpRequestsUsed}`);
			process.exit(res.passed === res.total ? 0 : 1);
		})
		.catch((err) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		});
}
