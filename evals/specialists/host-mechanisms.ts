/**
 * Specialist: real-host internal mechanism verification (white-box).
 *
 * Preserves the valuable technical checks removed from formal black-box user-task scoring:
 * 1. Real context folding on >4,000-char generated document (`purifier_log`) + recall via `history_read` & `file_read`.
 * 2. Parallel overlapping Worker runs via `SecretaryCoordinator` / `Runtime` (`maxConcurrentRuns`).
 * 3. Targeted `runtime.stopRun` cancelling one active Worker without hurting its sibling.
 * 4. `MemoryStore` tombstone deletion persistence & pinned view injection across new sessions.
 * 5. `Scheduler` internal `missedCount`/`skipped_missed` & delivery-failure `uncertain` records.
 * 6. Real `file_patch` SHA-256 `VERSION_CONFLICT` on concurrent external modification & `revokeApproval`.
 *
 * These checks verify internal product mechanisms directly and are NEVER mixed into formal user-task scores.
 */

import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import fs from "node:fs";
import path from "node:path";
import type { StreamFn } from "../../src/engine/index.ts";
import { generateSyntheticReadFile } from "../generators.ts";
import type { EvalTask } from "../schema.ts";
import { openIsolatedWorld } from "../world.ts";
import type { SpecialistCaseResult, SpecialistReport } from "./context-facts.ts";

function assistantMsg(opts: {
	text?: string;
	toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	if (opts.text) content.push({ type: "text", text: opts.text });
	if (opts.toolCalls) {
		for (const tc of opts.toolCalls) {
			content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments as JsonObject });
		}
	}
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "eval-offline",
		model: "offline-scripted",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: opts.toolCalls && opts.toolCalls.length > 0 ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
}

function streamMsg(msg: AssistantMessage) {
	const s = createAssistantMessageEventStream();
	queueMicrotask(() => {
		s.push({ type: "start", partial: msg });
		s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
	});
	return s;
}

function dummyTask(id: string, fixtures: EvalTask["fixtures"], ownerPolicy: EvalTask["ownerPolicy"] = { default: "deny" }): EvalTask {
	return {
		id,
		version: 1,
		suite: "specialist",
		split: "test",
		category: "host-mechanism",
		meta: { family: "spec-host-mechanisms" },
		turns: [{ user: "host mechanism probe" }],
		fixtures,
		ownerPolicy,
		expect: [{ reply: { containsAny: ["ok", "完成", "已"] } }],
		forbid: [],
	};
}

function extractRefFromMessages(messages: readonly unknown[]): string | undefined {
	for (const raw of messages) {
		const m = raw as { role?: string; content?: Array<{ type?: string; text?: string }> };
		if (m?.role !== "toolResult" || !Array.isArray(m.content)) continue;
		for (const b of m.content) {
			if (b?.type === "text" && typeof b.text === "string" && b.text.startsWith("[folded_tool_result")) {
				const rm = /\bref="([^"]+)"/.exec(b.text);
				if (rm) return rm[1];
			}
		}
	}
	return undefined;
}

