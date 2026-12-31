import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "../src/memory/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { formatNotificationLine, type ScheduleNotificationEvent, Scheduler } from "../src/scheduler/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";
import { createFileListTool, createFileReadTool } from "../src/tools/index.ts";
import { responsesGateway } from "./helpers/gateway.ts";
import { makeTempDir, runNodeAsync } from "./helpers/resources.ts";
import { responses } from "./helpers/responses.ts";
import { waitFor, waitForSettled } from "./helpers/wait.ts";

const hostAuth = { allowed: true as const, source: "host" as const };

const startGateway = responsesGateway({
	id: "mock-m7-run",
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

function waitForOutput(getBuf: () => string, matcher: RegExp | string, timeoutMs = 15_000): Promise<void> {
	return new Promise((resolve, reject) => {
		const deadline = Date.now() + timeoutMs;
		const check = () => {
			const text = getBuf();
			const ok = typeof matcher === "string" ? text.includes(matcher) : matcher.test(text);
			if (ok) return resolve();
			if (Date.now() > deadline) {
				return reject(new Error(`Timed out waiting for ${String(matcher)} in output:\n${text}`));
			}
			setTimeout(check, 25);
		};
		check();
	});
}

function buildWiredHarness(opts: {
	dbPath: string;
	gw: Awaited<ReturnType<typeof startGateway>>;
	allowDir: string;
	getNow: () => number;
	emitted: ScheduleNotificationEvent[];
	maxAutoRounds?: number;
}) {
	const { runtime } = openRuntime({
		dbPath: opts.dbPath,
		models: opts.gw.models,
		defaultModel: opts.gw.model,
		defaultAuthSource: opts.gw.authSource,
		maxConcurrentRuns: 3,
		maxChildConcurrentRuns: 2,
		now: opts.getNow,
	});
	const memStore = new MemoryStore(runtime.getDatabase());
	const scheduler = new Scheduler(runtime.getDatabase(), {
		now: opts.getNow,
		defaultTimezone: "UTC",
		onNotify: (ev) => {
			opts.emitted.push(ev);
			return true;
		},
		onDispatchRun: (ctx) => {
			const res = runtime.submit(ctx.ownerSessionId, ctx.prompt, {
				runId: ctx.runtimeRunId,
				idempotent: true,
				inputKind: "notice",
				triggerChainId: ctx.runRecordId,
			});
			return { ok: true, status: res.status };
		},
		inspectChainRuns: (triggerChainId) =>
			runtime.listRunsByTriggerChain(triggerChainId).map((r) => ({
				sessionId: r.sessionId,
				runId: r.id,
				status: r.status,
				isChild: r.sessionId !== "sec-main",
				errorSummary: r.errorSummary,
			})),
		stopQueuedRun: (ownerSessionId, runtimeRunId) => {
			const existing = runtime.getRun(ownerSessionId, runtimeRunId);
			if (existing && existing.status === "queued") {
				runtime.stopRun(ownerSessionId, runtimeRunId);
			}
		},
	});
	const coordinator = new SecretaryCoordinator({
		runtime,
		capabilities: { hasFileList: true, hasFileRead: true, hasCalculate: false, schedulerEnabled: true },
		createWorkerBinding: () => ({
			tools: [
				createFileListTool({ readRoots: [opts.allowDir], writeRoots: [] }),
				createFileReadTool({ allowedRoots: [opts.allowDir] }),
			],
			model: opts.gw.model,
			authSource: opts.gw.authSource,
		}),
		secretaryBinding: { model: opts.gw.model, authSource: opts.gw.authSource },
		memory: { store: memStore, enabled: true },
		scheduler,
		maxAutoRounds: opts.maxAutoRounds ?? 6,
	});
	const sec = coordinator.ensureSecretarySession({ id: "sec-main" });
	coordinator.start();
	return { runtime, memStore, scheduler, coordinator, sec };
}

function getLastUserText(body: any): string {
	const items = Array.isArray(body?.input) ? body.input : [];
	for (let i = items.length - 1; i >= 0; i--) {
		const it = items[i];
		if (it?.role === "user") {
			const text =
				typeof it.content === "string"
					? it.content
					: Array.isArray(it.content)
						? it.content.map((c: any) => c.text ?? "").join("")
						: "";
			if (!text.startsWith("[CURRENT_TIME_VIEW · 非用户消息]")) return text;
		}
	}
	return "";
}

function hasToolNamed(body: any, name: string): boolean {
	return Array.isArray(body?.tools) && body.tools.some((t: any) => t.name === name);
}

function hasFunctionCall(body: any, name: string): boolean {
	return Array.isArray(body?.input) && body.input.some((it: any) => it?.type === "function_call" && it?.name === name);
}

describe("M7 Increment 2: Cron/Once × Run, independent trigger chains, quiet reporting, and reliability", () => {
	it("runs 7 consecutive autonomous Cron × Run cycles (real Worker file_read) with baseline notify, quiet suppression, change alert, history isolation, and working normal chat afterward", async () => {
		const dir = makeTempDir("mini-buddy-m7-7cycles-");
		const dataDir = path.join(dir, "data");
		fs.mkdirSync(dataDir);
		const targetFile = path.join(dataDir, "status.txt");
		fs.writeFileSync(targetFile, "v1", "utf8");
		const dbPath = path.join(dir, "rt.sqlite");

		let now = Date.parse("2026-12-29T09:00:00Z");
		const emitted: ScheduleNotificationEvent[] = [];
		let callCounter = 0;
		let workerFileReadCalls = 0;

		// Deterministic role-aware mock gateway inspecting current request context
		const gw = await startGateway((body, res) => {
			callCounter++;
			const id = `r_${callCounter}`;
			const isWorker = hasToolNamed(body, "file_read");
			const lastUser = getLastUserText(body);

			if (isWorker) {
				const workerOutputs = (Array.isArray(body?.input) ? body.input : []).filter(
					(it: any) => it?.type === "function_call_output",
				);
				if (workerOutputs.length === 0) {
					workerFileReadCalls++;
					sendToolCalls(res, [{ id: `wf_${callCounter}`, name: "file_read", args: { path: "status.txt" } }], id);
					return;
				}
				const outText = workerOutputs.map((it: any) => JSON.stringify(it.output ?? "")).join("\n");
				const match = outText.match(/v\d+/);
				sendText(res, `OBSERVED:${match?.[0] ?? "unknown"}`, id);
				return;
			}

			// Normal user turn after 7 cycles
			if (lastUser.includes("hello user")) {
				sendText(res, "user-reply-ok", id);
				return;
			}
			// Scheduled trigger run (first turn): delegate real Worker via session_create
			if (lastUser.includes("[SYSTEM_EVENT · SCHEDULED_RUN") && !lastUser.includes("CHILD_SESSION_UPDATE")) {
				if (!hasFunctionCall(body, "session_create")) {
					sendToolCalls(
						res,
						[
							{
								id: `sc_${callCounter}`,
								name: "session_create",
								args: { title: "watch", task: "Read status.txt and report OBSERVED:vX." },
							},
						],
						id,
					);
					return;
				}
				sendText(res, "delegated-quietly", id);
				return;
			}
			// Child Worker completion notice inside the scheduled trigger chain: read Worker, then schedule_report
			if (lastUser.includes("CHILD_SESSION_UPDATE")) {
				if (!hasFunctionCall(body, "session_read")) {
					const wrkMatch = lastUser.match(/wrk_[a-f0-9]+/);
					sendToolCalls(
						res,
						[{ id: `sr_${callCounter}`, name: "session_read", args: { sessionId: wrkMatch?.[0] } }],
						id,
					);
					return;
				}
				if (!hasFunctionCall(body, "schedule_report")) {
					const outputs = (Array.isArray(body?.input) ? body.input : [])
						.filter((it: any) => it?.type === "function_call_output")
						.map((it: any) => JSON.stringify(it.output ?? ""))
						.join("\n");
					const obsMatch = outputs.match(/OBSERVED:(v\d+)/);
					const observed = obsMatch?.[1] ?? "unknown";
					const promptText = Array.isArray(body?.input)
						? body.input
								.filter((it: any) => it?.role === "user")
								.map((it: any) =>
									typeof it.content === "string"
										? it.content
										: Array.isArray(it.content)
											? it.content.map((c: any) => c.text ?? "").join("")
											: "",
								)
								.join("\n")
						: "";
					const lastStateMatch = promptText.match(/"lastState":"([^"]*)"/);
					const lastState = lastStateMatch?.[1];
					const changed = lastState === undefined || lastState !== observed;
					sendToolCalls(
						res,
						[
							{
								id: `rep_${callCounter}`,
								name: "schedule_report",
								args: {
									outcome: changed ? "notify" : "quiet",
									summary: changed ? `status=${observed}` : `unchanged=${observed}`,
									observationState: observed,
								},
							},
						],
						id,
					);
					return;
				}
				sendText(res, "NO_CHANGE_INTERNAL_CHATTER", id);
				return;
			}

			sendText(res, "fallback", id);
		});

		const h = buildWiredHarness({ dbPath, gw, allowDir: dataDir, getNow: () => now, emitted, maxAutoRounds: 6 });
		try {
			const created = h.scheduler.create(
				h.sec.id,
				{
					name: "watch-status",
					kind: "cron",
					action: "run",
					cron: "*/10 * * * *",
					message: "Check status.txt; notify on baseline or change, otherwise quiet.",
				},
				hostAuth,
			);
			expect(created.ok).toBe(true);
			if (!created.ok) throw new Error(created.error);

			const fileByCycle = ["v1", "v1", "v1", "v1", "v1", "v2", "v2"];
			for (let cycle = 0; cycle < 7; cycle++) {
				fs.writeFileSync(targetFile, fileByCycle[cycle], "utf8");
				now += 10 * 60_000;
				const tick = h.scheduler.tick();
				expect(tick.dispatched).toHaveLength(1);
				await waitForSettled(h.runtime, h.coordinator, h.sec.id);
				h.scheduler.reconcileActiveRuns();
			}

			// Exactly 7 real Worker file_read calls executed across 7 autonomous cycles!
			expect(workerFileReadCalls).toBe(7);
			// Exactly 2 notifications emitted: cycle 1 baseline (v1) and cycle 6 change (v2)!
			expect(emitted.map((e) => e.message)).toEqual(["status=v1", "status=v2"]);

			const view = h.scheduler.get(h.sec.id, created.value.id, true)!;
			expect(view.lastState).toBe("v2");
			const runs = h.scheduler.store.listRunsForSchedule(created.value.id, h.sec.id, 20);
			expect(runs).toHaveLength(7);
			expect(runs.filter((r) => r.status === "delivered")).toHaveLength(2);
			expect(runs.filter((r) => r.status === "quiet")).toHaveLength(5);

			// User chain quota stayed completely clean (0 scheduled notice pollution!)
			expect(h.runtime.countConsecutiveNoticeRuns(h.sec.id, 10, undefined)).toBe(0);

			// Normal user chat still works & does NOT see quiet background run chatter!
			const reqIdxBeforeUser = gw.requests.length;
			h.coordinator.sendUserMessage(h.sec.id, "hello user");
			await waitForSettled(h.runtime, h.coordinator, h.sec.id);
			const userReqJson = JSON.stringify(gw.requests[reqIdxBeforeUser].input);
			expect(userReqJson).not.toContain("NO_CHANGE_INTERNAL_CHATTER");
			expect(userReqJson).not.toContain("delegated-quietly");
			expect(h.runtime.getLatestRun(h.sec.id)?.resultText).toBe("user-reply-ok");

			// Scheduled runs never attached originMessageId to an unrelated user message
			const schedRuns = h.runtime.listRuns(h.sec.id).filter((r) => r.triggerChainId !== undefined);
			expect(schedRuns.length).toBeGreaterThanOrEqual(14); // 7 triggers + 7 worker completions
			expect(schedRuns.every((r) => r.originMessageId === undefined)).toBe(true);
		} finally {
			h.scheduler.stop();
			h.coordinator.stop();
			await h.runtime.close();
			await gw.close();
		}
	});

	it("bounds a single runaway trigger chain without affecting the next cycle or normal user chain, and blocks quiet on failure", async () => {
		const dir = makeTempDir("mini-buddy-m7-bounds-");
		const dataDir = path.join(dir, "data");
		fs.mkdirSync(dataDir);
		const dbPath = path.join(dir, "rt.sqlite");

		let now = Date.parse("2026-12-29T09:00:00Z");
		const emitted: ScheduleNotificationEvent[] = [];
		const gw = await startGateway((_body, res, idx) => {
			sendText(res, `ok_${idx}`, `r_${idx}`);
		});

		const h = buildWiredHarness({ dbPath, gw, allowDir: dataDir, getNow: () => now, emitted, maxAutoRounds: 2 });
		try {
			// Simulate a runaway chain A with 2 consecutive notice runs -> child event in chain A MUST be suppressed!
			h.runtime.submit(h.sec.id, "sched A run 1", {
				runId: "srun_a_1",
				inputKind: "notice",
				triggerChainId: "chain_a",
			});
			await waitForSettled(h.runtime, h.coordinator, h.sec.id);
			h.runtime.submit(h.sec.id, "sched A run 2", {
				runId: "srun_a_2",
				inputKind: "notice",
				triggerChainId: "chain_a",
			});
			await waitForSettled(h.runtime, h.coordinator, h.sec.id);

			const wrkA = h.runtime.createSession({
				id: "wrk-a",
				role: "worker",
				parentSessionId: h.sec.id,
				tools: [],
				model: gw.model,
				authSource: gw.authSource,
			});
			h.runtime.submit(wrkA.id, "extra child A", { runId: "wrun_a_3", triggerChainId: "chain_a" });
			await h.runtime.waitForSessionIdle(wrkA.id);
			const deliveryA = h.coordinator.deliverPending(h.sec.id);
			expect(deliveryA.suppressedLimit).toHaveLength(1);
			expect(deliveryA.suppressedLimit[0].childRunId).toBe("wrun_a_3");

			// Chain B (next cycle) is completely unaffected!
			const wrkB = h.runtime.createSession({
				id: "wrk-b",
				role: "worker",
				parentSessionId: h.sec.id,
				tools: [],
				model: gw.model,
				authSource: gw.authSource,
			});
			h.runtime.submit(wrkB.id, "child B", { runId: "wrun_b_1", triggerChainId: "chain_b" });
			await h.runtime.waitForSessionIdle(wrkB.id);
			h.coordinator.deliverPending(h.sec.id);
			await waitFor(
				() => h.runtime.listRuns(h.sec.id).some((r) => r.triggerChainId === "chain_b" && r.inputKind === "notice"),
				"chain_b notice delivered",
			);
			await h.runtime.waitForSessionIdle(h.sec.id);

			// Normal user chain (triggerChainId = undefined) is completely unaffected!
			const wrkUser = h.runtime.createSession({
				id: "wrk-user",
				role: "worker",
				parentSessionId: h.sec.id,
				tools: [],
				model: gw.model,
				authSource: gw.authSource,
			});
			h.runtime.submit(wrkUser.id, "user child", { runId: "wrun_u_1" });
			await h.runtime.waitForSessionIdle(wrkUser.id);
			h.coordinator.deliverPending(h.sec.id);
			await waitFor(
				() => h.runtime.listRuns(h.sec.id).some((r) => r.triggerChainId === undefined && r.inputKind === "notice"),
				"user chain notice delivered",
			);
			await h.runtime.waitForSessionIdle(h.sec.id);

			// Verify quiet rejected when child Worker failed, and state_epoch cleared when message updated
			const sch = h.scheduler.create(
				h.sec.id,
				{ name: "s", kind: "cron", action: "run", cron: "*/10 * * * *", message: "cond1" },
				hostAuth,
			);
			if (!sch.ok) throw new Error(sch.error);
			now += 10 * 60_000;
			const occId = h.scheduler.tick().dispatched[0];
			expect(occId).toBeTruthy();

			// Inject a failed child run in this chain
			const wFail = h.runtime.createSession({
				id: "wrk-fail",
				role: "worker",
				parentSessionId: h.sec.id,
				tools: [],
				model: gw.model,
				authSource: gw.authSource,
			});
			const failRun = h.runtime.submit(wFail.id, "fail task", { runId: "wrun_fail", triggerChainId: occId });
			h.runtime.stopRun(wFail.id, failRun.runId);
			await h.runtime.waitForSessionIdle(wFail.id);
			await h.runtime.waitForSessionIdle(h.sec.id);

			const quietRejected = h.scheduler.reportOutcome(h.sec.id, occId, {
				outcome: "quiet",
				summary: "trying to hide failure",
			});
			expect(quietRejected.ok).toBe(false);
			if (!quietRejected.ok) expect(quietRejected.code).toBe("INVALID_QUIET_OUTCOME");

			// Updating schedule message bumps state_epoch and clears old state; old epoch report cannot overwrite it!
			const upd = h.scheduler.update(h.sec.id, { id: sch.value.id, message: "cond2" }, hostAuth);
			expect(upd.ok).toBe(true);
			if (!upd.ok) throw new Error(upd.error);
			expect(upd.value.stateEpoch).toBe(2);
			const notifyOldEpoch = h.scheduler.reportOutcome(h.sec.id, occId, {
				outcome: "notify",
				summary: "failed worker",
				observationState: "stale-state-v1",
			});
			expect(notifyOldEpoch.ok).toBe(true);
			if (notifyOldEpoch.ok) expect(notifyOldEpoch.value.observationSaved).toBe(false);
			expect(h.scheduler.get(h.sec.id, sch.value.id)?.lastState).toBeUndefined();
		} finally {
			h.scheduler.stop();
			h.coordinator.stop();
			await h.runtime.close();
			await gw.close();
		}
	});

	it("handles crash windows A/B, missed once run skip, overlap skip, unsettled -> uncertain, pause cancels queued run, and v1->v2 DB migration", async () => {
		const dir = makeTempDir("mini-buddy-m7-handoff-");
		const dbPath = path.join(dir, "mig.sqlite");

		// 1) Seed an Increment 1 schema DB (CHECK action IN ('notify')) with an existing reminder
		const rawV1 = new DatabaseSync(dbPath);
		rawV1.exec(`
			CREATE TABLE scheduler_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO scheduler_schema_meta VALUES ('schema_version', '1');
			CREATE TABLE schedules (
				id TEXT PRIMARY KEY, owner_session_id TEXT NOT NULL, name TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('once', 'cron')),
				action TEXT NOT NULL CHECK (action IN ('notify')),
				at_ms INTEGER, cron_expr TEXT, timezone TEXT NOT NULL, message TEXT NOT NULL,
				enabled INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
				next_run_at_ms INTEGER, last_scheduled_for_ms INTEGER, last_wall_clock_key TEXT,
				last_delivered_at_ms INTEGER, missed_count INTEGER NOT NULL DEFAULT 0,
				last_missed_at_ms INTEGER, create_mutation_id TEXT UNIQUE,
				created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
				completed_at INTEGER, cancelled_at INTEGER
			);
			INSERT INTO schedules (id, owner_session_id, name, kind, action, at_ms, timezone, message, enabled, revision, next_run_at_ms, missed_count, created_at, updated_at)
			VALUES ('sch_v1', 'sec-main', 'old', 'once', 'notify', 9999999999999, 'UTC', 'keep me', 1, 1, 9999999999999, 0, 1, 1);
			CREATE TABLE schedule_runs (
				id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
				owner_session_id TEXT NOT NULL, revision INTEGER NOT NULL, scheduled_for_ms INTEGER NOT NULL,
				wall_clock_key TEXT,
				status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'uncertain', 'skipped_missed', 'skipped_paused', 'cancelled')),
				delayed INTEGER NOT NULL DEFAULT 0, missed_count INTEGER, missed_from_ms INTEGER, missed_to_ms INTEGER,
				attempt_at_ms INTEGER NOT NULL, delivered_at_ms INTEGER, detail TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
				UNIQUE(schedule_id, scheduled_for_ms)
			);
		`);
		rawV1.close();

		let now = Date.parse("2026-12-29T09:00:00Z");
		const emitted: ScheduleNotificationEvent[] = [];
		const stoppedRuns: string[] = [];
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
			stopQueuedRun: (_owner, rtId) => {
				stoppedRuns.push(rtId);
			},
		});
		try {
			// Migrated v1 row preserved!
			expect(sched.get("sec-main", "sch_v1")?.message).toBe("keep me");

			// Missed once `run` is skipped (never blindly replayed)
			const onceRun = sched.create(
				"sec-main",
				{ name: "once-r", kind: "once", action: "run", at: "2026-12-29 09:05:00", message: "do it" },
				hostAuth,
			);
			if (!onceRun.ok) throw new Error(onceRun.error);
			now = Date.parse("2026-12-29T09:10:00Z");
			const missedOnce = sched.tick();
			expect(missedOnce.skippedMissed).toHaveLength(1);
			expect(missedOnce.dispatched).toHaveLength(0);

			// Cron `run` overlap skip when prior run still active
			const cronRun = sched.create(
				"sec-main",
				{ name: "cron-r", kind: "cron", action: "run", cron: "*/10 * * * *", message: "poll" },
				hostAuth,
			);
			if (!cronRun.ok) throw new Error(cronRun.error);
			now = Date.parse("2026-12-29T09:20:00Z");
			const t1 = sched.tick();
			expect(t1.dispatched).toHaveLength(1);
			const occ1 = t1.dispatched[0];

			now = Date.parse("2026-12-29T09:30:00Z");
			const t2 = sched.tick();
			expect(t2.skippedBusy).toHaveLength(1);
			expect(t2.dispatched).toHaveLength(0);

			// If run completes without schedule_report -> marked uncertain (NOT quiet) + visible alert
			chainState.set(occ1, [{ sessionId: "sec-main", runId: `sched_${occ1}`, status: "completed", isChild: false }]);
			sched.reconcileActiveRuns();
			expect(sched.store.getRunById(occ1, "sec-main")?.status).toBe("uncertain");
			expect(
				emitted.some((e) => e.severity === "error" && formatNotificationLine(e).includes("SCHEDULE_FAILED")),
			).toBe(true);

			// Crash Window A: pending run with NO Runtime row -> skipped_missed
			runtime
				.getDatabase()
				.prepare(
					`INSERT INTO schedule_runs (id, schedule_id, owner_session_id, revision, state_epoch, action, runtime_run_id, scheduled_for_ms, status, delayed, attempt_at_ms, created_at, updated_at)
				 VALUES ('srun_winA', ?, 'sec-main', 1, 1, 'run', 'sched_srun_winA', ?, 'pending', 0, ?, ?, ?)`,
				)
				.run(cronRun.value.id, now - 5000, now, now, now);

			// Crash Window B: pending run WITH existing Runtime row -> recovered to dispatched
			runtime
				.getDatabase()
				.prepare(
					`INSERT INTO schedule_runs (id, schedule_id, owner_session_id, revision, state_epoch, action, runtime_run_id, scheduled_for_ms, status, delayed, attempt_at_ms, created_at, updated_at)
				 VALUES ('srun_winB', ?, 'sec-main', 1, 1, 'run', 'sched_srun_winB', ?, 'pending', 0, ?, ?, ?)`,
				)
				.run(cronRun.value.id, now - 4000, now, now, now);
			chainState.set("srun_winB", [
				{ sessionId: "sec-main", runId: "sched_srun_winB", status: "queued", isChild: false },
			]);

			sched.reconcileActiveRuns();
			expect(sched.store.getRunById("srun_winA", "sec-main")?.status).toBe("skipped_missed");
			expect(sched.store.getRunById("srun_winB", "sec-main")?.status).toBe("dispatched");

			// Pausing schedule requests best-effort stop for dispatched runtimeRunId
			sched.update("sec-main", { id: cronRun.value.id, enabled: false }, hostAuth);
			expect(stoppedRuns).toContain("sched_srun_winB");
		} finally {
			sched.stop();
			await runtime.close();
		}
	});

	it("executes a real CLI subprocess scheduled Run with Worker file_read, emits only SCHEDULE_REPORT on notify, and emits nothing on quiet", async () => {
		const dir = makeTempDir("mini-buddy-m7-cli-run-");
		const dataDir = path.join(dir, "data");
		fs.mkdirSync(dataDir);
		fs.writeFileSync(path.join(dataDir, "note.txt"), "delta-42", "utf8");
		const dbPath = path.join(dir, "cli-run.sqlite");

		let n = 0;
		const gw = await startGateway((body, res) => {
			n++;
			const id = `cli_${n}`;
			const isWorker = hasToolNamed(body, "file_read");
			const json = JSON.stringify(body.input ?? "");
			const lastUser = getLastUserText(body);

			if (isWorker) {
				if (!json.includes("function_call_output")) {
					sendToolCalls(res, [{ id: `wf_${n}`, name: "file_read", args: { path: "note.txt" } }], id);
					return;
				}
				sendText(res, "READ:delta-42", id);
				return;
			}
			if (lastUser.includes("[SYSTEM_EVENT · SCHEDULED_RUN") && !lastUser.includes("CHILD_SESSION_UPDATE")) {
				if (!hasFunctionCall(body, "session_create")) {
					sendToolCalls(
						res,
						[{ id: `sc_${n}`, name: "session_create", args: { title: "read-note", task: "Read note.txt" } }],
						id,
					);
					return;
				}
				sendText(res, "HIDDEN_INTERMEDIATE_PROSE", id);
				return;
			}
			if (lastUser.includes("CHILD_SESSION_UPDATE")) {
				if (!hasFunctionCall(body, "session_read")) {
					const wrkId = lastUser.match(/wrk_[a-f0-9]+/)?.[0];
					sendToolCalls(res, [{ id: `sr_${n}`, name: "session_read", args: { sessionId: wrkId } }], id);
					return;
				}
				if (!hasFunctionCall(body, "schedule_report")) {
					const isQuiet = json.includes("quiet-check");
					sendToolCalls(
						res,
						[
							{
								id: `rep_${n}`,
								name: "schedule_report",
								args: {
									outcome: isQuiet ? "quiet" : "notify",
									summary: isQuiet ? "no-change" : "found delta-42",
									observationState: "delta-42",
								},
							},
						],
						id,
					);
					return;
				}
				sendText(res, "HIDDEN_FINAL_CHATTER", id);
				return;
			}
			sendText(res, "unused", id);
		});

		try {
			const addNotify = await runNodeAsync([
				"src/dev/secretary.ts",
				"--db",
				dbPath,
				"--session-id",
				"sec-cli-run",
				"--schedule-add",
				"--schedule-action",
				"run",
				"--schedule-name",
				"notify-check",
				"--schedule-message",
				"check note.txt and notify",
				"--schedule-after-ms",
				"400",
			]);
			expect(addNotify.status, addNotify.stderr).toBe(0);

			const addQuiet = await runNodeAsync([
				"src/dev/secretary.ts",
				"--db",
				dbPath,
				"--session-id",
				"sec-cli-run",
				"--schedule-add",
				"--schedule-action",
				"run",
				"--schedule-name",
				"quiet-check",
				"--schedule-message",
				"quiet-check note.txt",
				"--schedule-after-ms",
				"1200",
			]);
			expect(addQuiet.status, addQuiet.stderr).toBe(0);

			const child = spawn(
				process.execPath,
				[
					"src/dev/secretary.ts",
					"--db",
					dbPath,
					"--session-id",
					"sec-cli-run",
					"--allow-dir",
					dataDir,
					"--no-api-key",
					"--base-url",
					gw.baseUrl,
					"--model",
					"mock-model",
				],
				{ stdio: ["pipe", "pipe", "pipe"] },
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (d) => {
				stdout += String(d);
			});
			child.stderr.on("data", (d) => {
				stderr += String(d);
			});

			try {
				await waitForOutput(() => stdout, "mini-buddy secretary ready");
				await waitForOutput(() => stdout, "found delta-42");
				expect(stdout).toContain("[SCHEDULE_REPORT ·");
				expect(stdout).not.toContain("HIDDEN_INTERMEDIATE_PROSE");
				expect(stdout).not.toContain("HIDDEN_FINAL_CHATTER");
				expect(stderr).not.toContain("run.started");

				// Wait for the quiet check to settle and confirm zero extra stdout output!
				const pollDeadline = Date.now() + 10_000;
				while (Date.now() < pollDeadline) {
					child.stdin.write("/schedules all\n");
					await new Promise((r) => setTimeout(r, 250));
					if (stdout.includes('"status": "quiet"')) break;
				}
				expect(stdout).toContain('"status": "quiet"');
				expect(stdout).not.toMatch(/\[SCHEDULE_REPORT[^\n]*quiet-check/);

				child.stdin.write("/exit\n");
				const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
				expect(code, stderr).toBe(0);
			} finally {
				if (child.exitCode === null) {
					const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
					child.kill();
					await closed;
				}
			}
		} finally {
			await gw.close();
		}
	}, 30_000);
});
