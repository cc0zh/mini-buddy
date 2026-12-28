import path from "node:path";
import { describe, expect, it } from "vitest";
import { openRuntime } from "../src/runtime/index.ts";
import {
	parseOnceTargetMs,
	type ScheduleNotificationEvent,
	Scheduler,
	sanitizeNotificationText,
} from "../src/scheduler/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";
import { responsesGateway } from "./helpers/gateway.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { responses } from "./helpers/responses.ts";

const hostAuth = { allowed: true as const, source: "host" as const };

const startGateway = responsesGateway({
	id: "mock-m7-repro",
	apiKeyEnv: "OPENAI_API_KEY",
	key: "sk-local-fake",
	contextWindow: 128_000,
	maxTokens: 4_096,
});
const { sendText } = responses(100, 20);

function fakeModel() {
	return {
		id: "mock-model",
		name: "mock-model",
		api: "openai-responses" as const,
		provider: "mock",
		baseUrl: "http://127.0.0.1:1",
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	};
}

describe("M7 acceptance defect regressions", () => {
	it("defect 1: cancel/pause of queued scheduled runs with maxConcurrentRuns=1 settles cancelled without SCHEDULE_FAILED or replay on reopen", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m7-d1-"), "d1.sqlite");
		let now = Date.parse("2026-12-29T09:00:00Z");
		const emitted: ScheduleNotificationEvent[] = [];

		let releaseBlocker!: () => void;
		const blockerPromise = new Promise<void>((r) => {
			releaseBlocker = r;
		});
		const gw = await startGateway(async (_body, res, idx) => {
			if (idx === 0) await blockerPromise;
			sendText(res, `ok_${idx}`, `r_${idx}`);
		});

		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 1,
			now: () => now,
		});
		const sched = new Scheduler(runtime.getDatabase(), {
			now: () => now,
			defaultTimezone: "UTC",
			onNotify: (ev) => {
				emitted.push(ev);
				return true;
			},
			onDispatchRun: (ctx) => {
				const r = runtime.submit(ctx.ownerSessionId, ctx.prompt, {
					runId: ctx.runtimeRunId,
					idempotent: true,
					inputKind: "notice",
					triggerChainId: ctx.runRecordId,
				});
				return { ok: true, status: r.status };
			},
			inspectChainRuns: (id) =>
				runtime.listRunsByTriggerChain(id).map((r) => ({
					sessionId: r.sessionId,
					runId: r.id,
					status: r.status,
					isChild: r.sessionId !== "sec-main",
					errorSummary: r.errorSummary,
				})),
			stopQueuedRun: (owner, rtId) => {
				const existing = runtime.getRun(owner, rtId);
				if (existing && existing.status === "queued") {
					return runtime.stopRun(owner, rtId).cancelled;
				}
				return false;
			},
		});
		const coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false, schedulerEnabled: true },
			createWorkerBinding: () => ({ tools: [], model: gw.model, authSource: gw.authSource }),
			secretaryBinding: { model: gw.model, authSource: gw.authSource },
			scheduler: sched,
		});
		try {
			const sec = coordinator.ensureSecretarySession({ id: "sec-main" });
			// Occupy the sole slot with a foreground user run
			coordinator.sendUserMessage(sec.id, "hold slot");

			const c1 = sched.create(
				sec.id,
				{ name: "to-cancel", kind: "cron", action: "run", cron: "*/10 * * * *", message: "job1" },
				hostAuth,
			);
			const c2 = sched.create(
				sec.id,
				{ name: "to-pause", kind: "cron", action: "run", cron: "*/10 * * * *", message: "job2" },
				hostAuth,
			);
			const c3 = sched.create(
				sec.id,
				{ name: "unexpected-cancel", kind: "cron", action: "run", cron: "*/10 * * * *", message: "job3" },
				hostAuth,
			);
			if (!c1.ok || !c2.ok || !c3.ok) throw new Error("setup failed");

			now += 10 * 60_000;
			const tick1 = sched.tick();
			expect(tick1.dispatched).toHaveLength(3);
			const occFor = (schedId: string) =>
				tick1.dispatched.find((id) => sched.store.getRunById(id, sec.id)?.scheduleId === schedId)!;
			const occ1 = occFor(c1.value.id);
			const occ2 = occFor(c2.value.id);
			const occ3 = occFor(c3.value.id);

			// All three runtime runs are queued behind the foreground user run
			expect(runtime.getRun(sec.id, `sched_${occ1}`)?.status).toBe("queued");
			expect(runtime.getRun(sec.id, `sched_${occ2}`)?.status).toBe("queued");
			expect(runtime.getRun(sec.id, `sched_${occ3}`)?.status).toBe("queued");

			// User cancels c1 and pauses c2; c3 is cancelled externally while still active
			expect(sched.cancel(sec.id, c1.value.id, hostAuth).ok).toBe(true);
			expect(sched.update(sec.id, { id: c2.value.id, enabled: false }, hostAuth).ok).toBe(true);
			expect(runtime.stopRun(sec.id, `sched_${occ3}`).cancelled).toBe(true);

			// Reconcile repeatedly
			sched.reconcileActiveRuns();
			sched.tick();
			sched.reconcileActiveRuns();

			expect(sched.store.getRunById(occ1, sec.id)?.status).toBe("cancelled");
			expect(sched.store.getRunById(occ2, sec.id)?.status).toBe("cancelled");
			// Unexpected external cancellation of still-active schedule MUST remain failed + alerted!
			expect(sched.store.getRunById(occ3, sec.id)?.status).toBe("failed");
			expect(emitted).toHaveLength(1);
			expect(emitted[0].scheduleId).toBe(c3.value.id);
			expect(emitted[0].severity).toBe("error");

			// Resuming c2 does NOT replay cancelled occ2
			expect(sched.update(sec.id, { id: c2.value.id, enabled: true }, hostAuth).ok).toBe(true);
			expect(sched.store.getRunById(occ2, sec.id)?.status).toBe("cancelled");

			// Release foreground blocker and settle
			releaseBlocker();
			await runtime.waitForSessionIdle(sec.id);
		} finally {
			releaseBlocker();
			sched.stop();
			coordinator.stop();
			await runtime.close();
			await gw.close();
		}
	});

	it("defect 2: stale reportOutcome after update(message)/update(action)/pause->resume neither delivers nor overwrites benchmark, while rename preserves benchmark", () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m7-d2-"), "d2.sqlite");
		let now = Date.parse("2026-12-29T09:00:00Z");
		const emitted: ScheduleNotificationEvent[] = [];
		const chainState = new Map<
			string,
			Array<{ sessionId: string; runId: string; status: string; isChild: boolean }>
		>();

		const { runtime } = openRuntime({ dbPath, defaultModel: fakeModel(), now: () => now });
		const sched = new Scheduler(runtime.getDatabase(), {
			now: () => now,
			defaultTimezone: "UTC",
			onNotify: (ev) => {
				emitted.push(ev);
				return true;
			},
			onDispatchRun: (ctx) => {
				chainState.set(ctx.runRecordId, [
					{ sessionId: ctx.ownerSessionId, runId: ctx.runtimeRunId, status: "completed", isChild: false },
					{ sessionId: "wrk-1", runId: `w_${ctx.runRecordId}`, status: "completed", isChild: true },
				]);
				return { ok: true, status: "completed" };
			},
			inspectChainRuns: (id) => chainState.get(id) ?? [],
		});
		try {
			// A) update(message) before reportOutcome -> old notify suppressed & state not overwritten
			const sMsg = sched.create(
				"sec-a",
				{ name: "m", kind: "cron", action: "run", cron: "*/10 * * * *", message: "target-A" },
				hostAuth,
			);
			if (!sMsg.ok) throw new Error(sMsg.error);
			now += 10 * 60_000;
			const occMsg = sched.tick().dispatched[0];
			sched.update("sec-a", { id: sMsg.value.id, message: "target-B" }, hostAuth);
			const rMsg = sched.reportOutcome("sec-a", occMsg, {
				outcome: "notify",
				summary: "old target-A result",
				observationState: "old-bench-A",
			});
			expect(rMsg.ok).toBe(true);
			if (rMsg.ok) {
				expect(rMsg.value.status).toBe("cancelled");
				expect(rMsg.value.observationSaved).toBe(false);
			}
			expect(emitted).toHaveLength(0);
			expect(sched.get("sec-a", sMsg.value.id)?.lastState).toBeUndefined();
			expect(sched.cancel("sec-a", sMsg.value.id, hostAuth).ok).toBe(true);

			// B) pause -> resume before reportOutcome -> old notify STILL suppressed, preserved benchmark kept for next cycle!
			const sPause = sched.create(
				"sec-a",
				{ name: "p", kind: "cron", action: "run", cron: "*/10 * * * *", message: "watch-X" },
				hostAuth,
			);
			if (!sPause.ok) throw new Error(sPause.error);
			const occFor = (schedId: string, dispatched: string[]) =>
				dispatched.find((id) => sched.store.getRunById(id, "sec-a")?.scheduleId === schedId)!;

			// Next cycle starts on sPause
			now += 10 * 60_000;
			const occSeed = occFor(sPause.value.id, sched.tick().dispatched);
			expect(
				sched.reportOutcome("sec-a", occSeed, {
					outcome: "notify",
					summary: "baseline X",
					observationState: "bench-X1",
				}).ok,
			).toBe(true);
			expect(emitted).toHaveLength(1);
			expect(sched.get("sec-a", sPause.value.id)?.lastState).toBe("bench-X1");

			// Next cycle starts, then user pauses AND resumes before old cycle reports
			now += 10 * 60_000;
			const occOld = occFor(sPause.value.id, sched.tick().dispatched);
			expect(sched.update("sec-a", { id: sPause.value.id, enabled: false }, hostAuth).ok).toBe(true);
			expect(sched.update("sec-a", { id: sPause.value.id, enabled: true }, hostAuth).ok).toBe(true);
			// Preserved benchmark is STILL intact across pause->resume
			expect(sched.get("sec-a", sPause.value.id)?.lastState).toBe("bench-X1");

			const rStale = sched.reportOutcome("sec-a", occOld, {
				outcome: "notify",
				summary: "stale paused-then-resumed result",
				observationState: "stale-X2",
			});
			expect(rStale.ok).toBe(true);
			if (rStale.ok) {
				expect(rStale.value.status).toBe("cancelled");
				expect(rStale.value.observationSaved).toBe(false);
			}
			expect(emitted).toHaveLength(1); // NO extra emission!
			expect(sched.get("sec-a", sPause.value.id)?.lastState).toBe("bench-X1"); // NOT overwritten!

			// C) update(name) ONLY preserves benchmark AND does not invalidate in-flight run
			now += 10 * 60_000;
			const occRename = occFor(sPause.value.id, sched.tick().dispatched);
			expect(sched.update("sec-a", { id: sPause.value.id, name: "renamed-watch-X" }, hostAuth).ok).toBe(true);
			expect(sched.get("sec-a", sPause.value.id)?.lastState).toBe("bench-X1");
			const rRename = sched.reportOutcome("sec-a", occRename, {
				outcome: "notify",
				summary: "valid after rename",
				observationState: "bench-X2",
			});
			expect(rRename.ok).toBe(true);
			if (rRename.ok) {
				expect(rRename.value.status).toBe("delivered");
				expect(rRename.value.observationSaved).toBe(true);
			}
			expect(emitted).toHaveLength(2);
			expect(sched.get("sec-a", sPause.value.id)?.lastState).toBe("bench-X2");

			// D) update(action: "notify") invalidates in-flight run and clears benchmark
			now += 10 * 60_000;
			const occAct = occFor(sPause.value.id, sched.tick().dispatched);
			expect(sched.update("sec-a", { id: sPause.value.id, action: "notify" }, hostAuth).ok).toBe(true);
			expect(sched.get("sec-a", sPause.value.id)?.lastState).toBeUndefined();
			const rAct = sched.reportOutcome("sec-a", occAct, {
				outcome: "notify",
				summary: "stale after action switch",
				observationState: "stale-X3",
			});
			expect(rAct.ok).toBe(true);
			if (rAct.ok) {
				expect(rAct.value.status).toBe("cancelled");
				expect(rAct.value.observationSaved).toBe(false);
			}
			expect(emitted).toHaveLength(2);
			expect(sched.get("sec-a", sPause.value.id)?.lastState).toBeUndefined();
		} finally {
			sched.stop();
			void runtime.close();
		}
	});

	it("defect 3: sanitizeNotificationText strips lone CR, normalizes CRLF, and truncates by Unicode code point without lone surrogates", () => {
		expect(sanitizeNotificationText("a\rb\r\nc\x1b[31m!\x1b[0m\x07")).toBe("a\nb\nc!");
		const emoji = "😀🎉🔥中文ok";
		const clipped = sanitizeNotificationText(emoji, 4);
		expect(Array.from(clipped).length).toBe(4);
		expect(clipped).toBe("😀🎉🔥…");
		// No lone UTF-16 surrogate anywhere in clipped string
		expect(clipped.toWellFormed()).toBe(clipped);
		expect(sanitizeNotificationText("😀🎉", 1)).toBe("…");
	});

	it("defect 4: parseOnceTargetMs/create/update reject out-of-Date-range timestamps cleanly without leaving corrupt rows", () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m7-d4-"), "d4.sqlite");
		const now = Date.parse("2026-12-29T09:00:00Z");
		const { runtime } = openRuntime({ dbPath, defaultModel: fakeModel(), now: () => now });
		const sched = new Scheduler(runtime.getDatabase(), { now: () => now, defaultTimezone: "UTC" });
		try {
			expect(() => parseOnceTargetMs({ at: 8_640_000_000_000_001, timezone: "UTC" }, now)).toThrow(/Date range/i);
			expect(() => parseOnceTargetMs({ afterMs: 8_640_000_000_000_000, timezone: "UTC" }, now)).toThrow(
				/Date range/i,
			);
			expect(() => parseOnceTargetMs({ at: "8640000000000001", timezone: "UTC" }, now)).toThrow(/Date range/i);

			const badCreate = sched.create(
				"sec-a",
				{ name: "too-far", kind: "once", afterMs: 8_640_000_000_000_000, message: "never" },
				hostAuth,
			);
			expect(badCreate.ok).toBe(false);
			expect(sched.list("sec-a", { includeCancelled: true, includeCompleted: true })).toHaveLength(0);

			const good = sched.create("sec-a", { name: "ok", kind: "once", afterMs: 60_000, message: "keep" }, hostAuth);
			if (!good.ok) throw new Error(good.error);
			const badUpdate = sched.update("sec-a", { id: good.value.id, at: 8_640_000_000_000_001 }, hostAuth);
			expect(badUpdate.ok).toBe(false);
			expect(sched.get("sec-a", good.value.id)?.atMs).toBe(now + 60_000);
		} finally {
			sched.stop();
			void runtime.close();
		}
	});
});
