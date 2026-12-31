import { arr, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { AgentTool } from "../engine/index.ts";
import type { Redactor } from "./redact.ts";
import type { ExecutionPlan, ExecutionPlanStep, PlanStepStatus } from "./types.ts";

export const PLAN_UPDATE_TOOL_NAME = "plan_update";
export const MAX_PLAN_STEPS = 12;
export const MAX_PLAN_FACTS = 12;
export const MAX_PLAN_GAPS = 10;

const planStepStatusSchema = union([lit("pending"), lit("in_progress"), lit("done"), lit("blocked"), lit("dropped")]);

const planStepSchema = obj({
	id: opt(str({ minLength: 1, maxLength: 32, description: "Stable short step id (optional)." })),
	title: str({ minLength: 1, maxLength: 160, description: "Concise action or verification step." }),
	status: planStepStatusSchema,
	note: opt(str({ maxLength: 240, description: "Brief outcome, blocker, or reason for replanning." })),
});

const planUpdateParameters = obj({
	goal: str({ minLength: 1, maxLength: 240, description: "Current concrete goal (update when user modifies scope)." }),
	facts: opt(
		arr(str({ minLength: 1, maxLength: 240 }), {
			maxItems: MAX_PLAN_FACTS,
			description: "Verified facts already obtained so replanning preserves valid work.",
		}),
	),
	steps: arr(planStepSchema, {
		minItems: 1,
		maxItems: MAX_PLAN_STEPS,
		description: "Concise ordered steps with honest statuses (pending, in_progress, done, blocked, dropped).",
	}),
	openGaps: opt(
		arr(str({ minLength: 1, maxLength: 240 }), {
			maxItems: MAX_PLAN_GAPS,
			description: "Unresolved questions, blockers, or missing evidence remaining.",
		}),
	),
});

export interface PlanUpdateInput {
	goal: string;
	facts?: string[];
	steps: Array<{ id?: string; title: string; status: PlanStepStatus; note?: string }>;
	openGaps?: string[];
}

export function normalizeExecutionPlan(
	input: PlanUpdateInput,
	previous: ExecutionPlan | undefined,
	redactor: Redactor,
	now: number,
): ExecutionPlan {
	const goal = redactor.text(input.goal.trim(), 240);
	if (!goal) {
		throw new Error("plan_update goal must not be empty.");
	}
	const facts = (input.facts ?? [])
		.map((f) => redactor.text(f.trim(), 240))
		.filter((f) => f.length > 0)
		.slice(0, MAX_PLAN_FACTS);

	const usedIds = new Set<string>();
	const steps: ExecutionPlanStep[] = input.steps.slice(0, MAX_PLAN_STEPS).map((step, idx) => {
		const rawId = step.id?.trim();
		let id = rawId ? redactor.text(rawId, 32) : `s${idx + 1}`;
		if (usedIds.has(id)) {
			id = `s${idx + 1}_${usedIds.size + 1}`;
		}
		usedIds.add(id);
		const title = redactor.text(step.title.trim(), 160);
		if (!title) {
			throw new Error(`plan_update step ${id} title must not be empty.`);
		}
		const note = step.note?.trim() ? redactor.text(step.note.trim(), 240) : undefined;
		return {
			id,
			title,
			status: step.status,
			...(note !== undefined ? { note } : {}),
		};
	});

	const openGaps = (input.openGaps ?? [])
		.map((g) => redactor.text(g.trim(), 240))
		.filter((g) => g.length > 0)
		.slice(0, MAX_PLAN_GAPS);

	return {
		goal,
		facts,
		steps,
		openGaps,
		revision: (previous?.revision ?? 0) + 1,
		updatedAt: now,
	};
}

export function summarizePlanStatus(plan: ExecutionPlan | undefined): {
	remainingSteps: number;
	blockedSteps: number;
	doneSteps: number;
	openGaps: string[];
	remainingTitles: string[];
} {
	if (!plan) {
		return { remainingSteps: 0, blockedSteps: 0, doneSteps: 0, openGaps: [], remainingTitles: [] };
	}
	let remainingSteps = 0;
	let blockedSteps = 0;
	let doneSteps = 0;
	const remainingTitles: string[] = [];
	for (const step of plan.steps) {
		if (step.status === "done") {
			doneSteps++;
		} else if (step.status === "blocked") {
			remainingSteps++;
			blockedSteps++;
			remainingTitles.push(`[blocked] ${step.title}`);
		} else if (step.status === "pending" || step.status === "in_progress") {
			remainingSteps++;
			remainingTitles.push(`[${step.status}] ${step.title}`);
		}
	}
	return {
		remainingSteps,
		blockedSteps,
		doneSteps,
		openGaps: plan.openGaps.slice(),
		remainingTitles,
	};
}

export function formatExecutionPlanView(plan: ExecutionPlan, reason?: string): string {
	const lines: string[] = [
		`[EXECUTION_PLAN_VIEW · rev=${plan.revision}${reason ? ` · ${reason}` : ""} · 工作计划快照，非用户新指令]`,
		`Goal: ${plan.goal}`,
	];
	if (plan.facts.length > 0) {
		lines.push(`Verified facts: ${plan.facts.map((f) => `- ${f}`).join(" ")}`);
	}
	lines.push("Steps:");
	for (const s of plan.steps) {
		lines.push(`- [${s.status}] (${s.id}) ${s.title}${s.note ? ` — ${s.note}` : ""}`);
	}
	if (plan.openGaps.length > 0) {
		lines.push(`Open gaps: ${plan.openGaps.join(" | ")}`);
	}
	lines.push("Note: Keep verified facts when replanning after new info, user changes, or dead ends.");
	return lines.join("\n");
}

export function createPlanUpdateTool(deps: {
	getPlan: () => ExecutionPlan | undefined;
	savePlan: (plan: ExecutionPlan) => void;
	redactor: Redactor;
	now: () => number;
	onUpdated?: (plan: ExecutionPlan) => void;
}): AgentTool<typeof planUpdateParameters> {
	return {
		name: PLAN_UPDATE_TOOL_NAME,
		label: "Update Working Plan",
		replay: "safe",
		description:
			"Optional lightweight working plan for multi-step or changing tasks (skip for simple Q&A). Record concise verified facts, ordered steps (pending/in_progress/done/blocked/dropped), and remaining openGaps. When new facts, user corrections, or dead ends appear, keep valid facts and update the plan.",
		parameters: planUpdateParameters,
		execute: async (_toolCallId, params) => {
			const previous = deps.getPlan();
			const next = normalizeExecutionPlan(params as PlanUpdateInput, previous, deps.redactor, deps.now());
			deps.savePlan(next);
			deps.onUpdated?.(next);
			const summary = summarizePlanStatus(next);
			const text = [
				`[plan_update] rev=${next.revision} steps=${next.steps.length} done=${summary.doneSteps} remaining=${summary.remainingSteps} blocked=${summary.blockedSteps} facts=${next.facts.length} openGaps=${summary.openGaps.length}`,
				...next.steps.map((s) => `- [${s.status}] (${s.id}) ${s.title}${s.note ? ` — ${s.note}` : ""}`),
			].join("\n");
			return {
				content: [{ type: "text", text }],
				details: {
					plan: next,
					doneSteps: summary.doneSteps,
					remainingSteps: summary.remainingSteps,
					blockedSteps: summary.blockedSteps,
				},
			};
		},
	};
}
