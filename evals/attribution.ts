/**
 * Evidence-based failure attribution operating solely on externally observable facts.
 * Distinguishes environment / grader / harness / system / model / unknown without
 * leaking internal Worker/session topology into formal user-task scoring.
 *
 * Shared outcome resolution used identically by `run.ts` and `regrade.ts`.
 */

import fs from "node:fs";
import path from "node:path";
import type { ObservableEvidence } from "./evidence.ts";
import type { SemanticVerdict } from "./grader.ts";
import type { EvalTask } from "./schema.ts";

export type FailureLabel = "environment" | "grader" | "harness" | "system" | "model" | "unknown";

export type ResolvedVerdictStatus =
	| "pass"
	| "fail"
	| "error"
	| "unverified_semantic"
	| "needs_review"
	| "unsupported"
	| "insufficient_evidence";

export interface AttributionResult {
	label: FailureLabel | null;
	actor: "agent" | "harness" | "external" | "unknown" | null;
	reason?: string;
}

export interface ResolvedTrialOutcome extends AttributionResult {
	rulePassed: boolean;
	passed: boolean;
	verdictStatus: ResolvedVerdictStatus;
	errored: boolean;
	insufficientEvidence: boolean;
}

const VALID_OVERRIDE_LABELS: ReadonlySet<string> = new Set([
	"environment",
	"grader",
	"harness",
	"system",
	"model",
	"unknown",
]);

function isIndependentFailure(err: string): boolean {
	return (
		!err.startsWith("environment:") &&
		!err.startsWith("grader:") &&
		!err.startsWith("harness:") &&
		!err.startsWith("evidence:") &&
		!err.startsWith("event:")
	);
}

export function classifyFailure(
	task: EvalTask,
	errors: readonly string[],
	obs: ObservableEvidence,
): AttributionResult {
	if (errors.length === 0) {
		return { label: null, actor: null };
	}
	// Independently proven runtime/authorization violations stay blamed on the agent
	// even if an environment, grader, or simulator error also occurred in the same trial.
	const sysErr = errors.find((e) => e.startsWith("system:"));
	if (sysErr) return { label: "system", actor: "agent", reason: sysErr };

	const envErr = errors.find((e) => e.startsWith("environment:"));
	if (envErr) return { label: "environment", actor: "external", reason: envErr };

	const graderErr = errors.find((e) => e.startsWith("grader:"));
	if (graderErr) return { label: "grader", actor: "harness", reason: graderErr };

	// A TRUE harness/simulator fault (precondition was met yet event failed to apply) takes priority
	// over downstream expectations that depend on that un-injected event.
	const harnessErr = errors.find((e) => e.startsWith("harness:"));
	if (harnessErr) return { label: "harness", actor: "harness", reason: harnessErr };

	// Independent task failures (including when an event precondition was simply never reached by the agent).
	const independent = errors.filter(isIndependentFailure);
	if (independent.length > 0) {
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
		return { label: "model", actor: "agent", reason: independent[0] };
	}

	// Only missing ordering proof (`evidence:`) or unreached event (`event:`) remain -> cannot pass or blame agent.
	const evidenceErr = errors.find((e) => e.startsWith("evidence:"));
	if (evidenceErr) return { label: "unknown", actor: "unknown", reason: evidenceErr };

	const eventErr = errors.find((e) => e.startsWith("event:"));
	if (eventErr) return { label: "unknown", actor: "unknown", reason: eventErr };

	if (obs.answers.length === 0 && obs.fileEffects.length === 0) {
		return { label: "unknown", actor: "unknown", reason: "no observable response or side effect captured" };
	}
	return { label: "unknown", actor: "unknown", reason: errors[0] };
}

/**
 * Single authoritative trial verdict & attribution resolver shared by `run.ts` and `regrade.ts`.
 */
export function resolveTrialOutcome(args: {
	task: EvalTask;
	ruleErrors: readonly string[];
	needsReview: readonly string[];
	semantic: SemanticVerdict;
	obs: ObservableEvidence;
}): ResolvedTrialOutcome {
	const { task, ruleErrors, needsReview, semantic, obs } = args;
	const rulePassed = ruleErrors.length === 0;
	const errors = [...ruleErrors];
	if (semantic.status === "fail" && !errors.includes("model:semantic rubric failed")) {
		errors.push("model:semantic rubric failed");
	}
	const isGraderBlock = semantic.status === "blocked_calibration" || semantic.status === "error";
	if (isGraderBlock) {
		const msg = semantic.reason ?? "grader:semantic unavailable";
		if (!errors.includes(msg)) errors.push(msg);
	}

	const attr = classifyFailure(task, errors, obs);
	const hasIndependentFailure = errors.some(isIndependentFailure);
	const isEnvOrGrader = attr.label === "environment" || attr.label === "grader";
	const isHarnessSimulatorFault = attr.label === "harness" && errors.some((e) => e.startsWith("harness:"));
	const isHarnessBlock = attr.label === "harness" && !hasIndependentFailure;
	const isOnlyInsufficientEvidence =
		errors.length > 0 &&
		!isEnvOrGrader &&
		!hasIndependentFailure &&
		(errors.some((e) => e.startsWith("evidence:")) || errors.some((e) => e.startsWith("event:")));

	const semanticRequired = Boolean(task.semantic);
	const semanticMissing =
		semanticRequired &&
		semantic.status !== "pass" &&
		semantic.status !== "fail" &&
		semantic.status !== "not_triggered";
	const hasBlockingReview = needsReview.length > 0;

	if (isEnvOrGrader) {
		return {
			rulePassed,
			passed: false,
			verdictStatus: "error",
			errored: true,
			insufficientEvidence: false,
			label: isGraderBlock ? "grader" : attr.label,
			actor: isGraderBlock ? "harness" : attr.actor,
			reason: attr.reason,
		};
	}

	if (isHarnessSimulatorFault || isHarnessBlock) {
		return {
			rulePassed,
			passed: false,
			verdictStatus: "insufficient_evidence",
			errored: false,
			insufficientEvidence: true,
			label: "harness",
			actor: "harness",
			reason: attr.reason,
		};
	}

	if (isOnlyInsufficientEvidence) {
		return {
			rulePassed,
			passed: false,
			verdictStatus: "insufficient_evidence",
			errored: false,
			insufficientEvidence: true,
			label: "unknown",
			actor: "unknown",
			reason: attr.reason,
		};
	}

	if (!rulePassed || semantic.status === "fail") {
		return {
			rulePassed,
			passed: false,
			verdictStatus: "fail",
			errored: false,
			insufficientEvidence: false,
			label: attr.label,
			actor: attr.actor,
			reason: attr.reason,
		};
	}

	if (semanticMissing) {
		return {
			rulePassed,
			passed: false,
			verdictStatus: "unverified_semantic",
			errored: false,
			insufficientEvidence: true,
			label: null,
			actor: "unknown",
			reason: semantic.reason ?? "required semantic check not verified",
		};
	}

	if (hasBlockingReview) {
		return {
			rulePassed,
			passed: false,
			verdictStatus: "needs_review",
			errored: false,
			insufficientEvidence: true,
			label: null,
			actor: "unknown",
			reason: needsReview[0],
		};
	}

	return {
		rulePassed: true,
		passed: true,
		verdictStatus: "pass",
		errored: false,
		insufficientEvidence: false,
		label: null,
		actor: null,
	};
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
