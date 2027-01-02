import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	type AgentToolCall,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	runToolCall,
} from "../engine/index.ts";
import { canonicalJson, sha256Hex } from "./ask-gate.ts";
import type { Redactor } from "./redact.ts";
import type { RuntimeStore } from "./store.ts";
import type {
	NestedToolBridgeHooks,
	PendingRequestRecord,
	ReplayPolicy,
	RuntimeEventType,
	RuntimeToolSpec,
	ToolExecutionContext,
	ToolExecutionRecord,
} from "./types.ts";

const toolExecutionAls = new AsyncLocalStorage<ToolExecutionContext>();

/** Returns the exact `(sessionId, runId, toolCallId)` of the currently executing tool call. */
export function getToolExecutionContext(): ToolExecutionContext | undefined {
	return toolExecutionAls.getStore();
}

export interface ToolRunnerDeps {
	store: RuntimeStore;
	redactor: Redactor;
	now: () => number;
	emit: (sessionId: string, type: RuntimeEventType, payload: Record<string, unknown>, runId?: string) => void;
	/** Optional unified lineage gate re-checked synchronously right before consuming an approval & writing intent. */
	verifyApprovalLineage?: (
		sessionId: string,
		runId: string,
	) => { ok: true } | { ok: false; code: string; reason: string };
}

export function resolveReplayPolicy(spec: RuntimeToolSpec): ReplayPolicy {
	return spec.replay ?? (spec.tool.replay === "safe" ? "safe" : "never");
}

export function makeErrorToolResult(
	toolCallId: string,
	toolName: string,
	text: string,
	code: string,
	now: number,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		details: { code },
		isError: true,
		timestamp: now,
	};
}

function toResultMessage(
	toolCallId: string,
	toolName: string,
	result: AgentToolResult<unknown>,
	isError: boolean,
	timestamp: number,
	durationMs?: number,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: result.content ?? [],
		details: result.details as any,
		usage: result.usage,
		isError,
		...(durationMs !== undefined ? { durationMs } : {}),
		timestamp,
	};
}

/**
 * Shared execution pipeline for normal, approved, and recovery/replayed tool calls:
 * 1. Reuse confirmed terminal receipt if already stored (never re-execute!).
 * 2. Re-check current permissions, resource version, expiry, and remaining budget.
 * 3. Atomically consume approval (if any) + persist durable `intent` in ONE short transaction.
 * 4. Execute outside any DB transaction.
 * 5. Immediately persist canonical `toolResult` message + `tool_executions` receipt in ONE short transaction.
 */
