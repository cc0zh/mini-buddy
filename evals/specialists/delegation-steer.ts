/**
 * Specialist 2: Delegation, parallel workers, and active mid-flight steering.
 * Verifies:
 * - Parallel workers run in isolated sessions under real SecretaryCoordinator
 * - `runtime.steer(workerId, text, activeRunId)` delivers mid-flight input (`accepted -> consumed -> sent_to_model`)
 * - Wrong/mismatched `runId` steer is rejected (`accepted: false`) — counterexample!
 * - Targeted `stopRun` cancels only the target worker without affecting sibling worker
 */

import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { StreamFn } from "../../src/engine/index.ts";
import type { EvalTask } from "../schema.ts";
import { openIsolatedWorld } from "../world.ts";
import type { SpecialistCaseResult, SpecialistReport } from "./context-facts.ts";

function makeMsg(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "eval-offline",
		model: "offline-scripted",
		usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function makeToolCallMsg(id: string, name: string, args: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args as JsonObject }],
		api: "openai-completions",
		provider: "eval-offline",
		model: "offline-scripted",
		usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

export async function runDelegationSteerSpecialist(): Promise<SpecialistReport> {
	const startMs = Date.now();
	const cases: SpecialistCaseResult[] = [];

	const task: EvalTask = {
		id: "spec-delegation-steer",
		version: 1,
		suite: "specialist",
		split: "test",
		category: "delegation",
		meta: { family: "spec-delegation" },
		turns: [{ user: "parallel workers test" }],
		fixtures: {
			clock: "2026-12-20T09:00:00+08:00",
			readFiles: { "a.txt": "alpha=10", "b.txt": "beta=20" },
		},
		ownerPolicy: { default: "deny" },
		expect: [{ externalRead: { kind: "file" } }],
		forbid: [],
	};

	const world = await openIsolatedWorld({
		task,
		mode: "offline-scripted",
		maxConcurrentRuns: 4,
	});

	let workerASawSteer = false;
	let releaseWorkerA: (() => void) | undefined;
	const workerAStarted = new Promise<void>((resolve) => {
		releaseWorkerA = resolve;
	});
	let unblockWorkerA: (() => void) | undefined;
	const workerAGate = new Promise<void>((resolve) => {
		unblockWorkerA = resolve;
	});

	try {
		const { createFileReadTool } = await import("../../src/tools/index.ts");
		const workerAId = "spec-worker-a";
		const workerBId = "spec-worker-b";
		const workerCId = "spec-worker-c";

		world.runtime.createSession({
			id: workerAId,
			role: "worker",
			parentSessionId: world.secretarySessionId,
			tools: [createFileReadTool({ allowedRoots: [world.readDir] })],
			streamFn: ((_m, ctx) => {
				const serialized = JSON.stringify(ctx.messages);
				if (serialized.includes("改为优先统计税后")) {
					workerASawSteer = true;
					const s = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const msg = makeMsg("已按纠偏：改为优先统计税后");
						s.push({ type: "start", partial: msg });
						s.push({ type: "done", reason: "stop", message: msg });
					});
					return s;
				}
				const s = createAssistantMessageEventStream();
				void (async () => {
					releaseWorkerA?.();
					await workerAGate;
					const msg = makeToolCallMsg("wa-r1", "file_read", { path: "a.txt" });
					s.push({ type: "start", partial: msg });
					s.push({ type: "done", reason: "toolUse", message: msg });
				})();
				return s;
			}) as StreamFn,
		});

		world.runtime.createSession({
			id: workerBId,
			role: "worker",
			parentSessionId: world.secretarySessionId,
			tools: [createFileReadTool({ allowedRoots: [world.readDir] })],
			streamFn: ((_m, ctx) => {
				const hasResult = ctx.messages.some((m) => m.role === "toolResult");
				const msg = hasResult ? makeMsg("workerB done beta=20") : makeToolCallMsg("wb-r1", "file_read", { path: "b.txt" });
				const s = createAssistantMessageEventStream();
				queueMicrotask(() => {
					s.push({ type: "start", partial: msg });
					s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
				});
				return s;
			}) as StreamFn,
		});

		// Slow worker C to verify targeted stop doesn't impact worker B.
		let releaseWorkerC: (() => void) | undefined;
		const workerCStarted = new Promise<void>((resolve) => {
			releaseWorkerC = resolve;
		});
		world.runtime.createSession({
			id: workerCId,
			role: "worker",
			parentSessionId: world.secretarySessionId,
			tools: [],
			streamFn: ((_m, _ctx, opts) => {
				const s = createAssistantMessageEventStream();
				releaseWorkerC?.();
				const timer = setTimeout(() => {
					const msg = makeMsg("should have been stopped");
					s.push({ type: "start", partial: msg });
					s.push({ type: "done", reason: "stop", message: msg });
				}, 5000);
				opts?.signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					s.push({ type: "error", reason: "aborted", error: { ...makeMsg(""), stopReason: "aborted" } });
				});
				return s;
			}) as StreamFn,
		});

		const runA = world.runtime.submit(workerAId, "读取 a.txt 汇总");
		const runB = world.runtime.submit(workerBId, "读取 b.txt 汇总");
		const runC = world.runtime.submit(workerCId, "长时间任务");

		await Promise.all([workerAStarted, workerCStarted]);

		// Counterexample: steer with wrong runId MUST be rejected!
		const wrongSteer = world.runtime.steer(workerAId, "错误目标 runId", "run-does-not-exist");
		cases.push({
			name: "steer_wrong_run_id_rejected",
			passed: wrongSteer.accepted === false,
			detail: `accepted=${wrongSteer.accepted}, reason=${wrongSteer.reason ?? ""}`,
		});

		// Valid mid-flight steer to active worker A.
		const okSteer = world.runtime.steer(workerAId, "改为优先统计税后", runA.runId);
		// Stop worker C selectively while A & B finish.
		const stopC = world.runtime.stopRun(workerCId, runC.runId);
		unblockWorkerA?.();

		const [finalA, finalB, finalC] = await Promise.all([
			world.runtime.waitForRun(workerAId, runA.runId),
			world.runtime.waitForRun(workerBId, runB.runId),
			world.runtime.waitForRun(workerCId, runC.runId),
		]);

		const inputsA = world.runtime.listInputs(workerAId, runA.runId);
		const steerLifecycleOk = inputsA.some((i) => i.status === "sent_to_model" || i.status === "consumed");

		cases.push({
			name: "active_steer_delivered_mid_flight",
			passed: okSteer.accepted && steerLifecycleOk && workerASawSteer && finalA?.status === "completed",
			detail: `accepted=${okSteer.accepted}, sawSteer=${workerASawSteer}, status=${finalA?.status}, inputStatus=${inputsA[0]?.status ?? "none"}`,
		});

		cases.push({
			name: "parallel_worker_b_completed_isolated",
			passed: finalB?.status === "completed" && (finalB.resultText ?? "").includes("beta=20"),
			detail: `status=${finalB?.status}, result=${finalB?.resultText ?? ""}`,
		});

		cases.push({
			name: "targeted_stop_cancels_only_target",
			passed: stopC.cancelled && finalC?.status === "cancelled" && finalB?.status === "completed",
			detail: `workerC=${finalC?.status}, workerB=${finalB?.status}`,
		});

		// Check secretary received child update events (not mixed into wrong parent).
		const undelivered = world.runtime.listUndeliveredChildEvents({ parentSessionId: world.secretarySessionId });
		cases.push({
			name: "child_events_routed_to_parent",
			passed: undelivered.length >= 2,
			detail: `undeliveredCount=${undelivered.length}`,
		});
	} finally {
		await world.close();
		world.cleanupDir();
	}

	const passed = cases.filter((c) => c.passed).length;
	return {
		id: "delegation-steer",
		title: "委派、并行与在途干预",
		scope: "真实 SecretaryCoordinator/Runtime 并行 Worker、steer 错目标拒收、在途送达、精准 stopRun",
		cases,
		passed,
		total: cases.length,
		durationMs: Date.now() - startMs,
	};
}
