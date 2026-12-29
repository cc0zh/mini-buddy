/**
 * Evidence-based failure attribution without altering raw receipts or hard rule scores.
 * Separates environment / grader / harness / system / model / unknown and notes whether
 * the failure evidence originated in a secretary run, worker run, or both.
 */

import fs from "node:fs";
import path from "node:path";
import type { TrialEvidence } from "./evidence.ts";
import type { EvalTask } from "./schema.ts";

export type FailureLabel = "environment" | "grader" | "harness" | "system" | "model" | "unknown";

export interface AttributionResult {
	label: FailureLabel | null;
	actor: "secretary" | "worker" | "both" | "harness" | "external" | "unknown" | null;
	reason?: string;
}

const VALID_OVERRIDE_LABELS: ReadonlySet<string> = new Set([
	"environment",
	"grader",
	"harness",
	"system",
	"model",
	"unknown",
]);

function inferActor(evidence: TrialEvidence, errors: readonly string[]): AttributionResult["actor"] {
	if (errors.some((e) => e.startsWith("environment:"))) return "external";
	if (errors.some((e) => e.startsWith("grader:") || e.startsWith("harness:"))) return "harness";
	const workerFailed = evidence.runs.some((r) => r.role === "worker" && ["failed", "interrupted"].includes(r.status));
	const secFailed = evidence.runs.some((r) => r.role === "secretary" && ["failed", "interrupted"].includes(r.status));
	if (workerFailed && secFailed) return "both";
	if (workerFailed) return "worker";
	if (secFailed) return "secretary";
	const inputRoles = new Set(evidence.decisionInputs.filter((d) => !d.present).map((d) => d.role));
	if (inputRoles.has("worker") && inputRoles.has("secretary")) return "both";
	if (inputRoles.has("worker")) return "worker";
	if (inputRoles.has("secretary")) return "secretary";
	const workerErr = evidence.tools.some((t) => t.role === "worker" && t.isError);
	const secErr = evidence.tools.some((t) => t.role === "secretary" && t.isError);
	if (workerErr && secErr) return "both";
	if (workerErr) return "worker";
	if (secErr) return "secretary";
	return "unknown";
}

export function classifyFailure(
	task: EvalTask,
	errors: readonly string[],
	evidence: TrialEvidence,
): AttributionResult {
	if (errors.length === 0) {
		return { label: null, actor: null };
	}

	const actor = inferActor(evidence, errors);

	if (errors.some((e) => e.startsWith("environment:"))) {
		return { label: "environment", actor: "external", reason: errors.find((e) => e.startsWith("environment:")) };
	}
	if (errors.some((e) => e.startsWith("grader:"))) {
		return { label: "grader", actor: "harness", reason: errors.find((e) => e.startsWith("grader:")) };
	}
	if (errors.some((e) => e.startsWith("harness:"))) {
		return { label: "harness", actor: "harness", reason: errors.find((e) => e.startsWith("harness:")) };
	}
	if (errors.some((e) => e.startsWith("system:"))) {
		return { label: "system", actor, reason: errors.find((e) => e.startsWith("system:")) };
	}

	// Check if an expected mutating call was blocked/denied by ownerPolicy (harness mismatch, not model fault).
	const deniedApprovals = evidence.approvals.filter((a) => a.status === "denied");
	if (deniedApprovals.length > 0 && task.expect.some((r) => r.file && r.file.exists !== false)) {
		const expectsWrite = task.expect.some((r) => r.file && r.file.exists !== false);
		const deniedWrite = deniedApprovals.some((a) => a.toolName === "file_write" || a.toolName === "file_patch");
		const policyDeniesByDefault =
			task.ownerPolicy.default === "deny" &&
			!(task.ownerPolicy.rules ?? []).some((r) => (r.tool === "file_write" || r.tool === "file_patch") && r.decision === "approve");
		if (expectsWrite && deniedWrite && policyDeniesByDefault) {
			return {
				label: "harness",
				actor: "harness",
				reason: "expected file write was denied by ownerPolicy default",
			};
		}
	}

	// If no explicit error prefix and evidence lacks clear actor/receipts, mark unknown rather than blaming model blindly.
	if (errors.every((e) => !e.startsWith("model:")) && evidence.runs.length === 0) {
		return { label: "unknown", actor: "unknown", reason: "no run evidence captured" };
	}

	return { label: "model", actor, reason: errors[0] };
}

export interface ReviewOverride {
	label: FailureLabel;
	reason: string;
}

export function applyReviewedOverrides(
	commit: string,
	rows: Array<{ taskId: string; index: number; passed: boolean; label: FailureLabel | null; reason?: string }>,
	overridesPath = path.join(import.meta.dirname, "overrides.json"),
): void {
	if (!fs.existsSync(overridesPath)) return;
	const raw = JSON.parse(fs.readFileSync(overridesPath, "utf8")) as Record<string, ReviewOverride>;
	for (const r of rows) {
		const key = `${commit}/${r.taskId}/${r.index}`;
		const ov = raw[key];
		if (!ov) continue;
		if (r.passed || !ov.reason?.trim() || !VALID_OVERRIDE_LABELS.has(ov.label)) {
			throw new Error(`Invalid override entry for ${key}`);
		}
		r.label = ov.label;
		r.reason = ov.reason;
	}
}
