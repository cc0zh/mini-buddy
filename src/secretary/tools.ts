import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { AgentToolResult } from "../engine/index.ts";
import {
	getToolExecutionContext,
	type Runtime,
	type RuntimeToolSpec,
	type SessionExecutionBinding,
	type SessionRecord,
	sha256Hex,
} from "../runtime/index.ts";

export interface SecretaryToolsOptions {
	runtime: Runtime;
	secretarySessionId: string;
	workerSystemPrompt: string;
	createWorkerBinding: () => SessionExecutionBinding;
	/** Max characters returned per tool result/message preview in session_read. */
	maxPreviewChars?: number;
}

const DEFAULT_MAX_PREVIEW_CHARS = 4_000;

function truncate(text: string | undefined, maxChars: number): string | undefined {
	if (text === undefined) return undefined;
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}…[truncated:${text.length - maxChars}chars]`;
}

function deterministicId(prefix: string, parts: readonly string[]): string {
	return `${prefix}_${sha256Hex(parts.join("\0")).slice(0, 16)}`;
}

function jsonResult<T>(data: T, isError = false): AgentToolResult<T> {
	return {
		content: [{ type: "text", text: JSON.stringify(data) }],
		details: data,
		...(isError ? { isError: true } : {}),
	};
}

function composeWorkerBrief(params: {
	task: string;
	background?: string;
	constraints?: string;
	acceptance?: string;
}): string {
	const sections = [`目标：\n${params.task.trim()}`];
	if (params.background?.trim()) sections.push(`必要背景：\n${params.background.trim()}`);
	if (params.constraints?.trim()) sections.push(`边界约束：\n${params.constraints.trim()}`);
	if (params.acceptance?.trim()) sections.push(`验收标准：\n${params.acceptance.trim()}`);
	return sections.join("\n\n");
}

function assertOwnedWorker(runtime: Runtime, secretarySessionId: string, targetSessionId: string): SessionRecord {
	const session = runtime.getSession(targetSessionId);
	if (!session) {
		throw new Error(`Worker session "${targetSessionId}" not found.`);
	}
	if (session.role !== "worker" || session.parentSessionId !== secretarySessionId) {
		throw new Error(`Access denied: session "${targetSessionId}" is not a worker owned by this secretary.`);
	}
	return session;
}

function extractMessageText(message: { role: string; content?: unknown }): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter(
			(b): b is { type: string; text: string } =>
				typeof b === "object" && b !== null && "text" in b && typeof (b as any).text === "string",
		)
		.map((b) => b.text)
		.join("");
}

function findOrigin(
	runtime: Runtime,
	secretarySessionId: string,
	originRunId: string | undefined,
): { originMessageId?: number; originRunId?: string } {
	const originMessageId =
		(originRunId ? runtime.getLastUserMessageId(secretarySessionId, originRunId) : undefined) ??
		runtime.getLastUserMessageId(secretarySessionId);
	return {
		...(originMessageId !== undefined ? { originMessageId } : {}),
		...(originRunId ? { originRunId } : {}),
	};
}

function getIdsForToolCall(
	secretarySessionId: string,
	runId: string | undefined,
	toolCallId: string,
): { workerId: string; childRunId: string } {
	if (!runId) {
		throw new Error("Missing runtime tool execution context for idempotent delegation.");
	}
	return {
		workerId: deterministicId("wrk", [secretarySessionId, runId, toolCallId]),
		childRunId: deterministicId("run", [secretarySessionId, runId, toolCallId]),
	};
}

function ensureWorkerBoundAndDispatched(
	opts: SecretaryToolsOptions,
	params: { title?: string; task: string; background?: string; constraints?: string; acceptance?: string },
	originRunId: string,
	toolCallId: string,
) {
	const { runtime, secretarySessionId, workerSystemPrompt, createWorkerBinding } = opts;
	const { workerId, childRunId } = getIdsForToolCall(secretarySessionId, originRunId, toolCallId);
	const origin = findOrigin(runtime, secretarySessionId, originRunId);
	const existingSession = runtime.getSession(workerId);
	let createdSession = false;

	if (!existingSession) {
		const binding = createWorkerBinding();
		runtime.createSession({
			...binding,
			id: workerId,
			title: params.title?.trim() || params.task.trim().slice(0, 60),
			systemPrompt: workerSystemPrompt,
			role: "worker",
			parentSessionId: secretarySessionId,
			originMessageId: origin.originMessageId,
			originRunId: origin.originRunId,
		});
		createdSession = true;
	} else {
		// Safety check: deterministic id must still belong strictly to this secretary.
		assertOwnedWorker(runtime, secretarySessionId, workerId);
	}

	const brief = composeWorkerBrief(params);
	const submitted = runtime.submit(workerId, brief, {
		runId: childRunId,
		idempotent: true,
		originMessageId: origin.originMessageId,
		originRunId: origin.originRunId,
		inputKind: "user",
	});

	return {
		sessionId: workerId,
		runId: submitted.runId,
		status: submitted.status,
		createdSession,
		reused: Boolean(submitted.reused),
		...(origin.originMessageId !== undefined ? { originMessageId: origin.originMessageId } : {}),
		note: "已受理并入队，请结束本轮以释放执行名额，不要等待或轮询。",
	};
}

export function createSecretaryTools(opts: SecretaryToolsOptions): RuntimeToolSpec[] {
	const { runtime, secretarySessionId } = opts;
	const maxPreview = opts.maxPreviewChars ?? DEFAULT_MAX_PREVIEW_CHARS;

	const sessionCreateParams = obj({
		title: opt(str({ minLength: 1, maxLength: 120, description: "简短工作标题" })),
		task: str({ minLength: 1, description: "清楚具体的执行目标" }),
		background: opt(str({ description: "完成本任务所需的最小必要背景，勿转发整段对话" })),
		constraints: opt(str({ description: "明确边界与禁止事项" })),
		acceptance: opt(str({ description: "可核对的验收标准" })),
	});

	const sessionCreateSpec: RuntimeToolSpec = {
		replay: "query",
		tool: {
			name: "session_create",
			label: "Create And Dispatch Worker",
			description:
				"创建受限的独立 Worker 会话并立即非阻塞交办任务（一次完成创建与派工）。仅返回已受理回执，不会等待 Worker 完成。",
			parameters: sessionCreateParams,
			execute: async (toolCallId, params) => {
				const execCtx = getToolExecutionContext();
				if (!execCtx || execCtx.sessionId !== secretarySessionId) {
					return jsonResult({ ok: false, error: "Invalid secretary tool execution context." }, true);
				}
				const out = ensureWorkerBoundAndDispatched(opts, params, execCtx.runId, toolCallId);
				return jsonResult({ ok: true, ...out });
			},
		},
		verify: async (ctx) => {
			const { workerId, childRunId } = getIdsForToolCall(secretarySessionId, ctx.runId, ctx.toolCallId);
			const sess = runtime.getSession(workerId);
			const run = sess ? runtime.getRun(workerId, childRunId) : undefined;
			if (sess && run) {
				if (sess.parentSessionId !== secretarySessionId || sess.role !== "worker") {
					return { state: "unknown", reason: "Deterministic worker id ownership mismatch." };
				}
				return {
					state: "applied",
					note: "Worker session and initial run already exist; reused without duplicate dispatch.",
					result: jsonResult({
						ok: true,
						sessionId: workerId,
						runId: run.id,
						status: run.status,
						createdSession: false,
						reused: true,
						note: "已受理并入队（恢复时复用原记录），请结束本轮以释放执行名额。",
					}),
				};
			}
			// Neither exists, or session exists without its run -> safe to re-run idempotent helper!
			return { state: "not_applied", note: "Initial worker run not yet recorded; safe to complete idempotently." };
		},
	};

	const sessionListParams = obj({});

	const sessionListSpec: RuntimeToolSpec = {
		replay: "safe",
		tool: {
			name: "session_list",
			label: "List Owned Workers",
			description: "列出当前秘书名下的 Worker 会话、最新运行状态及待答复问题。",
			parameters: sessionListParams,
			execute: async () => {
				const workers = runtime.listSessions({ parentSessionId: secretarySessionId, role: "worker" });
				const items = workers.map((w) => {
					const latest = runtime.getLatestRun(w.id);
					const pending = runtime
						.getPendingRequests(w.id, false)
						.filter((r) => r.kind === "question")
						.map((r) => ({ askId: r.id, runId: r.runId, prompt: truncate(r.prompt, 300) }));
					return {
						sessionId: w.id,
						title: w.title,
						originMessageId: w.originMessageId,
						originRunId: w.originRunId,
						...(latest
							? {
									latestRun: {
										runId: latest.id,
										status: latest.status,
										turnsUsed: latest.turnsUsed,
										toolCallsUsed: latest.toolCallsUsed,
										...(latest.errorSummary ? { errorSummary: truncate(latest.errorSummary, 300) } : {}),
										...(latest.resultText ? { resultPreview: truncate(latest.resultText, 300) } : {}),
									},
								}
							: {}),
						pendingQuestions: pending,
					};
				});
				return jsonResult({ ok: true, workers: items });
			},
		},
	};

	const sessionReadParams = obj({
		sessionId: str({ minLength: 1, description: "目标 Worker sessionId（仅限当前秘书名下）" }),
		runId: opt(str({ minLength: 1, description: "可选：仅查看指定 runId" })),
		includeMessages: opt(union([lit(true), lit(false)], { description: "可选：是否附带最近消息摘要" })),
	});

	const sessionReadSpec: RuntimeToolSpec = {
		replay: "safe",
		tool: {
			name: "session_read",
			label: "Read Owned Worker",
			description: "读取当前秘书名下某个 Worker 的运行状态、工具回执、产出结果、待处理提问及已消费补充要求。",
			parameters: sessionReadParams,
			execute: async (_toolCallId, params) => {
				let worker: SessionRecord;
				try {
					worker = assertOwnedWorker(runtime, secretarySessionId, params.sessionId);
				} catch (error) {
					return jsonResult({ ok: false, error: error instanceof Error ? error.message : String(error) }, true);
				}

				const allRuns = runtime.listRuns(worker.id);
				const latestRun = runtime.getLatestRun(worker.id);
				const selectedRuns = params.runId ? allRuns.filter((r) => r.id === params.runId) : allRuns;
				if (params.runId && selectedRuns.length === 0) {
					return jsonResult(
						{ ok: false, error: `Run "${params.runId}" not found in worker "${worker.id}".` },
						true,
					);
				}

				const history = runtime.getHistory(worker.id);
				const msgById = new Map(history.map((m) => [m.id, m]));
				const readResultMeta = (
					resultMessageId: number | undefined,
				): { found: boolean; isError?: boolean; code?: string; summary?: string } => {
					if (resultMessageId === undefined) return { found: false };
					const m = msgById.get(resultMessageId);
					if (!m || m.role !== "toolResult") return { found: false };
					const tr = m.message as ToolResultMessage;
					const detailsObj =
						typeof tr.details === "object" && tr.details !== null
							? (tr.details as Record<string, unknown>)
							: undefined;
					const code = typeof detailsObj?.code === "string" ? detailsObj.code : undefined;
					return {
						found: true,
						isError: Boolean(tr.isError),
						...(code ? { code } : {}),
						summary: truncate(extractMessageText(tr), maxPreview),
					};
				};

				const executions = runtime.getToolExecutions(worker.id, params.runId).map((t) => {
					const meta = readResultMeta(t.resultMessageId);
					const outcomeStatus =
						t.status === "completed"
							? "succeeded"
							: t.status === "error"
								? "failed"
								: t.status === "blocked"
									? "blocked_before_execution"
									: t.status === "denied"
										? "denied"
										: t.status === "unknown"
											? "unknown"
											: "in_flight";
					return {
						runId: t.runId,
						toolCallId: t.toolCallId,
						toolName: t.toolName,
						status: t.status,
						outcomeStatus,
						attempt: t.attempt,
						isError: t.isError,
						...(t.approvalId ? { approvalId: t.approvalId } : {}),
						...(meta.code ? { resultCode: meta.code } : {}),
						argsSummary: t.argsSummary,
						...(meta.summary !== undefined ? { resultPreview: meta.summary } : {}),
						...(t.errorSummary ? { errorSummary: truncate(t.errorSummary, 300) } : {}),
					};
				});

				const allRequests = runtime
					.getPendingRequests(worker.id, true)
					.filter((p) => (params.runId ? p.runId === params.runId : true));
				const pending = allRequests
					.filter((p) => p.status === "pending")
					.map((p) => ({
						askId: p.id,
						runId: p.runId,
						kind: p.kind,
						status: p.status,
						prompt: truncate(p.prompt, 500),
						canAnswerWithSessionAnswer: p.kind === "question" && p.status === "pending",
					}));
				const approvalOutcomes = allRequests
					.filter((p) => p.status !== "pending")
					.slice(-20)
					.map((p) => {
						const linkedExec =
							executions.find((t) => t.approvalId === p.id) ??
							executions.find(
								(t) =>
									t.runId === p.runId &&
									t.toolCallId === p.toolCallId &&
									(!t.approvalId || t.approvalId === p.id),
							);
						const meta = readResultMeta(p.resultMessageId);
						const resultCode = meta.code ?? linkedExec?.resultCode;
						const resultSummary = truncate(
							meta.summary ?? linkedExec?.errorSummary ?? linkedExec?.resultPreview,
							300,
						);
						const outcomeStatus =
							p.status === "denied"
								? "denied"
								: p.status === "revoked"
									? "revoked"
									: p.status === "expired"
										? "expired"
										: p.status === "cancelled"
											? "cancelled"
											: linkedExec
												? linkedExec.outcomeStatus
												: p.status === "approved" && p.resultMessageId !== undefined
													? meta.isError
														? "blocked_before_execution"
														: "unknown"
													: p.status;
						return {
							askId: p.id,
							runId: p.runId,
							kind: p.kind,
							status: p.status,
							outcomeStatus,
							toolCallId: p.toolCallId,
							toolName: p.toolName,
							...(p.decisionNote ? { decisionNote: truncate(p.decisionNote, 300) } : {}),
							...(p.resolvedAt !== undefined ? { resolvedAt: p.resolvedAt } : {}),
							...(resultCode ? { resultCode } : {}),
							...(resultSummary ? { resultSummary } : {}),
						};
					});

				const inputs = runtime.listInputs(worker.id, params.runId).map((inp) => ({
					inputId: inp.id,
					runId: inp.runId,
					status: inp.status,
					text: truncate(inp.text, 500),
				}));

				const runs = selectedRuns.map((r) => ({
					runId: r.id,
					isLatest: latestRun?.id === r.id,
					status: r.status,
					originMessageId: r.originMessageId,
					originRunId: r.originRunId,
					promptPreview: truncate(r.promptText, 1_000),
					...(r.resultText !== undefined ? { resultText: truncate(r.resultText, maxPreview) } : {}),
					...(r.errorSummary ? { errorSummary: truncate(r.errorSummary, 500) } : {}),
					...(r.limitKind ? { limitKind: r.limitKind, limitUsed: r.limitUsed, limitMax: r.limitMax } : {}),
					turnsUsed: r.turnsUsed,
					toolCallsUsed: r.toolCallsUsed,
				}));

				const messages = params.includeMessages
					? history
							.slice(-12)
							.filter((m) => m.role !== "system")
							.map((m) => ({
								id: m.id,
								runId: m.runId,
								role: m.role,
								text: truncate(extractMessageText(m.message as any), 1_000),
							}))
					: undefined;

				return jsonResult({
					ok: true,
					sessionId: worker.id,
					title: worker.title,
					originMessageId: worker.originMessageId,
					originRunId: worker.originRunId,
					latestRunId: latestRun?.id,
					runs,
					toolExecutions: executions,
					pendingRequests: pending,
					approvalOutcomes,
					steerInputs: inputs,
					...(messages !== undefined ? { recentMessages: messages } : {}),
				});
			},
		},
	};

	const sessionSendParams = obj({
		sessionId: str({ minLength: 1, description: "目标原 Worker sessionId（仅限当前秘书名下）" }),
		message: str({ minLength: 1, description: "要发送给该 Worker 的后续修改要求、返工说明或运行中插话" }),
		mode: opt(
			union([lit("next_run"), lit("steer")], {
				description: "默认 next_run（非阻塞排队执行新一轮）；仅在 Worker 正在运行时可用 steer 插话",
			}),
		),
	});

	const sessionSendSpec: RuntimeToolSpec = {
		replay: "query",
		tool: {
			name: "session_send",
			label: "Send To Owned Worker",
			description:
				"向原 Worker 会话发送续改要求、返工指令或运行中插话（非阻塞）。若 Worker 正在等待提问答复，请改用 session_answer。",
			parameters: sessionSendParams,
			execute: async (toolCallId, params) => {
				try {
					assertOwnedWorker(runtime, secretarySessionId, params.sessionId);
				} catch (error) {
					return jsonResult({ ok: false, error: error instanceof Error ? error.message : String(error) }, true);
				}

				const execCtx = getToolExecutionContext();
				if (!execCtx || execCtx.sessionId !== secretarySessionId) {
					return jsonResult({ ok: false, error: "Invalid secretary tool execution context." }, true);
				}

				if (params.mode === "steer") {
					const steerRes = runtime.steer(params.sessionId, params.message);
					return jsonResult({ ok: steerRes.accepted, mode: "steer", ...steerRes }, !steerRes.accepted);
				}

				const pending = runtime.getPendingRequests(params.sessionId, false);
				if (pending.length > 0) {
					const first = pending[0];
					return jsonResult(
						{
							ok: false,
							status: "blocked_waiting",
							sessionId: params.sessionId,
							pendingKind: first.kind,
							askId: first.id,
							runId: first.runId,
							error:
								first.kind === "question"
									? "Worker 正在等待提问答复，请先调用 session_answer 或停止旧 Run。"
									: "Worker 正在等待敏感操作审批，普通消息或 session_answer 不能代替审批。",
						},
						true,
					);
				}

				const { childRunId } = getIdsForToolCall(secretarySessionId, execCtx.runId, toolCallId);
				const origin = findOrigin(runtime, secretarySessionId, execCtx.runId);
				const submitted = runtime.submit(params.sessionId, params.message, {
					runId: childRunId,
					idempotent: true,
					originMessageId: origin.originMessageId,
					originRunId: origin.originRunId,
					inputKind: "user",
				});
				return jsonResult({
					ok: true,
					mode: "next_run",
					sessionId: submitted.sessionId,
					runId: submitted.runId,
					status: submitted.status,
					reused: Boolean(submitted.reused),
					note: "已受理并入队，请结束本轮以释放执行名额，不要等待或轮询。",
				});
			},
		},
		verify: async (ctx) => {
			const args = (ctx.args ?? {}) as { sessionId?: string; mode?: string };
			if (args.mode === "steer") {
				return {
					state: "unknown",
					reason: "Steer mid-run delivery has no idempotent run id; inspect session_read.",
				};
			}
			if (!args.sessionId) {
				return { state: "not_applied", note: "Missing target sessionId." };
			}
			const { childRunId } = getIdsForToolCall(secretarySessionId, ctx.runId, ctx.toolCallId);
			const existing = runtime.getRun(args.sessionId, childRunId);
			if (existing) {
				return {
					state: "applied",
					note: "Follow-up worker run already submitted; reused without duplication.",
					result: jsonResult({
						ok: true,
						mode: "next_run",
						sessionId: existing.sessionId,
						runId: existing.id,
						status: existing.status,
						reused: true,
						note: "已受理并入队（恢复时复用原记录），请结束本轮以释放执行名额。",
					}),
				};
			}
			return { state: "not_applied", note: "Follow-up run not yet submitted." };
		},
	};

	const sessionStopParams = obj({
		sessionId: str({ minLength: 1, description: "目标 Worker sessionId（仅限当前秘书名下）" }),
		runId: str({ minLength: 1, description: "要定向停止的 runId" }),
	});

	const sessionStopSpec: RuntimeToolSpec = {
		replay: "query",
		tool: {
			name: "session_stop",
			label: "Stop Owned Worker Run",
			description: "按 (sessionId, runId) 定向停止当前秘书名下 Worker 的指定运行。",
			parameters: sessionStopParams,
			execute: async (_toolCallId, params) => {
				try {
					assertOwnedWorker(runtime, secretarySessionId, params.sessionId);
				} catch (error) {
					return jsonResult({ ok: false, error: error instanceof Error ? error.message : String(error) }, true);
				}
				const stopped = runtime.stopRun(params.sessionId, params.runId);
				return jsonResult({ ok: stopped.cancelled, ...stopped }, !stopped.cancelled);
			},
		},
		verify: async (ctx) => {
			const args = (ctx.args ?? {}) as { sessionId?: string; runId?: string };
			if (!args.sessionId || !args.runId) return { state: "not_applied" };
			const sess = runtime.getSession(args.sessionId);
			if (!sess || sess.role !== "worker" || sess.parentSessionId !== secretarySessionId) {
				return { state: "unknown", reason: "Target session ownership mismatch." };
			}
			const run = runtime.getRun(args.sessionId, args.runId);
			if (!run) return { state: "applied", result: jsonResult({ ok: false, reason: "Run not found." }, true) };
			if (run.status === "cancelled" || run.status === "completed" || run.status === "failed") {
				return {
					state: "applied",
					result: jsonResult({
						ok: run.status === "cancelled",
						sessionId: run.sessionId,
						runId: run.id,
						cancelled: run.status === "cancelled",
						status: run.status,
					}),
				};
			}
			return { state: "not_applied" };
		},
	};

	const sessionAnswerParams = obj({
		sessionId: str({ minLength: 1, description: "目标 Worker sessionId（仅限当前秘书名下）" }),
		askId: str({ minLength: 1, description: "Worker 的待答复提问 askId（仅限 question，不支持 approval）" }),
		answer: str({ minLength: 1, description: "基于已确认用户上下文或用户回复的答复内容" }),
	});

	const sessionAnswerSpec: RuntimeToolSpec = {
		replay: "query",
		tool: {
			name: "session_answer",
			label: "Answer Owned Worker Question",
			description: "定向答复当前秘书名下 Worker 的 pending 提问（askId）。不能用于批准敏感操作。",
			parameters: sessionAnswerParams,
			execute: async (_toolCallId, params) => {
				try {
					assertOwnedWorker(runtime, secretarySessionId, params.sessionId);
				} catch (error) {
					return jsonResult({ ok: false, error: error instanceof Error ? error.message : String(error) }, true);
				}
				const reply = runtime.answer(params.sessionId, params.askId, params.answer);
				return jsonResult({ ...reply }, !reply.ok);
			},
		},
		verify: async (ctx) => {
			const args = (ctx.args ?? {}) as { sessionId?: string; askId?: string };
			if (!args.sessionId || !args.askId) return { state: "not_applied" };
			const sess = runtime.getSession(args.sessionId);
			if (!sess || sess.role !== "worker" || sess.parentSessionId !== secretarySessionId) {
				return { state: "unknown", reason: "Target session ownership mismatch." };
			}
			const req = runtime.getPendingRequests(args.sessionId, true).find((p) => p.id === args.askId);
			if (!req)
				return { state: "applied", result: jsonResult({ ok: false, reason: "Pending request not found." }, true) };
			if (req.status !== "pending") {
				return {
					state: "applied",
					result: jsonResult({
						ok: req.status === "answered",
						sessionId: args.sessionId,
						askId: req.id,
						status: req.status,
						reused: true,
					}),
				};
			}
			return { state: "not_applied" };
		},
	};

	return [sessionCreateSpec, sessionListSpec, sessionReadSpec, sessionSendSpec, sessionStopSpec, sessionAnswerSpec];
}
