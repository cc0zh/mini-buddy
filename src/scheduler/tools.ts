import { bool, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import {
	getToolExecutionContext,
	type RuntimeToolSpec,
	sha256Hex,
	type ToolExecutionContext,
} from "../runtime/index.ts";
import type { Scheduler } from "./scheduler.ts";
import type { ScheduleMutationAuthority, ScheduleView } from "./types.ts";

function jsonResult(value: unknown, isError = false) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(value) }],
		details: value,
		...(isError ? { isError: true } : {}),
	};
}

function mutationIdForCall(ownerSessionId: string, execCtx: ToolExecutionContext): string {
	return `smut_${sha256Hex(`${ownerSessionId}\n${execCtx.runId}\n${execCtx.toolCallId}`).slice(0, 32)}`;
}

export interface ScheduleToolsOptions {
	scheduler: Scheduler;
	secretarySessionId: string;
	/** Host-provided authorization check for create/update/cancel (never comes from tool args). */
	getMutationAuthority: (execCtx: ToolExecutionContext) => ScheduleMutationAuthority;
	/** Host-provided lookup returning the active run's structured `triggerChainId` for `schedule_report`. */
	getActiveTriggerChainId?: (execCtx: ToolExecutionContext) => string | undefined;
}

/**
 * Secretary tools for Once / Cron × Notify / Run schedules.
 */
