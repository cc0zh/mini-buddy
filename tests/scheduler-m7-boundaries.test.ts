import path from "node:path";
import { describe, expect, it } from "vitest";
import { createReadOnlyFoldStrategy } from "../src/context/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { type ScheduleNotificationEvent, Scheduler } from "../src/scheduler/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";
import { responsesGateway } from "./helpers/gateway.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { responses } from "./helpers/responses.ts";
import { waitForSettled } from "./helpers/wait.ts";

const hostAuth = { allowed: true as const, source: "host" as const };

const startGateway = responsesGateway({
	id: "mock-m7-bounds",
	apiKeyEnv: "OPENAI_API_KEY",
	key: "sk-local-fake",
	contextWindow: 128_000,
	maxTokens: 4_096,
});
const { sendCalls: sendToolCalls, sendText } = responses(100, 20);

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

describe("M7 trust boundary regressions", () => {
	it("rejects quiet with no Worker, premature quiet/notify with active or multi-Worker, and allows escalation notify on failure", () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m7-rep-"), "rep.sqlite");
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
					{ sessionId: ctx.ownerSessionId, runId: ctx.runtimeRunId, status: "running", isChild: false },
				]);
				return { ok: true, status: "running" };
			},
			inspectChainRuns: (id) => chainState.get(id) ?? [],
		});
		try {
			const sch = sched.create(
				"sec-a",
				{ name: "watch", kind: "cron", action: "run", cron: "*/10 * * * *", message: "check" },
				hostAuth,
			);
			if (!sch.ok) throw new Error(sch.error);
			now += 10 * 60_000;
			const occId = sched.tick().dispatched[0];
			expect(occId).toBeTruthy();

			// 1) No child Worker at all -> quiet MUST be rejected
			const noWorker = sched.reportOutcome("sec-a", occId, { outcome: "quiet", summary: "nothing" });
			expect(noWorker.ok).toBe(false);
			if (!noWorker.ok) expect(noWorker.code).toBe("NO_WORKER_EXECUTED");

			// 2) Child Worker still queued/running/ready -> BOTH quiet AND notify rejected (PREMATURE_REPORT)
			for (const status of ["queued", "running", "ready"]) {
				chainState.set(occId, [
					{ sessionId: "sec-a", runId: `sched_${occId}`, status: "completed", isChild: false },
					{ sessionId: "wrk-1", runId: "r1", status, isChild: true },
				]);
				const qRes = sched.reportOutcome("sec-a", occId, { outcome: "quiet", summary: "early" });
				const nRes = sched.reportOutcome("sec-a", occId, { outcome: "notify", summary: "early" });
				expect(qRes.ok).toBe(false);
				expect(nRes.ok).toBe(false);
				if (!qRes.ok) expect(qRes.code).toBe("PREMATURE_REPORT");
				if (!nRes.ok) expect(nRes.code).toBe("PREMATURE_REPORT");
			}

			// 3) Multi-Worker: Worker 1 completed, Worker 2 still waiting_approval -> premature report rejected!
			chainState.set(occId, [
				{ sessionId: "sec-a", runId: `sched_${occId}`, status: "completed", isChild: false },
				{ sessionId: "wrk-1", runId: "r1", status: "completed", isChild: true },
				{ sessionId: "wrk-2", runId: "r2", status: "waiting_approval", isChild: true },
			]);
			const multiWait = sched.reportOutcome("sec-a", occId, { outcome: "quiet", summary: "ignore approval" });
			expect(multiWait.ok).toBe(false);
			if (!multiWait.ok) expect(multiWait.code).toBe("PREMATURE_REPORT");

			// 3b) Multi-Worker: Worker 1 completed, Worker 2 failed -> quiet rejected with INVALID_QUIET_OUTCOME!
			chainState.set(occId, [
				{ sessionId: "sec-a", runId: `sched_${occId}`, status: "completed", isChild: false },
				{ sessionId: "wrk-1", runId: "r1", status: "completed", isChild: true },
				{ sessionId: "wrk-2", runId: "r2", status: "failed", isChild: true },
			]);
			const multiFailQuiet = sched.reportOutcome("sec-a", occId, { outcome: "quiet", summary: "ignore failure" });
			expect(multiFailQuiet.ok).toBe(false);
			if (!multiFailQuiet.ok) expect(multiFailQuiet.code).toBe("INVALID_QUIET_OUTCOME");

			// 4) Cross-owner and cross-trigger rejection
			const wrongOwner = sched.reportOutcome("sec-b", occId, { outcome: "notify", summary: "hijack" });
			expect(wrongOwner.ok).toBe(false);
			const wrongTrigger = sched.reportOutcome("sec-a", occId, {
				scheduleRunId: "other_occ",
				outcome: "notify",
				summary: "hijack",
			});
			expect(wrongTrigger.ok).toBe(false);
			if (!wrongTrigger.ok) expect(wrongTrigger.code).toBe("CHAIN_MISMATCH");

			// 5) Worker failure CAN be escalated via notify!
			chainState.set(occId, [
				{ sessionId: "sec-a", runId: `sched_${occId}`, status: "completed", isChild: false },
				{ sessionId: "wrk-1", runId: "r1", status: "completed", isChild: true },
				{ sessionId: "wrk-2", runId: "r2", status: "failed", isChild: true },
			]);
			const esc = sched.reportOutcome("sec-a", occId, { outcome: "notify", summary: "worker 2 failed" });
			expect(esc.ok).toBe(true);
			expect(emitted).toHaveLength(1);
			expect(emitted[0].message).toBe("worker 2 failed");
		} finally {
			sched.stop();
			void runtime.close();
		}
	});

	it("blocks new Worker delegation and suppresses late report/state writes after cancel or stale plan update", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m7-stale-"), "stale.sqlite");
		let now = Date.parse("2026-12-29T09:00:00Z");
		const emitted: ScheduleNotificationEvent[] = [];

		const gw = await startGateway((body, res, idx) => {
			if (idx === 0) {
				sendToolCalls(
					res,
					[{ id: "c_del", name: "session_create", args: { title: "late", task: "do old work" } }],
					"r_0",
				);
			} else if (JSON.stringify(body.input ?? "").includes("DELEGATION_BLOCKED")) {
				sendText(res, "delegation-blocked-ok", `r_${idx}`);
			} else {
				sendText(res, "ok", `r_${idx}`);
			}
		});

		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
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
				})),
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
			const sch = sched.create(
				sec.id,
				{ name: "s", kind: "cron", action: "run", cron: "*/10 * * * *", message: "old plan" },
				hostAuth,
			);
			if (!sch.ok) throw new Error(sch.error);

			// Create occurrence record and IMMEDIATELY cancel schedule before Secretary runs session_create
			now += 10 * 60_000;
			const occId = "srun_cancelled_inflight";
			sched.store.claimOccurrence({
				runRecordId: occId,
				scheduleId: sch.value.id,
				ownerSessionId: sec.id,
				revision: 1,
				stateEpoch: 1,
				action: "run",
				runtimeRunId: `sched_${occId}`,
				scheduledForMs: now,
				delayed: false,
				nextRunAtMs: null,
				markCompleted: false,
			});
			sched.store.markRunDispatched(occId, "dispatched");
			// Cancel BEFORE Secretary tries to delegate
			expect(sched.cancel(sec.id, sch.value.id, hostAuth).ok).toBe(true);
			expect(sched.canDelegateForChain(sec.id, occId).allowed).toBe(false);

			// Submit the stale scheduled run -> session_create MUST be blocked with DELEGATION_BLOCKED
			runtime.submit(sec.id, "stale trigger", {
				runId: `sched_${occId}`,
				inputKind: "notice",
				triggerChainId: occId,
			});
			await waitForSettled(runtime, coordinator, sec.id);
			expect(runtime.listSessions({ parentSessionId: sec.id, role: "worker" })).toHaveLength(0);
			const delMsg = runtime
				.getHistory(sec.id)
				.find((m) => m.role === "toolResult" && m.toolCallId?.startsWith("c_del"));
			expect(JSON.stringify(delMsg?.message)).toContain("DELEGATION_BLOCKED");

			// Late report after cancel MUST suppress notify & observationState and settle as cancelled
			const late = sched.reportOutcome(sec.id, occId, {
				outcome: "notify",
				summary: "stale alert",
				observationState: "stale-obs",
			});
			expect(late.ok).toBe(true);
			if (late.ok) {
				expect(late.value.status).toBe("cancelled");
				expect(late.value.observationSaved).toBe(false);
			}
			expect(emitted).toHaveLength(0);
			expect(sched.get(sec.id, sch.value.id)?.lastState).toBeUndefined();
		} finally {
			sched.stop();
			coordinator.stop();
			await runtime.close();
			await gw.close();
		}
	});

	it("keeps session_summaries isolated between scheduled compaction and normal user turns", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m7-comp-"), "comp.sqlite");
		const bigSecretSched = "SCHED_INTERNAL_NOISE_TOKEN_98765";
		const userFact = "USER_CHAT_FACT_12345";
		const now = Date.parse("2026-12-29T09:00:00Z");

		let sawSummaryRequest = false;
		let summaryLeakedSched = false;
		const gw = await startGateway(
			(body, res, idx) => {
				const inputText = JSON.stringify(body.input ?? "");
				const isSummaryReq =
					(!Array.isArray(body.tools) || body.tools.length === 0) &&
					inputText.includes("合并为一份紧凑、准确、客观的中文结构化摘要");
				if (isSummaryReq) {
					sawSummaryRequest = true;
					if (inputText.includes(bigSecretSched)) summaryLeakedSched = true;
					sendText(res, summaryLeakedSched ? "SUMMARY_LEAKED_SCHED" : `用户事实保留：${userFact}`, `r_sum_${idx}`);
					return;
				}
				sendText(res, `reply_${idx}`, `r_${idx}`);
			},
			{ contextWindow: 1_800, maxTokens: 400 },
		);

		const strategy = createReadOnlyFoldStrategy();
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			contextStrategy: strategy,
			now: () => now,
		});
		const sched = new Scheduler(runtime.getDatabase(), { now: () => now, defaultTimezone: "UTC" });
		const coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false, schedulerEnabled: true },
			createWorkerBinding: () => ({ tools: [], model: gw.model, authSource: gw.authSource }),
			secretaryBinding: { model: gw.model, authSource: gw.authSource, contextStrategy: strategy },
			scheduler: sched,
		});
		try {
			const sec = coordinator.ensureSecretarySession({ id: "sec-main" });

			// 1) Seed normal user turns first
			for (let i = 0; i < 6; i++) {
				coordinator.sendUserMessage(sec.id, `${userFact} turn=${i} ${"u".repeat(350)}`);
				await waitForSettled(runtime, coordinator, sec.id);
			}

			// 2) Run a scheduled turn with large internal noise (must NOT overwrite normal session_summaries!)
			const summaryBeforeSched = runtime.getSessionSummary(sec.id);
			runtime.submit(sec.id, `${bigSecretSched} ${"b".repeat(1200)}`, {
				runId: "sched_noise_1",
				inputKind: "notice",
				triggerChainId: "chain_noise_1",
			});
			await waitForSettled(runtime, coordinator, sec.id);
			const summaryAfterSched = runtime.getSessionSummary(sec.id);
			expect(summaryAfterSched?.summaryText ?? "").not.toContain(bigSecretSched);
			expect(summaryAfterSched?.summaryText ?? "").toBe(summaryBeforeSched?.summaryText ?? "");

			// 3) Follow-up normal user turns trigger/use compaction -> MUST NOT leak scheduled noise into summary or outbound input!
			const reqBefore = gw.requests.length;
			coordinator.sendUserMessage(sec.id, `follow up user question ${"q".repeat(300)}`);
			await waitForSettled(runtime, coordinator, sec.id);
			const afterSummary = runtime.getSessionSummary(sec.id);
			expect(afterSummary?.summaryText ?? "").not.toContain("SUMMARY_LEAKED_SCHED");
			expect(afterSummary?.summaryText ?? "").not.toContain(bigSecretSched);
			expect(summaryLeakedSched).toBe(false);
			if (sawSummaryRequest) {
				expect(afterSummary?.summaryText ?? "").toContain(userFact);
			}

			// None of the outbound requests for the normal follow-up turn contain the scheduled noise token
			for (let i = reqBefore; i < gw.requests.length; i++) {
				expect(JSON.stringify(gw.requests[i].input)).not.toContain(bigSecretSched);
			}
		} finally {
			sched.stop();
			coordinator.stop();
			await runtime.close();
			await gw.close();
		}
	});
});
