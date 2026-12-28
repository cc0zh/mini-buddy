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
				"创建一次或 5 段 Cron 计划。action='notify'（默认）到点由系统直接提醒、不调模型；action='run' 到点唤醒秘书委派 Worker 执行任务，并以 schedule_report 显式决定通知或静默。仅可信用户请求可发起。创建后向用户明确说明下一次触发时间与时区。",
			parameters: obj({
				name: str({ minLength: 1, description: "简短标题" }),
				kind: union([lit("once"), lit("cron")], { description: "once（一次）或 cron（5 段周期）" }),
				action: opt(
					union([lit("notify"), lit("run")], { description: "notify（直接提醒，默认）或 run（定时执行）" }),
				),
				at: opt(
					str({
						description:
							"once 专用：绝对时间，推荐带偏移的 ISO-8601 或本地墙钟 'YYYY-MM-DD HH:mm(:ss)?'（与 afterMs 二选一）",
					}),
				),
				afterMs: opt(num({ minimum: 1, description: "once 专用：相对当前的延迟毫秒数（与 at 二选一）" })),
				cron: opt(str({ description: "cron 专用：5 段 Vixie 表达式（分 时 日 月 周），不支持秒级" })),
				timezone: opt(str({ description: "可选 IANA 时区，默认使用系统本地时区" })),
				message: str({
					minLength: 1,
					description: "notify 时为提醒文本（不可信显示数据）；run 时为任务说明与可选通知条件",
				}),
				enabled: opt(bool({ description: "是否立即启用，默认 true" })),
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
				return jsonResult({ ok: true, schedule: res.value, ...(res.replayed ? { replayed: true } : {}) });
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
			description: "只读列出当前秘书会话归属的计划、下一次触发时间、时区、上次观察状态、错过次数与最近触发记录。",
			parameters: obj({
				includeCancelled: opt(bool({ description: "是否包含已取消的计划，默认 false" })),
				includeCompleted: opt(bool({ description: "是否包含已完成的一次性计划，默认 false" })),
				includeRuns: opt(bool({ description: "是否附带最近触发记录，默认 true" })),
			}),
			execute: async (_toolCallId, params) => {
				const schedules = scheduler.list(secretarySessionId, {
					includeCancelled: params.includeCancelled,
					includeCompleted: params.includeCompleted,
					includeRuns: params.includeRuns,
				});
				return jsonResult({
					ok: true,
					defaultTimezone: scheduler.getDefaultTimezone(),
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
			description:
				"修改计划标题、动作、任务/文本、时间、时区，或通过 enabled=false/true 暂停/恢复。仅可信用户请求可发起。修改 message 或 action 会清除旧观察基准。",
			parameters: obj({
				id: str({ minLength: 1, description: "计划 id" }),
				name: opt(str({ minLength: 1 })),
				action: opt(union([lit("notify"), lit("run")])),
				at: opt(str({ description: "once 专用：新时间" })),
				afterMs: opt(num({ minimum: 1, description: "once 专用：相对当前的延迟毫秒数" })),
				cron: opt(str({ description: "cron 专用：新 5 段表达式" })),
				timezone: opt(str({ description: "新 IANA 时区" })),
				message: opt(str({ minLength: 1 })),
				enabled: opt(bool({ description: "false=暂停，true=恢复" })),
				expectedRevision: opt(num({ minimum: 1, description: "可选乐观锁版本号" })),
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
				return jsonResult({ ok: true, schedule: res.value, ...(res.replayed ? { replayed: true } : {}) });
			},
		},
		verify: makeVerify(),
	};

	const scheduleCancelSpec: RuntimeToolSpec = {
		replay: "query",
		tool: {
			name: "schedule_cancel",
			label: "Cancel Schedule",
			description: "取消指定计划（保留历史记录，停止后续触发并取消尚未启动的排队运行）。仅可信用户请求可发起。",
			parameters: obj({
				id: str({ minLength: 1, description: "要取消的计划 id" }),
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
				return jsonResult({ ok: true, schedule: res.value, ...(res.replayed ? { replayed: true } : {}) });
			},
		},
		verify: makeVerify(),
	};

	const scheduleReportSpec: RuntimeToolSpec = {
		replay: "query",
		tool: {
			name: "schedule_report",
			label: "Settle Scheduled Run",
			description:
				"仅可在定时器触发的后台任务回合（或其子 Worker 回流回合）调用，显式结构化结算本次检查：outcome='notify' 展示 summary 给用户；outcome='quiet' 仅记入运行记录不打扰用户（子 Worker 有失败/中断/待答复/待审批时禁止 quiet）。",
			parameters: obj({
				scheduleRunId: opt(str({ minLength: 1, description: "当前触发的 scheduleRunId（默认当前运行关联链）" })),
				outcome: union([lit("notify"), lit("quiet")], { description: "notify（汇报用户）或 quiet（静默记录）" }),
				summary: str({ minLength: 1, description: "汇报摘要（notify 时展示给用户，quiet 时仅落盘记录）" }),
				observationState: opt(str({ description: "可选：<=2000 字符的精简对比基准，供下次触发时参考" })),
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