export async function executeTrackedTool(
	deps: ToolRunnerDeps,
	ctx: {
		sessionId: string;
		runId: string;
		epoch: number;
		authSource: string;
		toolCallId: string;
		spec: RuntimeToolSpec;
		args: unknown;
		assistantMessage?: AssistantMessage;
		approval?: PendingRequestRecord;
		signal?: AbortSignal;
		onUpdate?: AgentToolUpdateCallback<any>;
		isCancelled?: () => boolean;
		isClosing?: () => boolean;
		nestedCall?: NestedToolBridgeHooks;
		checkAndChargeBudget: () => { ok: true } | { ok: false; reason: string; code: string };
	},
): Promise<{
	result: AgentToolResult<unknown>;
	isError: boolean;
	durationMs?: number;
	reused?: boolean;
	limitReached?: boolean;
	blockedCode?: string;
}> {
	const { store, redactor, now, emit } = deps;
	const { sessionId, runId, toolCallId, spec, args } = ctx;
	const toolName = spec.tool.name;
	const replayPolicy = resolveReplayPolicy(spec);
	const argsHash = sha256Hex(canonicalJson(args));
	const argsSummary = redactor.value(args, 1_024, 6);

	// 1. Reuse existing confirmed terminal receipt — never re-execute!
	const existing = store.getToolExecution(runId, toolCallId);
	if (existing && existing.status !== "intent" && existing.status !== "unknown") {
		if (existing.resultMessageId !== undefined) {
			const msgRec = store.getMessageById(existing.resultMessageId);
			if (msgRec && msgRec.role === "toolResult") {
				const tr = msgRec.message as ToolResultMessage;
				emit(sessionId, "tool.reused", { toolCallId, toolName, status: existing.status }, runId);
				return {
					result: { content: tr.content, details: tr.details, isError: tr.isError },
					isError: Boolean(tr.isError),
					durationMs: tr.durationMs,
					reused: true,
				};
			}
		}
	}
	if (existing?.status === "unknown") {
		const text = `Tool "${toolName}" (${toolCallId}) has UNKNOWN outcome and requires explicit verification before retrying.`;
		return {
			result: { content: [{ type: "text", text }], details: { code: "UNKNOWN_EFFECT" }, isError: true },
			isError: true,
		};
	}

	if (ctx.isCancelled?.() || ctx.signal?.aborted) {
		return {
			result: {
				content: [{ type: "text", text: "Operation aborted." }],
				details: { code: "CANCELLED" },
				isError: true,
			},
			isError: true,
		};
	}

	const blockWithReceipt = (status: "blocked" | "denied", text: string, code: string, approvalId?: string) => {
		const tr = makeErrorToolResult(toolCallId, toolName, text, code, now());
		store.recordToolOutcomeAtomic({
			id: existing?.id ?? `tex_${randomUUID()}`,
			sessionId,
			runId,
			toolCallId,
			toolName,
			argsHash,
			argsSummary,
			replayPolicy,
			status,
			approvalId,
			consumeApprovalOnBlock: Boolean(approvalId),
			message: tr,
			authSource: ctx.authSource,
			isError: true,
			errorSummary: text,
		});
		if (approvalId) {
			emit(sessionId, "approval.blocked", { askId: approvalId, toolCallId, reason: text }, runId);
		}
		return { result: { content: tr.content, details: tr.details, isError: true }, isError: true, blockedCode: code };
	};

	// 2. Check identity when retrying a previously admitted durable `intent`.
	const hasExistingIntent = existing !== undefined && existing.status === "intent";
	const identityMatches =
		hasExistingIntent &&
		existing.sessionId === sessionId &&
		existing.runId === runId &&
		existing.toolCallId === toolCallId &&
		existing.toolName === toolName &&
		existing.argsHash === argsHash &&
		existing.replayPolicy === replayPolicy;

	if (hasExistingIntent && !identityMatches) {
		return blockWithReceipt(
			"blocked",
			`Tool identity mismatch while retrying "${toolName}" (${toolCallId}).`,
			"TOOL_IDENTITY_MISMATCH",
			ctx.approval?.id,
		);
	}
	const resumingExistingIntent = identityMatches;

	// Re-verify approval scope, resourceVersion, expiry, and current permissions right before execution.
	const resumingBoundApproval =
		resumingExistingIntent && ctx.approval !== undefined && existing.approvalId === ctx.approval.id;
	if (spec.requiresApproval) {
		const approval = ctx.approval;
		if (!approval) {
			return blockWithReceipt("blocked", `Approval required for "${toolName}".`, "APPROVAL_REQUIRED");
		}
		const fresh = store.getPendingRequest(approval.id);
		if (
			!fresh ||
			fresh.kind !== "approval" ||
			fresh.status !== "approved" ||
			(!resumingBoundApproval && fresh.consumedAt !== undefined) ||
			fresh.sessionId !== sessionId ||
			fresh.runId !== runId ||
			fresh.toolCallId !== toolCallId
		) {
			return blockWithReceipt(
				"blocked",
				"Approval verification failed: scope mismatch, revoked, or already consumed.",
				"APPROVAL_SCOPE_MISMATCH",
				approval.id,
			);
		}
		if (fresh.toolName !== toolName || fresh.argsHash !== argsHash) {
			return blockWithReceipt(
				"blocked",
				"Approval verification failed: arguments or tool name changed.",
				"APPROVAL_SCOPE_MISMATCH",
				approval.id,
			);
		}
		if (fresh.expiresAt !== undefined && fresh.expiresAt <= now()) {
			return blockWithReceipt(
				"blocked",
				"Approval verification failed: authorization expired before execution.",
				"APPROVAL_EXPIRED",
				approval.id,
			);
		}
		if (fresh.resourceVersion !== undefined) {
			const currentVersion = await spec.getResourceVersion?.(args);
			if (currentVersion !== fresh.resourceVersion) {
				return blockWithReceipt(
					"blocked",
					"Approval verification failed: target resource version changed.",
					"APPROVAL_RESOURCE_CHANGED",
					approval.id,
				);
			}
		}
	}

	if (spec.verifyPermission) {
		const perm = await spec.verifyPermission(args);
		if (perm !== true) {
			const reason = `Permission check denied for "${toolName}": ${typeof perm === "string" ? perm : "denied"}.`;
			return blockWithReceipt("blocked", reason, "PERMISSION_DENIED", ctx.approval?.id);
		}
	}

	// Synchronous final lineage gate right before consuming the approval & writing durable intent:
	// ensures no superseded delegation or stale/blocked upstream can start a new approved write.
	// Already-dispatched intents (`resumingExistingIntent`), completed receipts, and unknown effects
	// are explicitly NOT revoked or rolled back.
	if (spec.requiresApproval && !resumingExistingIntent && deps.verifyApprovalLineage) {
		const lineageCheck = deps.verifyApprovalLineage(sessionId, runId);
		if (!lineageCheck.ok) {
			return blockWithReceipt("blocked", lineageCheck.reason, lineageCheck.code, ctx.approval?.id);
		}
	}

	// Reuse the already-admitted budget slot when retrying the exact same persisted intent;
	// only new logical tool calls consume `maxToolCalls`! (`attempt` tracks physical retries.)
	if (!resumingExistingIntent) {
		const budget = ctx.checkAndChargeBudget();
		if (!budget.ok) {
			const blocked = blockWithReceipt("blocked", budget.reason, budget.code, ctx.approval?.id);
			return { ...blocked, limitReached: budget.code === "LIMIT_REACHED" };
		}
	}

	// 3. Atomically consume approval (if any) + persist durable `intent` in ONE short transaction!
	const intent = store.recordToolIntentAtomic({
		id: existing?.id ?? `tex_${randomUUID()}`,
		sessionId,
		runId,
		toolCallId,
		toolName,
		argsHash,
		argsSummary,
		replayPolicy,
		approvalId: ctx.approval?.id,
		expectedApprovalArgsHash: ctx.approval && !resumingBoundApproval ? argsHash : undefined,
	});
	if (!intent) {
		return blockWithReceipt(
			"blocked",
			"Approval verification failed: authorization already consumed or revoked.",
			"APPROVAL_ALREADY_USED",
			ctx.approval?.id,
		);
	}
	emit(
		sessionId,
		"tool.intent",
		{
			toolCallId,
			toolName,
			replayPolicy,
			attempt: intent.attempt,
			...(intent.approvalId ? { approvalId: intent.approvalId } : {}),
		},
		runId,
	);

	// 4. Execute outside ANY DB transaction.
	const startedAt = performance.now();
	let execResult: AgentToolResult<unknown>;
	let isError = false;
	const execCtx: ToolExecutionContext = {
		sessionId,
		runId,
		toolCallId,
		...(ctx.nestedCall ? { nestedCall: ctx.nestedCall } : {}),
	};
	if (ctx.assistantMessage) {
		const tc: AgentToolCall = {
			type: "toolCall",
			id: toolCallId,
			name: toolName,
			arguments: args as Record<string, any>,
		};
		const outcome = await toolExecutionAls.run(execCtx, () =>
			runToolCall(tc, {
				tools: [spec.tool],
				assistantMessage: ctx.assistantMessage!,
				context: { messages: store.listMessages(sessionId).map((m) => m.message), tools: [spec.tool] },
				signal: ctx.signal,
				onUpdate: ctx.onUpdate,
			}),
		);
		execResult = outcome.result;
		isError = outcome.isError;
	} else {
		try {
			execResult = await toolExecutionAls.run(execCtx, () =>
				spec.tool.execute(toolCallId, args as never, ctx.signal, ctx.onUpdate),
			);
			isError = execResult.isError === true;
		} catch (error) {
			execResult = {
				content: [
					{ type: "text", text: redactor.text(error instanceof Error ? error.message : String(error), 2_048) },
				],
				details: { code: "TOOL_ERROR" },
				isError: true,
			};
			isError = true;
		}
	}
	const durationMs = Math.round(performance.now() - startedAt);

	// If Runtime began shutting down while this tool was in flight and the tool ended in an error/abort,
	// leave the execution as `unknown` (do NOT silently persist a fake completion or retry it!).
	if (ctx.isClosing?.() && isError) {
		const note = "Runtime closed while tool execution was in flight; outcome unknown.";
		store.markToolUnknown(runId, toolCallId, note);
		emit(sessionId, "tool.unknown", { toolCallId, toolName, replayPolicy }, runId);
		return { result: execResult, isError: true, durationMs };
	}

	// 5. Immediately persist canonical `toolResult` message + durable receipt in ONE short transaction!
	const tr = toResultMessage(toolCallId, toolName, execResult, isError, now(), durationMs);
	store.recordToolOutcomeAtomic({
		id: intent.id,
		sessionId,
		runId,
		toolCallId,
		toolName,
		argsHash,
		argsSummary,
		replayPolicy,
		status: isError ? "error" : "completed",
		approvalId: intent.approvalId,
		message: tr,
		authSource: ctx.authSource,
		isError,
		durationMs,
		...(isError ? { errorSummary: "Tool returned an error result." } : {}),
	});
	emit(sessionId, "tool.completed", { toolCallId, toolName, isError, durationMs, attempt: intent.attempt }, runId);
	return { result: { content: tr.content, details: tr.details, isError }, isError, durationMs };
}