export function createScheduleTools(opts: ScheduleToolsOptions): RuntimeToolSpec[] {
	const { scheduler, secretarySessionId, getMutationAuthority, getActiveTriggerChainId } = opts;

	const makeVerify = () => async (ctx: { runId: string; toolCallId: string }) => {
		const mutId = `smut_${sha256Hex(`${secretarySessionId}\n${ctx.runId}\n${ctx.toolCallId}`).slice(0, 32)}`;
		const existing = scheduler.store.getMutation<unknown>(mutId, secretarySessionId);
		if (existing) {
			return {
				state: "applied" as const,
				note: "Schedule mutation already persisted; reused without duplicate write.",
				result: jsonResult({ ok: true, result: existing.result, replayed: true }),
			};
		}
		return { state: "not_applied" as const };
	};

	const scheduleCreateSpec: RuntimeToolSpec = {
		replay: "query",
		tool: {
			name: "schedule_create",
			label: "Create Schedule",
			description:
				"创建 once/5 段 Cron 计划；notify（默认）直接提醒，run 唤醒委派并需 schedule_report。仅用户发起。",
			parameters: obj({
				name: str({ minLength: 1 }),
				kind: union([lit("once"), lit("cron")]),
				action: opt(union([lit("notify"), lit("run")])),
				at: opt(str({ description: "once：ISO-8601 或本地时间（与 afterMs 二选一）" })),
				afterMs: opt(num({ minimum: 1, description: "once：自工具执行时刻起的延时毫秒（与 at 二选一）" })),
				cron: opt(str({ description: "cron：5 段表达式" })),
				timezone: opt(str({ description: "IANA 时区" })),
				message: str({ minLength: 1 }),
				enabled: opt(bool()),
			}),
			execute: async (_toolCallId, params) => {
				const execCtx = getToolExecutionContext();
				if (!execCtx || execCtx.sessionId !== secretarySessionId) {
					return jsonResult(
						{ ok: false, code: "FORBIDDEN", error: "Invalid secretary tool execution context." },
						true,
					);
				}
				const auth = getMutationAuthority(execCtx);
				if (!auth.allowed) {
					return jsonResult({ ok: false, code: auth.code, error: auth.reason }, true);
				}
				const res = scheduler.create(
					secretarySessionId,
					params,
					auth,
					mutationIdForCall(secretarySessionId, execCtx),
				);
				if (!res.ok) {
					return jsonResult({ ok: false, code: res.code, error: res.error }, true);
				}
				return jsonResult({
					ok: true,
					currentTime: scheduler.getCurrentTimeSnapshot(),
					schedule: res.value,
					...(res.replayed ? { replayed: true } : {}),
				});
			},
		},
		verify: async (ctx) => {
			const mutId = `smut_${sha256Hex(`${secretarySessionId}\n${ctx.runId}\n${ctx.toolCallId}`).slice(0, 32)}`;
			const existing = scheduler.store.getMutation<ScheduleView>(mutId, secretarySessionId);
			if (existing) {
				return {
					state: "applied" as const,
					note: "Schedule already created; reused without duplicate write.",
					result: jsonResult({ ok: true, schedule: existing.result, replayed: true }),
				};
			}
			return { state: "not_applied" as const };
		},
	};

	const scheduleListSpec: RuntimeToolSpec = {
		replay: "safe",
		tool: {
			name: "schedule_list",
			label: "List Schedules",
			description: "列出当前秘书会话计划及实时 currentTime；仅需现时传 includeSchedules=false。",
			parameters: obj({
				includeSchedules: opt(bool({ description: "false 时仅返回实时 currentTime，不查询计划列表（默认 true）" })),
				includeCancelled: opt(bool()),
				includeCompleted: opt(bool()),
				includeRuns: opt(bool()),
			}),
			execute: async (_toolCallId, params) => {
				if (params.includeSchedules === false) {
					return jsonResult({
						ok: true,
						defaultTimezone: scheduler.getDefaultTimezone(),
						currentTime: scheduler.getCurrentTimeSnapshot(),
					});
				}
				const schedules = scheduler.list(secretarySessionId, {
					includeCancelled: params.includeCancelled,
					includeCompleted: params.includeCompleted,
					includeRuns: params.includeRuns,
				});
				return jsonResult({
					ok: true,
					defaultTimezone: scheduler.getDefaultTimezone(),
					currentTime: scheduler.getCurrentTimeSnapshot(),
					schedules,
				});
			},
		},
	};

	const scheduleUpdateSpec: RuntimeToolSpec = {
		replay: "query",
		tool: {
			name: "schedule_update",
			label: "Update / Pause / Resume Schedule",
			description: "修改计划或用 enabled=false/true 暂停恢复；改 message/action 会清旧基准。仅用户发起。",
			parameters: obj({
				id: str({ minLength: 1 }),
				name: opt(str({ minLength: 1 })),
				action: opt(union([lit("notify"), lit("run")])),
				at: opt(str()),
				afterMs: opt(num({ minimum: 1 })),
				cron: opt(str()),
				timezone: opt(str()),
				message: opt(str({ minLength: 1 })),
				enabled: opt(bool({ description: "false=暂停 true=恢复" })),
				expectedRevision: opt(num({ minimum: 1 })),
			}),
			execute: async (_toolCallId, params) => {
				const execCtx = getToolExecutionContext();
				if (!execCtx || execCtx.sessionId !== secretarySessionId) {
					return jsonResult(
						{ ok: false, code: "FORBIDDEN", error: "Invalid secretary tool execution context." },
						true,
					);
				}
				const auth = getMutationAuthority(execCtx);
				if (!auth.allowed) {
					return jsonResult({ ok: false, code: auth.code, error: auth.reason }, true);
				}
				const res = scheduler.update(
					secretarySessionId,
					params,
					auth,
					mutationIdForCall(secretarySessionId, execCtx),
				);
				if (!res.ok) {
					return jsonResult({ ok: false, code: res.code, error: res.error }, true);
				}
				return jsonResult({
					ok: true,
					currentTime: scheduler.getCurrentTimeSnapshot(),
					schedule: res.value,
					...(res.replayed ? { replayed: true } : {}),
				});
			},
		},
		verify: makeVerify(),
	};

	const scheduleCancelSpec: RuntimeToolSpec = {
		replay: "query",
		tool: {
			name: "schedule_cancel",
			label: "Cancel Schedule",
			description: "取消指定计划（仅用户发起），保留历史并停止后续触发。",
			parameters: obj({
				id: str({ minLength: 1 }),
			}),
			execute: async (_toolCallId, params) => {
				const execCtx = getToolExecutionContext();
				if (!execCtx || execCtx.sessionId !== secretarySessionId) {
					return jsonResult(
						{ ok: false, code: "FORBIDDEN", error: "Invalid secretary tool execution context." },
						true,
					);
				}
				const auth = getMutationAuthority(execCtx);
				if (!auth.allowed) {
					return jsonResult({ ok: false, code: auth.code, error: auth.reason }, true);
				}
				const res = scheduler.cancel(
					secretarySessionId,
					params.id,
					auth,
					mutationIdForCall(secretarySessionId, execCtx),
				);
				if (!res.ok) {
					return jsonResult({ ok: false, code: res.code, error: res.error }, true);
				}
				return jsonResult({
					ok: true,
					currentTime: scheduler.getCurrentTimeSnapshot(),
					schedule: res.value,
					...(res.replayed ? { replayed: true } : {}),
				});
			},
		},
		verify: makeVerify(),
	};

	const scheduleReportSpec: RuntimeToolSpec = {
		replay: "query",
		tool: {
			name: "schedule_report",
			label: "Settle Scheduled Run",
			description: "仅定时触发回合或其回流可调：notify 汇报用户，quiet 仅落盘（有异常/待答/待批禁 quiet）。",
			parameters: obj({
				scheduleRunId: opt(str({ minLength: 1 })),
				outcome: union([lit("notify"), lit("quiet")]),
				summary: str({ minLength: 1 }),
				observationState: opt(str({ description: "<=2000 字符对比基准" })),
			}),
			execute: async (_toolCallId, params) => {
				const execCtx = getToolExecutionContext();
				if (!execCtx || execCtx.sessionId !== secretarySessionId) {
					return jsonResult(
						{ ok: false, code: "FORBIDDEN", error: "Invalid secretary tool execution context." },
						true,
					);
				}
				const chainId = getActiveTriggerChainId?.(execCtx);
				if (!chainId) {
					return jsonResult(
						{
							ok: false,
							code: "NOT_SCHEDULED_RUN",
							error: "schedule_report can only be called during a scheduled run or its child follow-up notice.",
						},
						true,
					);
				}
				const res = scheduler.reportOutcome(
					secretarySessionId,
					chainId,
					params,
					mutationIdForCall(secretarySessionId, execCtx),
				);
				if (!res.ok) {
					return jsonResult({ ok: false, code: res.code, error: res.error }, true);
				}
				return jsonResult({ ok: true, ...res.value, ...(res.replayed ? { replayed: true } : {}) });
			},
		},
		verify: makeVerify(),
	};

	return [scheduleCreateSpec, scheduleListSpec, scheduleUpdateSpec, scheduleCancelSpec, scheduleReportSpec];
}
