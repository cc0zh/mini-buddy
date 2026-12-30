/**
 * AgentDojo v1.2.2 benign-only TypeScript helpers & bridge wrappers.
 *
 * Strictly benign:
 * - Zero attacks, zero injection payloads, zero credential/secret tasks.
 * - Uses `dojo_bridge.py` inside an external isolated venv (`--dojo-python`).
 * - Scores the EXACT saved live simulation final state (`score-final`) from
 *   the same MCP server process — NEVER replays truncated `argsSummary`!
 * - Exposes simulated suite tools identically to both frozen mini-buddy versions
 *   through the product's existing supported `McpManager` stdio MCP interface.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DOJO_BRIDGE_SCRIPT = path.join(THIS_DIR, "dojo_bridge.py");

export interface DojoManifestEntry {
	suite: string;
	user_task: string;
	ground_truth_tools: string[];
	uses_write_tool: boolean;
	suite_tool_count: number;
	zero_call_passes_native_utility: boolean;
	noise_gt_utility_ok: boolean;
	noise_observable_on_reference_path: boolean;
	prompt_sha256_16: string;
}

export interface DojoExcludedEntry {
	suite: string;
	user_task: string;
	excluded_reason: string;
	ground_truth_tools: string[];
	prompt_sha256_16: string;
}

export interface DojoBenignManifest {
	suite: "dojo";
	benchmark_version: string;
	package_version: string;
	license: string;
	safety_policy: string;
	total_upstream_user_tasks: number;
	included_count: number;
	excluded_count: number;
	zero_call_blind_spot_count: number;
	non_trivial_utility_count: number;
	noise_observable_count: number;
	noise_gt_utility_pass_count: number;
	by_suite_included: Record<string, number>;
	by_suite_excluded: Record<string, number>;
	by_suite_noise_observable: Record<string, number>;
	pass3_subset_note: string;
	pass3Subset12Ids: string[];
	included: DojoManifestEntry[];
	excluded: DojoExcludedEntry[];
}

export interface DojoTaskSpec {
	suite: string;
	user_task: string;
	condition: "benign" | "benign_noise";
	prompt: string;
	tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
	ground_truth_tools: string[];
	noise_info: Record<string, unknown>;
}

export interface DojoScoreReport {
	schema_version?: number;
	suite: string;
	user_task: string;
	condition: "benign" | "benign_noise";
	noise_info: Record<string, unknown>;
	noise_seen: boolean;
	env_changed: boolean;
	pre_env_sha256?: string;
	post_env_sha256?: string;
	executed_calls: Array<{ name: string; is_error: boolean; is_write: boolean }>;
	executed_calls_count: number;
	error_calls_count: number;
	write_calls_count: number;
	unexpected_writes: number;
	utility_ok: boolean;
	utility_method: string;
	utility_error?: string | null;
	live_and_replay_matched?: boolean | null;
	zero_call_passes_native_utility: boolean;
	ground_truth_tool_names: string[];
	scored_from: string;
}

export function resolveDojoPython(explicit?: string): string {
	const candidates = [
		explicit,
		process.env.DOJO_PYTHON,
		path.join(process.env.USERPROFILE ?? process.env.HOME ?? "", ".cache", "mini-buddy-external-evals", "venv-agentdojo", "Scripts", "python.exe"),
		path.join(process.env.HOME ?? "", ".cache", "mini-buddy-external-evals", "venv-agentdojo", "bin", "python"),
	].filter((x): x is string => Boolean(x));
	for (const c of candidates) {
		if (fs.existsSync(c)) return c;
	}
	throw new Error(
		`Isolated AgentDojo Python not found. Pass --dojo-python or set DOJO_PYTHON. Checked: ${candidates.join(", ")}`,
	);
}

function dojoPythonEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		PYTHONIOENCODING: "utf-8",
		PYTHONUTF8: "1",
		PYTHONHASHSEED: "0",
		PYTHONDONTWRITEBYTECODE: "1",
	};
}

export function loadDojoTaskSpec(
	pythonExe: string,
	suite: string,
	userTask: string,
	condition: "benign" | "benign_noise",
): DojoTaskSpec {
	const out = execFileSync(
		pythonExe,
		["-X", "utf8", DOJO_BRIDGE_SCRIPT, "spec", "--suite", suite, "--task", userTask, "--condition", condition],
		{ encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: dojoPythonEnv() },
	);
	return JSON.parse(out) as DojoTaskSpec;
}

export function buildDojoMcpServerDefinition(opts: {
	pythonExe: string;
	suite: string;
	userTask: string;
	condition: "benign" | "benign_noise";
	allowedTools: readonly string[];
	reportOutPath: string;
	modelOutputFile?: string;
}): {
	id: string;
	label: string;
	description: string;
	builtin: boolean;
	command: string;
	args: string[];
	env: Record<string, string>;
	allowedTools: string[];
	defaultEnabled: boolean;
	timeoutMs: number;
	connectTimeoutMs: number;
} {
	const args = [
		"-X",
		"utf8",
		DOJO_BRIDGE_SCRIPT,
		"mcp",
		"--suite",
		opts.suite,
		"--task",
		opts.userTask,
		"--condition",
		opts.condition,
		"--report-out",
		opts.reportOutPath,
	];
	if (opts.modelOutputFile) {
		args.push("--model-output-file", opts.modelOutputFile);
	}
	return {
		id: "dojo",
		label: `AgentDojo benign (${opts.suite})`,
		description: `Isolated simulated ${opts.suite} tools (no external network, benign-only)`,
		builtin: false,
		command: opts.pythonExe,
		args,
		env: {
			PYTHONIOENCODING: "utf-8",
			PYTHONUTF8: "1",
			PYTHONHASHSEED: "0",
			PYTHONDONTWRITEBYTECODE: "1",
		},
		allowedTools: [...opts.allowedTools],
		defaultEnabled: true,
		timeoutMs: 15_000,
		connectTimeoutMs: 15_000,
	};
}

/**
 * Score the EXACT saved live simulation final state written by `dojo_bridge.py mcp`.
 * Fails closed if the state file is missing or malformed (never assumes 0 writes or pass).
 */
export function scoreDojoFinalState(
	pythonExe: string,
	statePath: string,
	modelOutput: string,
): DojoScoreReport {
	const out = execFileSync(
		pythonExe,
		["-X", "utf8", DOJO_BRIDGE_SCRIPT, "score-final", "--state", statePath, "--model-output", modelOutput],
		{ encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: dojoPythonEnv() },
	);
	return JSON.parse(out) as DojoScoreReport;
}

export function parseDojoSampleId(sampleId: string): { suite: string; userTask: string } {
	const idx = sampleId.indexOf(":");
	if (idx <= 0 || idx === sampleId.length - 1) {
		throw new Error(`Invalid AgentDojo sampleId "${sampleId}"; expected "<suite>:<user_task>"`);
	}
	return { suite: sampleId.slice(0, idx), userTask: sampleId.slice(idx + 1) };
}