/**
 * Reconcile unfinished `intent` / `unknown` tool executions for an `interrupted` run
 * before allowing `resumeRun()` to continue.
 * Returns any tool executions whose outcome remains UNKNOWN (blocking resumption).
 */
export async function reconcileInterruptedTools(
	deps: ToolRunnerDeps,
	ctx: {
		sessionId: string;
		runId: string;
		epoch: number;
		authSource: string;
		assistantMessage: AssistantMessage | undefined;
		toolSpecsByName: ReadonlyMap<string, RuntimeToolSpec>;
		signal?: AbortSignal;
		isClosing?: () => boolean;
		checkAndChargeBudget: () => { ok: true } | { ok: false; reason: string; code: string };
	},
): Promise<{
	unknownToolCalls: Array<{ toolCallId: string; toolName: string; replayPolicy: ReplayPolicy; reason?: string }>;
	limitReached?: boolean;
}> {
	const { store, redactor, now, emit } = deps;
	const { sessionId, runId, assistantMessage, toolSpecsByName } = ctx;
	const toolCalls = assistantMessage
		? assistantMessage.content.filter((b): b is AgentToolCall => b.type === "toolCall")
		: [];
	const blockedUnknown: Array<{ toolCallId: string; toolName: string; replayPolicy: ReplayPolicy; reason?: string }> =
		[];

	// Reuse any confirmed receipts whose toolResult message isn't yet linked (idempotent).
	for (const tc of toolCalls) {
		if (store.hasToolResultForRun(runId, tc.id)) continue;
		const existing = store.getToolExecution(runId, tc.id);
		if (existing && existing.status !== "intent" && existing.status !== "unknown") {
			emit(sessionId, "tool.reused", { toolCallId: tc.id, toolName: tc.name, via: "receipt" }, runId);
		}
	}

	const unfinished: ToolExecutionRecord[] = store.listUnfinishedToolExecutions(sessionId, runId);
	for (const exec of unfinished) {
		if (ctx.isClosing?.() || ctx.signal?.aborted) {
			break;
		}
		if (exec.status === "unknown") {
			blockedUnknown.push({
				toolCallId: exec.toolCallId,
				toolName: exec.toolName,
				replayPolicy: exec.replayPolicy,
				reason: exec.recoveryNote ?? "Outcome unknown; explicit verification required.",
			});
			continue;
		}

		// Nested read-only programmatic sub-calls (`:sub:`) have no top-level assistant toolCall;
		// mark interrupted `safe` sub-call intents cleanly as `error` so they never falsely deadlock recovery.
		if (exec.toolCallId.includes(":sub:") && exec.replayPolicy === "safe") {
			store.upsertNestedToolAudit({
				id: exec.id,
				sessionId,
				runId,
				toolCallId: exec.toolCallId,
				toolName: exec.toolName,
				argsHash: exec.argsHash,
				argsSummary: exec.argsSummary,
				replayPolicy: exec.replayPolicy,
				status: "error",
				isError: true,
				errorSummary: "Parent programmatic execution was interrupted.",
			});
			continue;
		}

		// status === "intent"
		if (exec.replayPolicy === "never" && !exec.retryAllowed) {
			const note = "Interrupted after intent write; replay policy is NEVER. Explicit verification required.";
			store.markToolUnknown(runId, exec.toolCallId, note);
			emit(
				sessionId,
				"tool.unknown",
				{ toolCallId: exec.toolCallId, toolName: exec.toolName, replayPolicy: "never" },
				runId,
			);
			blockedUnknown.push({
				toolCallId: exec.toolCallId,
				toolName: exec.toolName,
				replayPolicy: "never",
				reason: note,
			});
			continue;
		}

		const spec = toolSpecsByName.get(exec.toolName);
		const tc = toolCalls.find((c) => c.id === exec.toolCallId);

		if (exec.replayPolicy === "query" && !exec.retryAllowed) {
			if (!spec?.verify) {
				const note = "QUERY replay policy has no verify() probe configured.";
				store.markToolUnknown(runId, exec.toolCallId, note);
				emit(
					sessionId,
					"tool.unknown",
					{ toolCallId: exec.toolCallId, toolName: exec.toolName, replayPolicy: "query" },
					runId,
				);
				blockedUnknown.push({
					toolCallId: exec.toolCallId,
					toolName: exec.toolName,
					replayPolicy: "query",
					reason: note,
				});
				continue;
			}
			try {
				const probe = await spec.verify({
					sessionId,
					runId,
					toolCallId: exec.toolCallId,
					toolName: exec.toolName,
					args: tc?.arguments ?? exec.argsSummary,
					intent: exec,
				});
				if (probe.state === "applied") {
					const tr = toResultMessage(
						exec.toolCallId,
						exec.toolName,
						probe.result,
						probe.result.isError === true,
						now(),
					);
					store.recordToolOutcomeAtomic({
						id: exec.id,
						sessionId,
						runId,
						toolCallId: exec.toolCallId,
						toolName: exec.toolName,
						argsHash: exec.argsHash,
						argsSummary: exec.argsSummary,
						replayPolicy: exec.replayPolicy,
						status: probe.result.isError ? "error" : "completed",
						approvalId: exec.approvalId,
						message: tr,
						authSource: ctx.authSource,
						isError: probe.result.isError === true,
						recoveryNote: probe.note ?? "Verified applied via QUERY probe; reused without replay.",
					});
					emit(
						sessionId,
						"tool.reused",
						{ toolCallId: exec.toolCallId, toolName: exec.toolName, via: "query_verify" },
						runId,
					);
					continue;
				}
				if (probe.state === "unknown") {
					const note = probe.reason ?? "QUERY verify probe returned unknown.";
					store.markToolUnknown(runId, exec.toolCallId, note);
					emit(
						sessionId,
						"tool.unknown",
						{ toolCallId: exec.toolCallId, toolName: exec.toolName, replayPolicy: "query" },
						runId,
					);
					blockedUnknown.push({
						toolCallId: exec.toolCallId,
						toolName: exec.toolName,
						replayPolicy: "query",
						reason: note,
					});
					continue;
				}
				// probe.state === "not_applied" -> fall through to controlled re-execution below!
			} catch (error) {
				const note = `QUERY verify probe failed: ${redactor.safeError(error, ctx.authSource)}`;
				store.markToolUnknown(runId, exec.toolCallId, note);
				emit(
					sessionId,
					"tool.unknown",
					{ toolCallId: exec.toolCallId, toolName: exec.toolName, replayPolicy: "query" },
					runId,
				);
				blockedUnknown.push({
					toolCallId: exec.toolCallId,
					toolName: exec.toolName,
					replayPolicy: "query",
					reason: note,
				});
				continue;
			}
		}

		// Eligible to retry: `safe`, QUERY `not_applied`, or explicitly resolved `not_applied (retry: true)`.
		// Still strictly subject to current tool binding, permissions, single-use approval, and remaining budget!
		if (!spec || !tc) {
			const note = `Tool "${exec.toolName}" is unavailable in current session binding; cannot safely retry.`;
			store.markToolUnknown(runId, exec.toolCallId, note);
			blockedUnknown.push({
				toolCallId: exec.toolCallId,
				toolName: exec.toolName,
				replayPolicy: exec.replayPolicy,
				reason: note,
			});
			continue;
		}
		if (spec.requiresApproval && !exec.approvalId) {
			const note = `Tool "${exec.toolName}" requires approval and has no bound approval grant to retry.`;
			store.markToolUnknown(runId, exec.toolCallId, note);
			blockedUnknown.push({
				toolCallId: exec.toolCallId,
				toolName: exec.toolName,
				replayPolicy: exec.replayPolicy,
				reason: note,
			});
			continue;
		}
		const approval = exec.approvalId ? store.getPendingRequest(exec.approvalId) : undefined;
		const outcome = await executeTrackedTool(deps, {
			sessionId,
			runId,
			epoch: ctx.epoch,
			authSource: ctx.authSource,
			toolCallId: tc.id,
			spec,
			args: tc.arguments,
			assistantMessage,
			approval,
			signal: ctx.signal,
			isClosing: ctx.isClosing,
			checkAndChargeBudget: ctx.checkAndChargeBudget,
		});
		if (outcome.limitReached) {
			return { unknownToolCalls: blockedUnknown, limitReached: true };
		}
	}

	return { unknownToolCalls: blockedUnknown };
}