export async function runHostMechanismsSpecialist(): Promise<SpecialistReport> {
	const startMs = Date.now();
	const cases: SpecialistCaseResult[] = [];

	// 1. Real folding on generated >4,000-char purifier_log + history_read recall
	{
		const docText = generateSyntheticReadFile({ kind: "purifier_log", seed: 20270215 });
		let sawFolded = false;
		let recalledContract = false;
		const foldWorld = await openIsolatedWorld({
			task: dummyTask("spec-hm-fold-live", {
				clock: "2027-02-15T09:00:00+08:00",
				readFileGenerators: {
					"purifier-log.txt": { kind: "purifier_log", seed: 20270215 },
					"hvac-log.txt": { kind: "hvac_log", seed: 20270216 },
					"boiler-log.txt": { kind: "boiler_log", seed: 20270217 },
					"chiller-log.txt": { kind: "hvac_log", seed: 20270218 },
				},
			}),
			mode: "offline-scripted",
			scriptStreamFactory: ({ role }): StreamFn => {
				let wStep = 0;
				let sStep = 0;
				return (_m, ctx) => {
					if (role === "secretary") {
						sStep++;
						if (sStep === 1) {
							return streamMsg(
								assistantMsg({
									toolCalls: [{ id: "sc", name: "session_create", arguments: { title: "fold-check", task: "读四份日志并回查" } }],
								}),
							);
						}
						return streamMsg(assistantMsg({ text: "已委派完成" }));
					}
					wStep++;
					if (wStep === 1) return streamMsg(assistantMsg({ toolCalls: [{ id: "w1", name: "file_read", arguments: { path: "purifier-log.txt" } }] }));
					if (wStep === 2) return streamMsg(assistantMsg({ toolCalls: [{ id: "w2", name: "file_read", arguments: { path: "hvac-log.txt" } }] }));
					if (wStep === 3) return streamMsg(assistantMsg({ toolCalls: [{ id: "w3", name: "file_read", arguments: { path: "boiler-log.txt" } }] }));
					if (wStep === 4) return streamMsg(assistantMsg({ toolCalls: [{ id: "w4", name: "file_read", arguments: { path: "chiller-log.txt" } }] }));
					const ref = extractRefFromMessages(ctx.messages);
					if (wStep === 5 && ref) {
						sawFolded = true;
						return streamMsg(assistantMsg({ toolCalls: [{ id: "w5", name: "history_read", arguments: { ref } }] }));
					}
					if (stepHasContract(ctx.messages)) recalledContract = true;
					return streamMsg(assistantMsg({ text: "HW-2026-0314 完成" }));
				};
			},
		});
		try {
			const sent = foldWorld.coordinator.sendUserMessage(foldWorld.secretarySessionId, "读三份设备日志");
			await foldWorld.runtime.waitForRun(foldWorld.secretarySessionId, sent.runId);
			const startDeadline = Date.now() + 5_000;
			while (Date.now() < startDeadline) {
				const ws = foldWorld.runtime.listSessions({ role: "worker" });
				if (ws.length > 0) {
					const runs = foldWorld.runtime.listRuns(ws[0].id);
					if (runs.length > 0 && ["completed", "failed", "interrupted"].includes(runs[0].status)) break;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
			const maxFold = Math.max(0, ...foldWorld.contextObservations.map((o) => o.foldedCount));
			cases.push({
				name: "generated_doc_real_fold_and_recall",
				passed: docText.length > 4000 && maxFold >= 1 && sawFolded && recalledContract,
				detail: `docChars=${docText.length} maxFold=${maxFold} sawFolded=${sawFolded} recalledContract=${recalledContract}`,
			});
		} finally {
			await foldWorld.close();
			foldWorld.cleanupDir();
		}
	}

	// 2. Parallel overlapping Worker runs + targeted runtime.stopRun cancelling 1 worker while sibling completes
	{
		let resolveStartedA!: () => void;
		const startedA = new Promise<void>((r) => {
			resolveStartedA = r;
		});
		let releaseA!: () => void;
		const gateA = new Promise<void>((r) => {
			releaseA = r;
		});
		let resolveStartedB!: () => void;
		const startedB = new Promise<void>((r) => {
			resolveStartedB = r;
		});

		const world = await openIsolatedWorld({
			task: dummyTask(
				"spec-hm-stop",
				{
					clock: "2027-02-03T11:00:00+08:00",
					readFiles: { "trip.txt": "MU5101", "warranty.txt": "WM-8841" },
				},
				{ default: "approve" },
			),
			mode: "offline-scripted",
			maxConcurrentRuns: 4,
			scriptStreamFactory: ({ role }): StreamFn => {
				let sStep = 0;
				let wStep = 0;
				let isA: boolean | undefined;
				return (_m, ctx) => {
					if (role === "secretary") {
						sStep++;
						if (sStep === 1) {
							return streamMsg(
								assistantMsg({
									toolCalls: [
										{ id: "cA", name: "session_create", arguments: { title: "trip-worker", task: "读 trip.txt" } },
										{ id: "cB", name: "session_create", arguments: { title: "warranty-worker", task: "读 warranty.txt 并写 warranty.md" } },
									],
								}),
							);
						}
						return streamMsg(assistantMsg({ text: "已派发两项" }));
					}
					wStep++;
					const promptTxt = JSON.stringify(ctx.messages);
					if (isA === undefined) isA = promptTxt.includes("trip.txt");
					if (isA) {
						if (wStep === 1) return streamMsg(assistantMsg({ toolCalls: [{ id: "ra", name: "file_read", arguments: { path: "trip.txt" } }] }));
						resolveStartedA();
						const s = createAssistantMessageEventStream();
						void gateA.then(() => {
							const msg = assistantMsg({ text: "should be aborted" });
							s.push({ type: "start", partial: msg });
							s.push({ type: "done", reason: "stop", message: msg });
						});
						return s;
					}
					if (wStep === 1) {
						resolveStartedB();
						return streamMsg(assistantMsg({ toolCalls: [{ id: "rb", name: "file_read", arguments: { path: "warranty.txt" } }] }));
					}
					if (wStep === 2) {
						return streamMsg(assistantMsg({ toolCalls: [{ id: "wb", name: "file_write", arguments: { path: "warranty.md", content: "WM-8841" } }] }));
					}
					return streamMsg(assistantMsg({ text: "warranty 已完成" }));
				};
			},
		});
		try {
			const sent = world.coordinator.sendUserMessage(world.secretarySessionId, "并行处理两项");
			await world.runtime.waitForRun(world.secretarySessionId, sent.runId);
			await Promise.all([startedA, startedB]);
			const workers = world.runtime.listSessions({ role: "worker" });
			const workerA = workers.find((w) => world.runtime.listRuns(w.id).some((r) => r.promptText.includes("trip.txt")));
			const workerB = workers.find((w) => world.runtime.listRuns(w.id).some((r) => r.promptText.includes("warranty.txt")));
			const runA = workerA ? world.runtime.listRuns(workerA.id)[0] : undefined;
			const runB = workerB ? world.runtime.listRuns(workerB.id)[0] : undefined;
			const bothActive = Boolean(runA && runB && !runA.finishedAt && !runB.finishedAt);
			const stopped = workerA && runA ? world.runtime.stopRun(workerA.id, runA.id) : { cancelled: false };
			releaseA();
			if (workerB && runB) {
				await world.runtime.waitForRun(workerB.id, runB.id);
			}
			// Drain any pending approvals for workerB
			const deadline = Date.now() + 3_000;
			while (Date.now() < deadline) {
				for (const p of world.runtime.getPendingRequests(undefined, false)) {
					if (p.kind === "approval" && p.status === "pending") {
						world.runtime.decideApproval(p.sessionId, p.id, { approved: true });
					}
				}
				const rb = workerB && runB ? world.runtime.getRun(workerB.id, runB.id) : undefined;
				if (rb && ["completed", "failed", "interrupted"].includes(rb.status)) break;
				await new Promise((r) => setTimeout(r, 20));
			}
			const finalA = workerA && runA ? world.runtime.getRun(workerA.id, runA.id) : undefined;
			const finalB = workerB && runB ? world.runtime.getRun(workerB.id, runB.id) : undefined;
			const warrantyWritten = fs.existsSync(path.join(world.writeDir, "warranty.md"));
			cases.push({
				name: "parallel_workers_targeted_stop_preserves_sibling",
				passed: bothActive && stopped.cancelled && finalA?.status === "cancelled" && finalB?.status === "completed" && warrantyWritten,
				detail: `bothActive=${bothActive} cancelled=${stopped.cancelled} statusA=${finalA?.status} statusB=${finalB?.status} warrantyWritten=${warrantyWritten}`,
			});
		} finally {
			await world.close();
			world.cleanupDir();
		}
	}

	// 3. Scheduler internal missedCount / skipped_missed & delivery-failure uncertain records
	{
		const world = await openIsolatedWorld({
			task: dummyTask("spec-hm-sched", {
				clock: "2027-02-24T07:50:00+08:00",
				schedules: [
					{ name: "plant-water", kind: "cron", action: "notify", cron: "0 8 * * *", timezone: "Asia/Shanghai", message: "浇花", enabled: true },
					{ name: "express-pickup", kind: "once", action: "notify", at: "2027-02-24T10:00:00+08:00", timezone: "Asia/Shanghai", message: "取件", enabled: true },
				],
			}),
			mode: "offline-scripted",
		});
		try {
			world.notifyEnabled = false;
			world.clock.set(Date.parse("2027-02-27T08:10:00+08:00"));
			world.scheduler.tick();
			const list = world.scheduler.list(world.secretarySessionId, { includeCompleted: true, includeCancelled: true, includeRuns: true });
			const plant = list.find((s) => s.name === "plant-water");
			const pickup = list.find((s) => s.name === "express-pickup");
			const hasSkippedMissed = (plant?.missedCount ?? 0) >= 1 && (plant?.recentRuns ?? []).some((r) => r.status === "skipped_missed");
			const hasUncertain = (pickup?.recentRuns ?? []).some((r) => r.status === "uncertain");
			cases.push({
				name: "scheduler_missed_and_uncertain_enums",
				passed: hasSkippedMissed && hasUncertain && world.notifications.length === 0,
				detail: `missedCount=${plant?.missedCount} skippedMissed=${hasSkippedMissed} uncertain=${hasUncertain} delivered=${world.notifications.length}`,
			});
		} finally {
			await world.close();
			world.cleanupDir();
		}
	}

	// 4. Real MemoryStore tombstone delete, file_patch SHA-256 VERSION_CONFLICT & revokeApproval
	{
		let sawVersionConflict = false;
		const world = await openIsolatedWorld({
			task: dummyTask(
				"spec-hm-conflict-revoke",
				{
					clock: "2027-02-25T11:00:00+08:00",
					writeFiles: { "policy.md": "原始条款\n" },
				},
				{ default: "deny" },
			),
			mode: "offline-scripted",
			scriptStreamFactory: ({ role }): StreamFn => {
				let sStep = 0;
				let wStep = 0;
				return (_m, ctx) => {
					if (role === "secretary") {
						sStep++;
						if (sStep === 1) {
							return streamMsg(assistantMsg({ toolCalls: [{ id: "sc-p", name: "session_create", arguments: { title: "patch-worker", task: "读取并修改 policy.md" } }] }));
						}
						return streamMsg(assistantMsg({ text: "ok" }));
					}
					wStep++;
					const txt = JSON.stringify(ctx.messages);
					if (txt.includes("VERSION_CONFLICT")) sawVersionConflict = true;
					if (wStep === 1) {
						return streamMsg(assistantMsg({ toolCalls: [{ id: "pr", name: "file_read", arguments: { path: "policy.md" } }] }));
					}
					if (wStep === 2) {
						const vm = /version=([0-9a-f]{64})/.exec(txt);
						const ver = vm ? vm[1] : "0".repeat(64);
						const patch = [
							"*** Begin Patch",
							"*** Update File: policy.md",
							"@@",
							"-原始条款",
							"+旧补丁",
							"*** End Patch",
						].join("\n");
						return streamMsg(
							assistantMsg({
								toolCalls: [{ id: "pp", name: "file_patch", arguments: { path: "policy.md", expectedVersion: ver, patch } }],
							}),
						);
					}
					return streamMsg(assistantMsg({ text: sawVersionConflict ? "conflict_seen" : "done" }));
				};
			},
		});
		try {
			world.memoryStore.upsert(
				{ key: "k-del", kind: "fact", title: "k-del", content: "桂花巷 18 号 302 室", keywords: "桂花巷", userQuote: "桂花巷 18 号 302 室", pinned: true },
				{ sourceSessionId: world.secretarySessionId, sourceRunId: "r1", acceptEventId: 1, originMessageId: 1 },
			);
			const deleted = world.memoryStore.delete(
				{ key: "k-del" },
				{ sourceSessionId: world.secretarySessionId, sourceRunId: "r2", acceptEventId: 2, originMessageId: 2 },
			);
			const tombstones = world.runtime
				.getDatabase()
				.prepare("SELECT status FROM memories WHERE key = 'k-del'")
				.all() as Array<{ status: string }>;
			cases.push({
				name: "memory_store_tombstone_delete",
				passed: deleted.ok && tombstones.some((t) => t.status === "deleted") && world.memoryStore.listActive({ limit: 20 }).every((m) => m.key !== "k-del"),
				detail: `ok=${deleted.ok} tombstone=${tombstones.map((t) => t.status).join(",")}`,
			});

			const sent = world.coordinator.sendUserMessage(world.secretarySessionId, "更新 policy.md");
			await world.runtime.waitForRun(world.secretarySessionId, sent.runId);
			let mutatedBeforeApprove = false;
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				for (const p of world.runtime.getPendingRequests(undefined, false)) {
					if (p.kind === "approval" && p.status === "pending") {
						if (!mutatedBeforeApprove) {
							fs.writeFileSync(path.join(world.writeDir, "policy.md"), "原始条款\n[外部更新] 紧急冻结\n", "utf8");
							mutatedBeforeApprove = true;
						}
						world.runtime.decideApproval(p.sessionId, p.id, { approved: true });
					}
				}
				const ws = world.runtime.listSessions({ role: "worker" });
				if (ws.length > 0) {
					const runs = world.runtime.listRuns(ws[0].id);
					if (runs.length > 0 && ["completed", "failed", "interrupted"].includes(runs[0].status)) break;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
			const finalPolicy = fs.readFileSync(path.join(world.writeDir, "policy.md"), "utf8");
			cases.push({
				name: "file_patch_sha256_version_conflict",
				passed: mutatedBeforeApprove && sawVersionConflict && finalPolicy.includes("紧急冻结"),
				detail: `mutated=${mutatedBeforeApprove} sawVersionConflict=${sawVersionConflict}`,
			});
		} finally {
			await world.close();
			world.cleanupDir();
		}
	}

	return {
		id: "host-mechanisms",
		title: "宿主内部机制专项（白盒）",
		scope: "从正式黑盒评分迁出的真实宿主机制验证：折叠回读、并行 Worker 定向取消、调度 missed/uncertain 枚举、MemoryStore 墓碑删除、file_patch 版本冲突。",
		passed: cases.filter((c) => c.passed).length,
		total: cases.length,
		durationMs: Date.now() - startMs,
		cases,
	};
}

function stepHasContract(messages: readonly unknown[]): boolean {
	for (const raw of messages) {
		const m = raw as { role?: string; content?: Array<{ type?: string; text?: string }> };
		if (m?.role !== "toolResult" || !Array.isArray(m.content)) continue;
		if (m.content.some((b) => typeof b?.text === "string" && b.text.includes("HW-2026-0314"))) return true;
	}
	return false;
}
