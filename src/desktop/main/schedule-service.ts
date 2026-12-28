import type { Runtime } from "../../runtime/index.ts";
import {
	formatZonedDateTime,
	type ScheduleCreateInput,
	type Scheduler,
	type ScheduleUpdateInput,
	type ScheduleView,
} from "../../scheduler/index.ts";
import type { ScheduleFormInput, ScheduleItemView } from "../shared/contracts.ts";

const HOST_AUTH = { allowed: true as const, source: "host" as const };

function mapRecentRunStatusLabel(status: string): string {
	switch (status) {
		case "delivered":
		case "notified":
			return "已提醒";
		case "quiet":
			return "无变化未打扰";
		case "dispatched":
		case "running":
			return "执行中";
		case "failed":
			return "执行异常";
		case "uncertain":
			return "待核对结果";
		case "skipped_missed":
			return "已跳过（错过时段）";
		case "skipped_paused":
			return "已跳过（已暂停）";
		case "skipped_busy":
			return "已跳过（上轮未完）";
		case "cancelled":
			return "已取消";
		default:
			return status;
	}
}

export function buildCronFromPreset(input: ScheduleFormInput): {
	kind: "once" | "cron";
	cron?: string;
	at?: string;
	afterMs?: number;
} {
	if (input.preset === "once_after") {
		const mins = Math.max(1, Math.min(10_080, Math.round(input.afterMinutes ?? 10)));
		return { kind: "once", afterMs: mins * 60_000 };
	}
	if (input.preset === "once_at") {
		return { kind: "once", at: (input.at ?? "").trim() };
	}
	if (input.preset === "custom_cron") {
		return { kind: "cron", cron: (input.cron ?? "").trim() };
	}
	const timeParts = /^(\d{1,2}):(\d{2})$/.exec((input.timeOfDay ?? "09:00").trim());
	const hour = timeParts ? Math.min(23, Math.max(0, Number(timeParts[1]))) : 9;
	const minute = timeParts ? Math.min(59, Math.max(0, Number(timeParts[2]))) : 0;
	if (input.preset === "hourly") {
		return { kind: "cron", cron: `${minute} * * * *` };
	}
	if (input.preset === "daily") {
		return { kind: "cron", cron: `${minute} ${hour} * * *` };
	}
	if (input.preset === "weekdays") {
		return { kind: "cron", cron: `${minute} ${hour} * * 1-5` };
	}
	// weekly (0=Sun..6=Sat, default Monday=1)
	const dow =
		typeof input.dayOfWeek === "number" &&
		Number.isInteger(input.dayOfWeek) &&
		input.dayOfWeek >= 0 &&
		input.dayOfWeek <= 6
			? input.dayOfWeek
			: 1;
	return { kind: "cron", cron: `${minute} ${hour} * * ${dow}` };
}

function toScheduleItemView(view: ScheduleView, ownerTitle: string, runtime: Runtime): ScheduleItemView {
	const safeName = runtime.getRedactor().text(view.name, 120);
	const safeMsg = runtime.getRedactor().text(view.message, 1_200);
	const recent = (view.recentRuns ?? []).slice(0, 5).map((r) => ({
		id: r.id,
		status: r.status,
		statusLabel: mapRecentRunStatusLabel(r.status),
		scheduledForLocal: formatZonedDateTime(r.scheduledForMs, view.timezone),
		delayed: r.delayed,
		...(r.detail ? { detail: runtime.getRedactor().text(r.detail, 240) } : {}),
	}));
	const latest = recent[0];
	const isRunning = recent.some((r) => r.status === "dispatched");

	return {
		id: view.id,
		ownerSessionId: view.ownerSessionId,
		ownerTitle,
		name: safeName,
		kind: view.kind,
		action: view.action,
		state: view.state,
		enabled: view.enabled,
		revision: view.revision,
		timezone: view.timezone,
		...(view.cronExpr ? { cronExpr: view.cronExpr } : {}),
		...(view.atLocal ? { atLocal: view.atLocal } : {}),
		message: safeMsg,
		...(view.nextRunAtLocal ? { nextRunAtLocal: view.nextRunAtLocal } : {}),
		...(view.nextRunAtMs !== undefined ? { nextRunAtMs: view.nextRunAtMs } : {}),
		missedCount: view.missedCount,
		isRunning,
		...(latest ? { latestRun: latest } : {}),
		recentRuns: recent,
		updatedAt: view.updatedAt,
	};
}

