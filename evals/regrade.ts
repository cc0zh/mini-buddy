/**
 * Offline re-grader: re-evaluates rule checks, failure attribution, and metrics
 * from a saved `traces.jsonl` file without invoking any model or overwriting original results.
 */

import fs from "node:fs";
import path from "node:path";
import { classifyFailure } from "./attribution.ts";
import type { TrialEvidence } from "./evidence.ts";
import { gradeRules } from "./grade.ts";
import { computeMetrics, renderMarkdownReport, type TrialRecord, zeroUsage } from "./metrics.ts";
import { loadSuiteSplit, loadTaskFile } from "./schema.ts";

export interface SavedTraceLine {
	taskId: string;
	index: number;
	suite: string;
	split: "tune" | "test" | "heldout";
	evidence: TrialEvidence;
	semantic?: TrialRecord["semantic"];
	usage?: TrialRecord["usage"];
	judgeUsage?: TrialRecord["judgeUsage"];
}

export function regradeFromTraces(opts: {
	tracesPath: string;
	suitesRoot: string;
	taskPath?: string;
	outputDir: string;
	commit?: string;
}): { passed: number; total: number; outputDir: string } {
	if (fs.existsSync(opts.outputDir) && fs.readdirSync(opts.outputDir).length > 0) {
		throw new Error(`Refusing to overwrite non-empty output directory: ${opts.outputDir}`);
	}
	const rawLines = fs
		.readFileSync(opts.tracesPath, "utf8")
		.split(/\r?\n/)
		.filter((l) => l.trim().length > 0);
	if (rawLines.length === 0) throw new Error(`No traces found in ${opts.tracesPath}`);

	const traces = rawLines.map((l) => JSON.parse(l) as SavedTraceLine);
	const taskMap = new Map<string, ReturnType<typeof loadTaskFile>>();
	if (opts.taskPath) {
		const t = loadTaskFile(opts.taskPath);
		taskMap.set(t.id, t);
	} else {
		for (const tr of traces) {
			if (!taskMap.has(tr.taskId)) {
				const loaded = loadSuiteSplit(opts.suitesRoot, tr.suite, tr.split);
				for (const t of loaded) taskMap.set(t.id, t);
			}
		}
	}

	const rows: TrialRecord[] = [];
	for (const tr of traces) {
		const task = taskMap.get(tr.taskId);
		if (!task) throw new Error(`Task "${tr.taskId}" not found for regrade.`);
		const graded = gradeRules(task, tr.evidence);
		const semantic = tr.semantic ?? { status: task.semantic ? "skipped" : "skipped", sameModelGrader: false };
		const errors = [...graded.errors];
		if (semantic.status === "fail") errors.push("model:semantic rubric failed");
		if (semantic.status === "blocked_calibration" || semantic.status === "error") {
			errors.push(semantic.reason ?? "grader:semantic unavailable");
		}
		const attr = classifyFailure(task, errors, tr.evidence);
		const errored = attr.label === "environment" || attr.label === "grader";
		rows.push({
			taskId: task.id,
			family: task.meta.family,
			pair: task.meta.pair,
			variant: task.meta.variant,
			category: task.category,
			index: tr.index,
			mode: tr.evidence.mode,
			modelId: tr.evidence.modelId,
			passed: errors.length === 0,
			errored,
			label: attr.label,
			actor: attr.actor,
			reason: attr.reason,
			errors,
			semantic,
			diagnostics: graded.diagnostics,
			durationMs: tr.evidence.durationMs,
			usage: tr.usage ?? zeroUsage(),
			judgeUsage: tr.judgeUsage ?? zeroUsage(),
		});
	}

	const metrics = computeMetrics(rows);
	fs.mkdirSync(opts.outputDir, { recursive: true });
	const reportData = {
		suite: traces[0].suite,
		split: traces[0].split,
		mode: rows[0].mode,
		model: rows[0].modelId,
		commit: opts.commit ?? "regrade",
		date: new Date().toISOString(),
		skipped: [],
		unverified: taskMap.size > 0 && rows.some((r) => r.semantic.status === "skipped" && taskMap.get(r.taskId)?.semantic)
			? ["离线重判未重新调用语义裁判"]
			: [],
		metrics,
		runs: rows,
	};
	fs.writeFileSync(path.join(opts.outputDir, "result.json"), JSON.stringify(reportData, null, 2), "utf8");
	fs.writeFileSync(path.join(opts.outputDir, "report.md"), renderMarkdownReport(reportData), "utf8");
	return { passed: metrics.passedTrials, total: metrics.totalTrials, outputDir: opts.outputDir };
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
		console.error("Usage: node evals/regrade.ts --traces <traces.jsonl> --output <empty-dir> [--task <file.yaml>]");
		process.exit(1);
	}
	const res = regradeFromTraces({
		tracesPath: path.resolve(args.traces),
		suitesRoot: path.join(import.meta.dirname, "suites"),
		taskPath: args.task ? path.resolve(args.task) : undefined,
		outputDir: path.resolve(args.output),
	});
	console.log(`Regraded ${res.passed}/${res.total} -> ${res.outputDir}`);
}
