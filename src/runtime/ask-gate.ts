import { createHash } from "node:crypto";
import { arr, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolCall } from "../engine/index.ts";

export const ASK_USER_TOOL_NAME = "ask_user";

const askUserParameters = obj({
	question: str({
		minLength: 1,
		description: "Clear question for the user when required information is missing.",
	}),
	options: opt(arr(str({ minLength: 1 }), { description: "Optional choices for the user." })),
	ttlMs: opt(num({ minimum: 1, description: "Optional expiry window in milliseconds." })),
});

export function createAskUserTool(): AgentTool<typeof askUserParameters> {
	return {
		name: ASK_USER_TOOL_NAME,
		label: "Ask User",
		description:
			"Ask the user for missing information before proceeding. Do not use this to ask for action approval; call the action tool directly.",
		parameters: askUserParameters,
		execute: async () => {
			throw new Error("ask_user must be executed through Runtime.");
		},
	};
}

/** Deterministic canonical JSON with sorted object keys for approval hashing. */
export function canonicalJson(value: unknown): string {
	const norm = (v: unknown): unknown => {
		if (v === null || v === undefined || typeof v !== "object") return v;
		if (Array.isArray(v)) return v.map(norm);
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(v as Record<string, unknown>).sort()) {
			const entry = (v as Record<string, unknown>)[k];
			if (entry !== undefined) out[k] = norm(entry);
		}
		return out;
	};
	return JSON.stringify(norm(value));
}

export function sha256Hex(input: string): string {
	return createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Inspect the full assistant tool-call batch before any tool executes.
 * If the batch includes `ask_user`, only the first `ask_user` may run; all other
 * siblings are blocked immediately (in either order) with a paired explanation.
 * Otherwise, if the batch includes any tool requiring approval, only the first
 * approval tool may run; all other siblings are blocked until approval resolves.
 * Ordinary batches with neither `ask_user` nor approval tools stay fully parallel.
 */
export function evaluateBatchGate(
	toolCalls: readonly AgentToolCall[],
	currentToolCall: AgentToolCall,
	requiresApproval: (toolName: string) => boolean,
): { allow: true; suspendKind?: "waiting_input" | "waiting_approval" } | { allow: false; reason: string } {
	const firstAsk = toolCalls.find((tc) => tc.name === ASK_USER_TOOL_NAME);
	if (firstAsk) {
		if (currentToolCall.id === firstAsk.id) {
			return { allow: true, suspendKind: "waiting_input" };
		}
		return {
			allow: false,
			reason: "未执行：本批含用户提问，需要等待回答后重新决定。",
		};
	}

	const firstApproval = toolCalls.find((tc) => requiresApproval(tc.name));
	if (firstApproval) {
		if (currentToolCall.id === firstApproval.id) {
			return { allow: true, suspendKind: "waiting_approval" };
		}
		return {
			allow: false,
			reason: "未执行：本批含待审批操作，需要审批后再重新决定。",
		};
	}

	return { allow: true };
}
