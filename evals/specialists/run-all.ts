/**
 * Unified runner for all 5 specialist experiments.
 * Saves JSON + Markdown report to `--output` (refusing to overwrite non-empty directory).
 */

import fs from "node:fs";
import path from "node:path";
import { type SpecialistReport, runContextFactsSpecialist } from "./context-facts.ts";
import { runDelegationSteerSpecialist } from "./delegation-steer.ts";
import { runEfficiencyPtcHandoffSpecialist } from "./efficiency-ptc-handoff.ts";
import { runFaultsApprovalSpecialist } from "./faults-approval.ts";
import { runHostMechanismsSpecialist } from "./host-mechanisms.ts";
import { runMemoryCrossSpecialist } from "./memory-cross.ts";
import { runSchedulerQuietSpecialist } from "./scheduler-quiet.ts";

const RUNNERS: Record<string, () => Promise<SpecialistReport>> = {
	"context-facts": runContextFactsSpecialist,
	"delegation-steer": runDelegationSteerSpecialist,
	"efficiency-ptc-handoff": runEfficiencyPtcHandoffSpecialist,
	"faults-approval": runFaultsApprovalSpecialist,
	"host-mechanisms": runHostMechanismsSpecialist,
	"memory-cross": runMemoryCrossSpecialist,
	"scheduler-quiet": runSchedulerQuietSpecialist,
};

export async function runSpecialists(only?: string[], outputDir?: string): Promise<SpecialistReport[]> {
	const names = only && only.length > 0 ? only : Object.keys(RUNNERS);
	if (outputDir && fs.existsSync(outputDir) && fs.readdirSync(outputDir).length > 0) {
		throw new Error(`Refusing to overwrite non-empty output directory: ${outputDir}`);
	}
	const reports: SpecialistReport[] = [];
	for (const name of names) {
		const fn = RUNNERS[name];
		if (!fn) throw new Error(`Unknown specialist "${name}". Available: ${Object.keys(RUNNERS).join(", ")}`);
		const r = await fn();
		reports.push(r);
		console.log(`[specialist] ${r.id}: ${r.passed}/${r.total} (${r.durationMs}ms)`);
		for (const c of r.cases) {
			if (!c.passed) console.log(`  FAIL ${c.name}: ${c.detail}`);
		}
	}

	if (outputDir) {
		fs.mkdirSync(outputDir, { recursive: true });
		fs.writeFileSync(path.join(outputDir, "specialists.json"), JSON.stringify(reports, null, 2), "utf8");
		const lines = [
			"# 专项实验汇总",
			"",
			"> 注：专项实验直接调用真实产品模块（offline/loopback），用于验证机制不变量与参数门控边界，**不计入真实模型自主得分**，也不等价于端到端真实业务整条验收。",
			"",
		];
		for (const r of reports) {
			lines.push(`## ${r.title} (\`${r.id}\`) — ${r.passed}/${r.total}`, "", `- 范围：${r.scope}`, `- 耗时：${r.durationMs} ms`, "", "| 用例 | 结果 | 详情 |", "|---|---|---|");
			for (const c of r.cases) {
				lines.push(`| ${c.name} | ${c.passed ? "PASS" : "FAIL"} | ${c.detail.replace(/\|/g, "/")} |`);
			}
			lines.push("");
		}
		fs.writeFileSync(path.join(outputDir, "specialists.md"), `${lines.join("\n")}\n`, "utf8");
	}
	return reports;
}

function isMain(): boolean {
	const argv1 = process.argv[1];
	return Boolean(argv1 && path.resolve(argv1) === path.resolve(import.meta.filename));
}

if (isMain()) {
	const argv = process.argv.slice(2);
	let only: string[] | undefined;
	let output: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--only" && argv[i + 1]) only = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
		else if (argv[i] === "--output" && argv[i + 1]) output = path.resolve(argv[++i]);
	}
	runSpecialists(only, output)
		.then((reports) => {
			const totalPass = reports.reduce((s, r) => s + r.passed, 0);
			const totalCases = reports.reduce((s, r) => s + r.total, 0);
			console.log(`\nSpecialists total: ${totalPass}/${totalCases}`);
			process.exit(totalPass === totalCases ? 0 : 1);
		})
		.catch((err) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		});
}
