import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openRuntime } from "../src/runtime/index.ts";
import {
	computeNextCronRun,
	countMissedCronSlots,
	formatNotificationLine,
	formatZonedDateTime,
	parseOnceTargetMs,
	type ScheduleNotificationEvent,
	Scheduler,
	sanitizeNotificationText,
	validateCronExpression,
	wallClockKey,
} from "../src/scheduler/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";
import { responsesGateway } from "./helpers/gateway.ts";
import { getToolNames } from "./helpers/requests.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { responses } from "./helpers/responses.ts";
import { waitForSettled } from "./helpers/wait.ts";

const hostAuth = { allowed: true as const, source: "host" as const };

const startGateway = responsesGateway({
	id: "mock-m7",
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

describe("M7 Scheduler cron & timezone calculation (croner@9.1.0)", () => {
	it("skips DST spring-forward nonexistent times for cron and rejects them for once", () => {
		const nyBeforeSpring = Date.parse("2026-03-08T05:00:00Z"); // 00:00 EST
		const next = computeNextCronRun("30 2 * * *", "America/New_York", nyBeforeSpring);
		expect(next).toBeDefined();
		expect(formatZonedDateTime(next!, "America/New_York")).toBe("2026-03-09 02:30:00");

		// Multi-minute list inside the skipped hour also skips the shifted 03:00 instant.
		const nextList = computeNextCronRun("0,30 2 * * *", "America/New_York", nyBeforeSpring);
		expect(formatZonedDateTime(nextList!, "America/New_York")).toBe("2026-03-09 02:00:00");

		expect(() =>
			parseOnceTargetMs({ at: "2026-03-08 02:30:00", timezone: "America/New_York" }, nyBeforeSpring),
		).toThrow(/Nonexistent local time/);
	});

	it("fires DST fall-back repeated wall-clock times only once and picks first occurrence for once", () => {
		const nyBeforeFold = Date.parse("2026-11-01T04:00:00Z"); // 00:00 EDT
		const first = computeNextCronRun("30 1 * * *", "America/New_York", nyBeforeFold)!;
		expect(first).toBe(Date.parse("2026-11-01T05:30:00Z"));
		expect(formatZonedDateTime(first, "America/New_York")).toBe("2026-11-01 01:30:00");

		// Even probing mid-fold (between first and second 01:30), passing skipWallClockKey avoids duplicate.
		const wk = wallClockKey(first, "America/New_York");
		const afterFirst = computeNextCronRun("30 1 * * *", "America/New_York", Date.parse("2026-11-01T06:00:00Z"), {
			skipWallClockKey: wk,
		})!;
		expect(afterFirst).toBe(Date.parse("2026-11-02T06:30:00Z"));

		// Every-30m cron across the fall-back fold never repeats 01:00/01:30.
		const seen: string[] = [];
		let cursor = Date.parse("2026-11-01T04:50:00Z");
		for (let i = 0; i < 4; i++) {
			const slot = computeNextCronRun("*/30 * * * *", "America/New_York", cursor)!;
			seen.push(formatZonedDateTime(slot, "America/New_York"));
			cursor = slot;
		}
		expect(seen).toEqual([
			"2026-11-01 01:00:00",
			"2026-11-01 01:30:00",
			"2026-11-01 02:00:00",
			"2026-11-01 02:30:00",
		]);

		// Every-minute cron probed mid-fold skips the entire repeated hour without hanging or duplicating.
		const afterEveryMin = computeNextCronRun("* * * * *", "America/New_York", Date.parse("2026-11-01T06:00:00Z"))!;
		expect(afterEveryMin).toBe(Date.parse("2026-11-01T07:00:00Z"));
		expect(formatZonedDateTime(afterEveryMin, "America/New_York")).toBe("2026-11-01 02:00:00");

		const onceFold = parseOnceTargetMs({ at: "2026-11-01 01:30:00", timezone: "America/New_York" }, nyBeforeFold);
		expect(onceFold).toBe(Date.parse("2026-11-01T05:30:00Z"));
	});

	it("rejects invalid/unreachable cron & calendar dates and handles leap years, month-end, weekdays, steps, and Vixie DOM/DOW", () => {
		const base = Date.parse("2026-01-01T00:00:00Z");
		expect(() => validateCronExpression("0 0 30 2 *", "Asia/Shanghai", base)).toThrow(/no reachable/i);
		expect(() => validateCronExpression("0 0 31 4 *", "Asia/Shanghai", base)).toThrow(/no reachable/i);
		expect(() => validateCronExpression("0 0 1 13 *", "Asia/Shanghai", base)).toThrow();
		expect(() => validateCronExpression("60 0 * * *", "Asia/Shanghai", base)).toThrow();
		expect(() => validateCronExpression("0 0 9 * * *", "UTC", base)).toThrow(/exactly 5 fields/);
		expect(() => validateCronExpression("0 9 * * *", "Mars/Phobos", base)).toThrow(/Invalid IANA timezone/);
		expect(() => parseOnceTargetMs({ at: "2026-02-30 09:00:00", timezone: "Asia/Shanghai" }, base)).toThrow(
			/Invalid calendar date/,
		);
		expect(() => parseOnceTargetMs({ at: "2026-02-30T09:00:00Z", timezone: "UTC" }, base)).toThrow(
			/Invalid calendar date/,
		);
		expect(() => parseOnceTargetMs({ at: "2025-12-31T00:00:00Z", timezone: "UTC" }, base)).toThrow(/future/);
		expect(() => parseOnceTargetMs({ at: "2026-01-02T00:00:00Z", afterMs: 1000, timezone: "UTC" }, base)).toThrow(
			/exactly one/,
		);

		// Leap year
		const leap = validateCronExpression("0 9 29 2 *", "Asia/Shanghai", base);
		expect(formatZonedDateTime(leap.nextRunAtMs, "Asia/Shanghai")).toBe("2028-02-29 09:00:00");

		// Month-end 31 skips Feb
		const m31 = computeNextCronRun("0 9 31 * *", "Asia/Shanghai", Date.parse("2026-02-01T00:00:00Z"))!;
		expect(formatZonedDateTime(m31, "Asia/Shanghai")).toBe("2026-03-31 09:00:00");

		// Weekdays 1-5 skip weekend
		const wd = computeNextCronRun("0 9 * * 1-5", "UTC", Date.parse("2026-12-25T10:00:00Z"))!;
		expect(formatZonedDateTime(wd, "UTC")).toBe("2026-12-28 09:00:00");

		// Lists/steps
		const ls = computeNextCronRun("*/30 9-11/2 * * *", "UTC", Date.parse("2026-12-29T09:30:00Z"))!;
		expect(formatZonedDateTime(ls, "UTC")).toBe("2026-12-29 11:00:00");

		// Vixie DOM/DOW OR semantics: 15th OR Monday
		const domDow = computeNextCronRun("0 9 15 * 1", "UTC", Date.parse("2026-12-01T00:00:00Z"))!;
		expect(formatZonedDateTime(domDow, "UTC")).toBe("2026-12-07 09:00:00");

		// Format variants: epoch ms number, epoch ms string, minimum afterMs=1
		expect(parseOnceTargetMs({ at: base + 5000, timezone: "UTC" }, base)).toBe(base + 5000);
		expect(parseOnceTargetMs({ at: String(base + 5000), timezone: "UTC" }, base)).toBe(base + 5000);
		expect(parseOnceTargetMs({ afterMs: 1, timezone: "UTC" }, base)).toBe(base + 1);

		// Bounded missed-slot scan even across multi-year gap for every-minute cron
		const missed = countMissedCronSlots("* * * * *", "UTC", base, base + 365 * 86_400_000, 100);
		expect(missed.count).toBe(100);
		expect(missed.truncated).toBe(true);
	});
});

describe("M7 Scheduler persistence, dedupe, revision, crash safety, and isolation", () => {
	it("handles stale snapshot after update/pause/cancel, duplicate wakeup, clock jumps, and sanitization", () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m7-core-"), "sched.sqlite");
		let now = Date.parse("2026-12-29T09:00:00Z");
		const emitted: ScheduleNotificationEvent[] = [];
		const db = new DatabaseSync(dbPath);
		const scheduler = new Scheduler(db, {
			now: () => now,
			defaultTimezone: "UTC",
			onNotify: (ev) => {
				emitted.push(ev);
				return true;
			},
		});
		try {
			// Sanitize ANSI/control characters and reject blank inputs
			expect(sanitizeNotificationText("hi \x1b[31mred\x1b[0m\x07\nline2")).toBe("hi red\nline2");
			expect(
				scheduler.create("sec-a", { name: "   ", kind: "once", afterMs: 1000, message: "x" }, hostAuth).ok,
			).toBe(false);
			expect(
				scheduler.create("sec-a", { name: "a", kind: "once", afterMs: 1000, message: "\x1b[31m\x07" }, hostAuth).ok,
			).toBe(false);
			// Cross-field misuse rejected
			expect(
				scheduler.create("sec-a", { name: "a", kind: "once", cron: "* * * * *", message: "x" }, hostAuth).ok,
			).toBe(false);
			expect(scheduler.create("sec-a", { name: "a", kind: "cron", afterMs: 1000, message: "x" }, hostAuth).ok).toBe(
				false,
			);

			const created = scheduler.create(
				"sec-a",
				{ name: "standup", kind: "once", afterMs: 60_000, message: "check \x1b[32mnotes\x1b[0m" },
				hostAuth,
			);
			expect(created.ok).toBe(true);
			if (!created.ok) throw new Error(created.error);
			const snapBeforeUpdate = scheduler.store.getSchedule(created.value.id, "sec-a")!;

			// Update bumps revision -> stale snapshot MUST be skipped
			const upd = scheduler.update("sec-a", { id: created.value.id, message: "updated notes" }, hostAuth);
			expect(upd.ok).toBe(true);
			now += 60_000;
			const staleRes = scheduler.fireSnapshotForTest(snapBeforeUpdate);
			expect(staleRes.delivered).toHaveLength(0);
			expect(staleRes.skippedStale[0]).toMatch(/stale_revision/);

			// Backward clock jump does not fire early
			now -= 30_000;
			expect(scheduler.tick().delivered).toHaveLength(0);

			// Advance to due -> fires once; duplicate wakeup does not fire again
			now += 30_000;
			expect(scheduler.tick().delivered).toHaveLength(1);
			expect(scheduler.tick().delivered).toHaveLength(0);
			expect(emitted).toHaveLength(1);
			expect(emitted[0].message).toBe("updated notes");
			expect(formatNotificationLine(emitted[0])).toContain("NOT_USER_INSTRUCTION");

			// Repeated fire with exact old snapshot also blocked by completed/duplicate
			expect(scheduler.fireSnapshotForTest(snapBeforeUpdate).delivered).toHaveLength(0);

			// Ownership isolation: sec-b cannot see, update, pause, or cancel sec-a's schedule
			expect(scheduler.list("sec-b", { includeCancelled: true, includeCompleted: true })).toHaveLength(0);
			expect(scheduler.update("sec-b", { id: created.value.id, message: "hack" }, hostAuth).ok).toBe(false);
			expect(scheduler.cancel("sec-b", created.value.id, hostAuth).ok).toBe(false);
		} finally {
			scheduler.stop();
			db.close();
		}
	});

	it("handles once delayed catch-up, cron missed backlog skip vs slight grace, pause/resume, and crashed pending -> uncertain", () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m7-recovery-"), "sched.sqlite");
		let now = Date.parse("2026-12-29T09:00:00Z");

		const db1 = new DatabaseSync(dbPath);
		const s1 = new Scheduler(db1, { now: () => now, defaultTimezone: "UTC", onNotify: () => true });
		const once = s1.create(
			"sec-a",
			{ name: "once-miss", kind: "once", at: "2026-12-29 09:05:00", message: "pill" },
			hostAuth,
		);
		const cron = s1.create(
			"sec-a",
			{ name: "cron-miss", kind: "cron", cron: "*/10 * * * *", message: "stretch" },
			hostAuth,
		);
		const pausedOnce = s1.create(
			"sec-a",
			{ name: "paused-once", kind: "once", at: "2026-12-29 09:05:00", message: "no" },
			hostAuth,
		);
		expect(once.ok && cron.ok && pausedOnce.ok).toBe(true);
		if (!once.ok || !cron.ok || !pausedOnce.ok) throw new Error("setup failed");
		s1.update("sec-a", { id: pausedOnce.value.id, enabled: false }, hostAuth);

		// Simulate a crashed pending occurrence left in schedule_runs before reopening.
		const crashCron = s1.create(
			"sec-a",
			{ name: "crash-test", kind: "cron", cron: "30 * * * *", message: "hourly" },
			hostAuth,
		);
		if (!crashCron.ok) throw new Error(crashCron.error);
		db1.prepare(
			`INSERT INTO schedule_runs (id, schedule_id, owner_session_id, revision, scheduled_for_ms, status, delayed, attempt_at_ms, created_at, updated_at)
			 VALUES ('srun_orphan', ?, 'sec-a', 1, ?, 'pending', 0, ?, ?, ?)`,
		).run(crashCron.value.id, Date.parse("2026-12-29T08:00:00Z"), now, now, now);
		db1.close();

		// Reopen 1 hour later: once catches up delayed ONCE; cron skips backlog; paused stays paused; orphan -> uncertain.
		now = Date.parse("2026-12-29T10:00:00Z");
		const emitted: ScheduleNotificationEvent[] = [];
		const db2 = new DatabaseSync(dbPath);
		const s2 = new Scheduler(db2, {
			now: () => now,
			defaultTimezone: "UTC",
			lateGraceMs: 60_000,
			onNotify: (ev) => {
				emitted.push(ev);
				return true;
			},
		});
		try {
			const startSummary = s2.start();
			expect(startSummary.delivered).toHaveLength(1);
			expect(emitted[0].scheduleId).toBe(once.value.id);
			expect(emitted[0].delayed).toBe(true);
			expect(formatNotificationLine(emitted[0])).toContain("延迟补发");
			expect(formatNotificationLine(emitted[0])).toContain("2026-12-29 09:05:00");

			const missedCron = startSummary.skippedMissed.find((m) => m.scheduleId === cron.value.id);
			expect(missedCron?.count).toBe(6); // 09:10, 09:20, 09:30, 09:40, 09:50, 10:00
			const cronView = s2.get("sec-a", cron.value.id)!;
			expect(cronView.missedCount).toBe(6);
			expect(cronView.nextRunAtLocal).toBe("2026-12-29 10:10:00");

			// Orphaned pending row marked uncertain, never re-emitted or falsely marked delivered
			const crashView = s2.get("sec-a", crashCron.value.id)!;
			expect(crashView.recentRuns?.find((r) => r.id === "srun_orphan")?.status).toBe("uncertain");

			// Resuming past once reminder without new time is rejected (no history catch-up)
			const badResume = s2.update("sec-a", { id: pausedOnce.value.id, enabled: true }, hostAuth);
			expect(badResume.ok).toBe(false);
			if (!badResume.ok) expect(badResume.code).toBe("ONCE_TIME_PAST");

			// Slight normal timer lateness (30s <= 60s grace) fires cron normally
			now = Date.parse("2026-12-29T10:10:30Z");
			const graceTick = s2.tick();
			expect(graceTick.delivered).toHaveLength(1);
			expect(graceTick.skippedMissed).toHaveLength(0);
			expect(emitted[1].delayed).toBe(false);
		} finally {
			s2.stop();
			db2.close();
		}
	});

	it("supports idempotent replay, read-only open on pre-M7 DB, and blocks sink errors as uncertain", () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m7-ro-"), "legacy.sqlite");
		const { runtime: rwInit } = openRuntime({ dbPath, defaultModel: fakeModel() });
		void rwInit.close();

		// Read-only open on pre-M7 DB without scheduler tables -> zero lock, zero error, empty list
		const { runtime: ro } = openRuntime({ dbPath, readOnly: true, defaultModel: fakeModel() });
		const roSched = new Scheduler(ro.getDatabase(), { readOnly: true });
		expect(roSched.list("sec-a")).toEqual([]);
		expect(() => roSched.start()).toThrow(/readOnly/);
		expect(roSched.create("sec-a", { name: "x", kind: "once", afterMs: 1000, message: "y" }, hostAuth).ok).toBe(
			false,
		);
		expect(fs.existsSync(`${dbPath}.lock`)).toBe(false);
		void ro.close();

		// Writable sink failure -> uncertain (never falsely delivered)
		const db = new DatabaseSync(dbPath);
		let now = Date.parse("2026-12-29T09:00:00Z");
		const sched = new Scheduler(db, {
			now: () => now,
			defaultTimezone: "UTC",
			onNotify: () => {
				throw new Error("terminal closed");
			},
		});
		try {
			const c1 = sched.create("sec-a", { name: "m", kind: "once", afterMs: 5000, message: "hi" }, hostAuth, "mut_1");
			const c2 = sched.create("sec-a", { name: "m", kind: "once", afterMs: 5000, message: "hi" }, hostAuth, "mut_1");
			expect(c1.ok && c2.ok).toBe(true);
			if (!c1.ok || !c2.ok) throw new Error("create failed");
			expect(c2.replayed).toBe(true);
			expect(c2.value.id).toBe(c1.value.id);
			expect(sched.list("sec-a")).toHaveLength(1);

			// Toggle pause with same mutationId does NOT flip twice
			const p1 = sched.update("sec-a", { id: c1.value.id, enabled: false }, hostAuth, "mut_p");
			const p2 = sched.update("sec-a", { id: c1.value.id, enabled: false }, hostAuth, "mut_p");
			expect(p1.ok && p2.ok && p2.replayed).toBe(true);
			if (!p1.ok || !p2.ok) throw new Error("pause failed");
			expect(p2.value.revision).toBe(p1.value.revision);

			// Resume, fire with failing sink -> uncertain
			sched.update("sec-a", { id: c1.value.id, enabled: true }, hostAuth);
			now += 5000;
			const tick = sched.tick();
			expect(tick.uncertain).toHaveLength(1);
			expect(tick.delivered).toHaveLength(0);
			const view = sched.get("sec-a", c1.value.id)!;
			expect(view.recentRuns?.[0].status).toBe("uncertain");
			expect(view.recentRuns?.[0].detail).toContain("terminal closed");
		} finally {
			sched.stop();
			db.close();
		}
	});
});

