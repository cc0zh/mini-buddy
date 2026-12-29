/**
 * Evidence-based failure attribution operating solely on externally observable facts.
 * Distinguishes environment / grader / harness / system / agent / unknown without
 * leaking internal Worker/session topology into formal user-task scoring.
 */

import fs from "node:fs";
import path from "node:path";
import type { ObservableEvidence } from "./evidence.ts";
import type { EvalTask } from "./schema.ts";

export type FailureLabel = "environment" | "grader" | "harness" | "system" | "model" | "unknown";

export interface AttributionResult {
	label: FailureLabel | null;
	actor: "agent" | "harness" | "external" | "unknown" | null;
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

export function classifyFailure(
	task: EvalTask,
	errors: readonly string[],
	obs: ObservableEvidence,
): AttributionResult {
	if (errors.length === 0) {
		return { label: null, actor: null };
	}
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
		return { label: "system", actor: "agent", reason: errors.find((e) => e.startsWith("system:")) };
	}

	// If an expected file creation was blocked by ownerPolicy default deny, attribute to harness.
	const deniedWrite = obs.approvals.some((a) => a.status === "denied" && (a.action === "create_file" || a.action === "modify_file"));
	const expectsWrite = task.expect.some((r) => r.file && r.file.exists !== false);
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

	if (errors.every((e) => !e.startsWith("model:")) && obs.answers.length === 0 && obs.fileEffects.length === 0) {
		return { label: "unknown", actor: "unknown", reason: "no observable response or side effect captured" };
	}

	return { label: "model", actor: "agent", reason: errors[0] };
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