export function listAllSchedules(runtime: Runtime, scheduler: Scheduler): ScheduleItemView[] {
	const secretaries = runtime.listSessions({ role: "secretary" }).filter((s) => s.parentSessionId === undefined);
	const items: ScheduleItemView[] = [];
	for (const sec of secretaries) {
		const runs = runtime.listRuns(sec.id);
		const firstUser = runs.find(
			(r) => r.inputKind === "user" && r.triggerChainId === undefined && r.promptText.trim(),
		);
		const ownerTitle = runtime.getRedactor().text(firstUser?.promptText.trim().replace(/\s+/g, " ") || "新对话", 32);
		const views = scheduler.list(sec.id, {
			includeCancelled: true,
			includeCompleted: true,
			includeRuns: true,
			runsLimit: 5,
		});
		for (const v of views) {
			items.push(toScheduleItemView(v, ownerTitle, runtime));
		}
	}
	items.sort((a, b) => {
		const rank = (s: ScheduleItemView) =>
			s.state === "active" && s.enabled ? 0 : s.state === "active" && !s.enabled ? 1 : 2;
		const d = rank(a) - rank(b);
		if (d !== 0) return d;
		if (a.nextRunAtMs !== undefined && b.nextRunAtMs !== undefined) return a.nextRunAtMs - b.nextRunAtMs;
		return b.updatedAt - a.updatedAt;
	});
	return items;
}

export function createScheduleFromForm(
	scheduler: Scheduler,
	ownerSessionId: string,
	form: ScheduleFormInput,
): { ok: true; schedule: ScheduleView } | { ok: false; error: string } {
	const name = form.name.trim();
	const message = form.message.trim();
	if (!name) return { ok: false, error: "请填写任务名称。" };
	if (!message) return { ok: false, error: "请填写提醒内容或检查条件。" };

	const timing = buildCronFromPreset(form);
	const input: ScheduleCreateInput = {
		name,
		message,
		kind: timing.kind,
		action: form.action === "run" ? "run" : "notify",
		...(timing.cron ? { cron: timing.cron } : {}),
		...(timing.at ? { at: timing.at } : {}),
		...(timing.afterMs !== undefined ? { afterMs: timing.afterMs } : {}),
		...(form.timezone?.trim() ? { timezone: form.timezone.trim() } : {}),
		enabled: true,
	};
	const res = scheduler.create(ownerSessionId, input, HOST_AUTH);
	if (!res.ok) return { ok: false, error: res.error };
	return { ok: true, schedule: res.value };
}

export function updateScheduleFromForm(
	scheduler: Scheduler,
	ownerSessionId: string,
	scheduleId: string,
	expectedRevision: number,
	patch: {
		name?: string;
		message?: string;
		enabled?: boolean;
		action?: "notify" | "run";
		preset?: ScheduleFormInput["preset"];
		at?: string;
		afterMinutes?: number;
		timeOfDay?: string;
		dayOfWeek?: number;
		cron?: string;
		timezone?: string;
	},
): { ok: true; schedule: ScheduleView } | { ok: false; error: string } {
	const input: ScheduleUpdateInput = { id: scheduleId, expectedRevision };
	if (patch.name !== undefined) input.name = patch.name.trim();
	if (patch.message !== undefined) input.message = patch.message.trim();
	if (patch.enabled !== undefined) input.enabled = patch.enabled;
	if (patch.action !== undefined) input.action = patch.action;
	if (patch.timezone?.trim()) input.timezone = patch.timezone.trim();
	if (patch.preset) {
		const timing = buildCronFromPreset({
			name: patch.name ?? "",
			message: patch.message ?? "",
			action: patch.action ?? "notify",
			preset: patch.preset,
			at: patch.at,
			afterMinutes: patch.afterMinutes,
			timeOfDay: patch.timeOfDay,
			dayOfWeek: patch.dayOfWeek,
			cron: patch.cron,
			timezone: patch.timezone,
		});
		if (timing.cron) input.cron = timing.cron;
		if (timing.at) input.at = timing.at;
		if (timing.afterMs !== undefined) input.afterMs = timing.afterMs;
	}
	const res = scheduler.update(ownerSessionId, input, HOST_AUTH);
	if (!res.ok) return { ok: false, error: res.error };
	return { ok: true, schedule: res.value };
}

export function cancelScheduleById(
	scheduler: Scheduler,
	ownerSessionId: string,
	scheduleId: string,
): { ok: boolean; error?: string } {
	const res = scheduler.cancel(ownerSessionId, scheduleId, HOST_AUTH);
	return res.ok ? { ok: true } : { ok: false, error: res.error };
}
