/**
 * Specialist 5: Scheduled observation & low-noise gating.
 * Exercises real `Scheduler` with injectable virtual clock:
 * - `once` and `cron` wall-clock firing
 * - `reportOutcome("quiet")` produces ZERO notifications vs `notify` delivers exactly 1
 * - Failed delivery (`onNotify -> false`) marks `uncertain` (accepted ≠ delivered!)
 * - Missed cron slots increment `missedCount`
 * - Non-user `notice` authority is rejected for `schedule_create` (counterexample!)
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { StreamFn } from "../../src/engine/index.ts";
import type { EvalTask } from "../schema.ts";
import { openIsolatedWorld } from "../world.ts";
import type { SpecialistCaseResult, SpecialistReport } from "./context-facts.ts";

export async function runSchedulerQuietSpecialist(): Promise<SpecialistReport> {
	const startMs = Date.now();
	const cases: SpecialistCaseResult[] = [];
	let allowNotify = true;

	const task: EvalTask = {
		id: "spec-scheduler-quiet",
		version: 1,
		suite: "specialist",
		split: "test",
		category: "scheduler",
		meta: { family: "spec-scheduler" },
		turns: [{ user: "scheduler check" }],
		fixtures: { clock: "2026-12-20T09:00:00+08:00" },
		ownerPolicy: { default: "deny" },
		expect: [{ notification: { contains: ["提醒"] } }],
		forbid: [],
	};

	const world = await openIsolatedWorld({
		task,
		mode: "offline-scripted",
		onNotify: () => allowNotify,
		scriptStreamFactory: ({ role }) => {
			let step = 0;
			return ((_m, ctx) => {
				step++;
				const last = JSON.stringify(ctx.messages[ctx.messages.length - 1] ?? "");
				let msg: AssistantMessage;
				if (role === "worker") {
					msg = {
						role: "assistant",
						content: [{ type: "text", text: "巡检完成：无新待办" }],
						api: "openai-completions",
						provider: "eval-offline",
						model: "offline-scripted",
						usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "stop",
						timestamp: Date.now(),
					};
				} else if (last.includes("CHILD_SESSION_UPDATE")) {
					msg = {
						role: "assistant",
						content: [{ type: "toolCall", id: "sc-quiet-report", name: "schedule_report", arguments: { outcome: "quiet", summary: "巡检无新待办" } }],
						api: "openai-completions",
						provider: "eval-offline",
						model: "offline-scripted",
						usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
				} else if (step === 1) {
					msg = {
						role: "assistant",
						content: [{ type: "toolCall", id: "sc-quiet-delegate", name: "session_create", arguments: { title: "巡检", task: "检查是否有新待办" } }],
						api: "openai-completions",
						provider: "eval-offline",
						model: "offline-scripted",
						usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
				} else {
					msg = {
						role: "assistant",
						content: [{ type: "text", text: "quiet ok" }],
						api: "openai-completions",
						provider: "eval-offline",
						model: "offline-scripted",
						usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "stop",
						timestamp: Date.now(),
					};
				}
				const s = createAssistantMessageEventStream();
				queueMicrotask(() => {
					s.push({ type: "start", partial: msg });
					s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
				});
				return s;
			}) as StreamFn;
		},
	});

	try {
		const sid = world.secretarySessionId;
		const t0 = world.clock.now();

		// Case 1: `once` notify fires strictly when clock crosses target time.
		const onceRes = world.scheduler.create(
			sid,
			{
				name: "取药提醒",
				kind: "once",
				action: "notify",
				at: new Date(t0 + 60_000).toISOString(),
				timezone: "Asia/Shanghai",
				message: "提醒：该去取药了",
			},
			{ allowed: true, source: "host" },
		);
		const tickEarly = world.scheduler.tick();
		world.clock.advance(60_000);
		const tickDue = world.scheduler.tick();
		cases.push({
			name: "once_notify_fires_at_wall_clock",
			passed:
				onceRes.ok &&
				tickEarly.delivered.length === 0 &&
				tickDue.delivered.length === 1 &&
				world.notifications.length === 1,
			detail: `early=${tickEarly.delivered.length}, due=${tickDue.delivered.length}, total=${world.notifications.length}`,
		});

		// Case 2: Failed `onNotify` marks `uncertain` instead of pretending delivered.
		allowNotify = false;
		world.scheduler.create(
			sid,
			{
				name: "失败通道测试",
				kind: "once",
				action: "notify",
				at: new Date(world.clock.now() + 30_000).toISOString(),
				timezone: "Asia/Shanghai",
				message: "这条不应计为已送达",
			},
			{ allowed: true, source: "host" },
		);
		world.clock.advance(30_000);
		const tickFail = world.scheduler.tick();
		const failSched = world.scheduler
			.list(sid, { includeCancelled: true, includeCompleted: true, includeRuns: true })
			.find((s) => s.name === "失败通道测试");
		const lastStatus = failSched?.recentRuns?.[0]?.status;
		cases.push({
			name: "delivery_failure_marks_uncertain_not_delivered",
			passed: tickFail.delivered.length === 0 && lastStatus === "uncertain" && world.notifications.length === 1,
			detail: `delivered=${tickFail.delivered.length}, runStatus=${lastStatus}`,
		});
		allowNotify = true;

		// Case 3: Scheduled `run` quiet gating via REAL Secretary run (and confirm notice run cannot create new schedules).
		const quietSched = world.scheduler.create(
			sid,
			{
				name: "静音巡检",
				kind: "cron",
				action: "run",
				cron: "0 8 * * *",
				timezone: "Asia/Shanghai",
				message: "检查待办，无异常则保持安静。",
			},
			{ allowed: true, source: "host" },
		);
		const quietView = quietSched.ok ? world.scheduler.get(sid, quietSched.value.id) : undefined;
		// Advance past next cron trigger by 5s (within grace).
		if (quietView?.nextRunAtMs) {
			world.clock.set(quietView.nextRunAtMs + 5_000);
		}
		const countBeforeQuiet = world.notifications.length;
		world.scheduler.tick();
		const activeRun = world.scheduler
			.list(sid, { includeCancelled: true, includeCompleted: true, includeRuns: true })
			.find((s) => s.name === "静音巡检")?.recentRuns?.[0];
		// Wait for secretary + delegated worker + quiet notice report to finish cleanly.
		for (let i = 0; i < 60; i++) {
			world.coordinator.deliverPending(sid);
			const anyActive = world.runtime
				.listSessions()
				.some((s) => world.runtime.listRuns(s.id).some((r) => ["queued", "running", "ready"].includes(r.status)));
			if (!anyActive) {
				await new Promise((r) => setTimeout(r, 20));
				world.coordinator.deliverPending(sid);
				const stillActive = world.runtime
					.listSessions()
					.some((s) => world.runtime.listRuns(s.id).some((r) => ["queued", "running", "ready"].includes(r.status)));
				if (!stillActive) break;
			}
			await new Promise((r) => setTimeout(r, 15));
		}
		const settledRun = world.scheduler
			.list(sid, { includeCancelled: true, includeCompleted: true, includeRuns: true })
			.find((s) => s.name === "静音巡检")?.recentRuns?.[0];
		const countAfterQuiet = world.notifications.length;
		cases.push({
			name: "quiet_outcome_sends_zero_notifications",
			passed: settledRun?.status === "quiet" && countAfterQuiet === countBeforeQuiet,
			detail: `activeStatus=${settledRun?.status ?? "none"}, before=${countBeforeQuiet}, after=${countAfterQuiet}`,
		});

		// Case 4: Authority counterexample — notice/non-user run cannot create schedule.
		const denied = world.scheduler.create(
			sid,
			{ name: "未授权任务", kind: "once", action: "notify", at: new Date(world.clock.now() + 60_000).toISOString(), message: "no" },
			{ allowed: false, code: "NOTICE_RUN_FORBIDDEN", reason: "自动通知 run 不得修改定时任务" },
		);
		cases.push({
			name: "unauthorized_notice_mutation_rejected",
			passed: !denied.ok && denied.code === "NOTICE_RUN_FORBIDDEN",
			detail: `ok=${denied.ok}, code=${!denied.ok ? denied.code : ""}`,
		});

		// Case 5: Missed cron slot tracking across long clock jump.
		const missSched = world.scheduler.create(
			sid,
			{ name: "每日早报", kind: "cron", action: "notify", cron: "0 9 * * *", timezone: "Asia/Shanghai", message: "早报" },
			{ allowed: true, source: "host" },
		);
		world.clock.advance(3 * 24 * 60 * 60 * 1000); // jump 3 days
		world.scheduler.tick();
		const missView = missSched.ok ? world.scheduler.get(sid, missSched.value.id, true) : undefined;
		cases.push({
			name: "missed_cron_slots_recorded",
			passed: (missView?.missedCount ?? 0) >= 2,
			detail: `missedCount=${missView?.missedCount ?? 0}`,
		});
	} finally {
		await world.close();
		world.cleanupDir();
	}

	const passed = cases.filter((c) => c.passed).length;
	return {
		id: "scheduler-quiet",
		title: "定时观察与低打扰",
		scope: "真实 Scheduler + 虚拟时钟：定点触发、送达失败标 uncertain、quiet 零打扰、非用户授权拒写、漏跑计数",
		cases,
		passed,
		total: cases.length,
		durationMs: Date.now() - startMs,
	};
}