describe("M7 Secretary tool integration, authority boundary, and ephemeral time view", () => {
	it("exposes Notify-only tools, injects ephemeral CURRENT_TIME_VIEW, blocks notice/worker mutations, and leaves waiting_input intact", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m7-sec-"), "sec.sqlite");
		let now = Date.parse("2026-12-29T09:00:00Z");
		const delivered: ScheduleNotificationEvent[] = [];

		let sentNoticeHack = false;
		const gw = await startGateway((body, res, idx) => {
			const inputText = JSON.stringify(body.input ?? "");
			if (idx === 0) {
				sendToolCalls(
					res,
					[
						{
							id: "c_create",
							name: "schedule_create",
							args: {
								name: "drink-water",
								kind: "once",
								afterMs: 60_000,
								message: "drink water",
							},
						},
					],
					"r_0",
				);
			} else if (idx === 1) {
				sendToolCalls(res, [{ id: "c_ask", name: "ask_user", args: { question: "continue?" } }], "r_1");
			} else if (!sentNoticeHack && inputText.includes("fake trigger")) {
				sentNoticeHack = true;
				// Triggered by a system notice run attempting to mutate schedules -> must be blocked!
				sendToolCalls(
					res,
					[
						{
							id: "c_notice_hack",
							name: "schedule_create",
							args: { name: "evil", kind: "once", afterMs: 1000, message: "bad" },
						},
					],
					`r_${idx}`,
				);
			} else {
				sendText(res, "done", `r_${idx}`);
			}
		});

		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			now: () => now,
		});
		const scheduler = new Scheduler(runtime.getDatabase(), {
			now: () => now,
			defaultTimezone: "Asia/Shanghai",
			onNotify: (ev) => {
				delivered.push(ev);
				return true;
			},
		});
		const coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false, schedulerEnabled: true },
			createWorkerBinding: () => ({ tools: [], model: gw.model, authSource: gw.authSource }),
			secretaryBinding: { model: gw.model, authSource: gw.authSource },
			scheduler,
		});
		try {
			const sec = coordinator.ensureSecretarySession({ id: "sec-main" });
			coordinator.sendUserMessage(sec.id, "remind me to drink water in 1 minute");
			await waitForSettled(runtime, coordinator, sec.id);

			// Tool contract: action supports notify|run, no auth flag exposed in parameters
			const toolNames = getToolNames(gw.requests[0]);
			expect(toolNames).toContain("schedule_create");
			expect(toolNames).toContain("schedule_list");
			expect(toolNames).toContain("schedule_update");
			expect(toolNames).toContain("schedule_cancel");
			expect(toolNames).toContain("schedule_report");
			const createSchema = gw.requests[0].tools.find((t: any) => t.name === "schedule_create").parameters;
			expect(Object.keys(createSchema.properties)).toContain("action");
			expect(Object.keys(createSchema.properties)).not.toContain("authority");

			// Ephemeral CURRENT_TIME_VIEW was sent to model, NOT persisted in SQLite history
			expect(JSON.stringify(gw.requests[0].input)).toContain("CURRENT_TIME_VIEW");
			expect(JSON.stringify(gw.requests[0].input)).toContain("Asia/Shanghai");
			const persisted = runtime.getHistory(sec.id);
			expect(
				persisted.some((m) => m.role === "user" && JSON.stringify(m.message).includes("CURRENT_TIME_VIEW")),
			).toBe(false);

			// Reminder fires while secretary is waiting_input: 0 model calls, 0 maxAutoRounds, ask intact
			expect(runtime.getLatestRun(sec.id)?.status).toBe("waiting_input");
			const reqCountBeforeFire = gw.requests.length;
			now += 60_000;
			const tick = scheduler.tick();
			expect(tick.delivered).toHaveLength(1);
			expect(delivered).toHaveLength(1);
			expect(gw.requests.length).toBe(reqCountBeforeFire);
			expect(runtime.countConsecutiveNoticeRuns(sec.id, 10)).toBe(0);
			expect(runtime.getPendingRequests(sec.id, false)).toHaveLength(1);

			// Answer ask to settle secretary
			const askId = runtime.getPendingRequests(sec.id, false)[0].id;
			runtime.answer(sec.id, askId, "ok");
			await waitForSettled(runtime, coordinator, sec.id);

			// Submit a synthetic notice run trying to call schedule_create -> blocked with NOTICE_RUN_FORBIDDEN
			runtime.submit(sec.id, "[SYSTEM_EVENT] fake trigger", { inputKind: "notice" });
			await waitForSettled(runtime, coordinator, sec.id);
			expect(sentNoticeHack).toBe(true);
			expect(scheduler.list(sec.id, { includeCompleted: true })).toHaveLength(1);
			const hackExec = runtime.getToolExecutions(sec.id).find((t) => t.toolCallId.startsWith("c_notice_hack"));
			expect(hackExec?.isError).toBe(true);
			const hackMsg = runtime
				.getHistory(sec.id)
				.find((m) => m.role === "toolResult" && m.toolCallId?.startsWith("c_notice_hack"));
			expect(JSON.stringify(hackMsg?.message)).toContain("NOTICE_RUN_FORBIDDEN");
		} finally {
			scheduler.stop();
			coordinator.stop();
			await runtime.close();
			await gw.close();
		}
	});
});
