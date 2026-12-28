import type { Api, FetchFunction, Model, Models } from "@earendil-works/pi-ai";
import type { AgentMessage, AgentTool, StreamFn } from "../engine/index.ts";
import type { AgentExecutionLimits } from "../model/index.ts";

export type RunStatus =
	| "queued"
	| "running"
	| "waiting_input"
	| "waiting_approval"
	| "ready"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

export type RunInputStatus = "accepted" | "consumed" | "sent_to_model" | "discarded";

export type PendingRequestKind = "question" | "approval";

export type PendingRequestStatus = "pending" | "answered" | "approved" | "denied" | "revoked" | "cancelled" | "expired";

export type RuntimeEventType =
	| "session.created"
	| "run.queued"
	| "run.started"
	| "run.waiting_input"
	| "run.waiting_approval"
	| "run.ready"
	| "run.cancel_requested"
	| "run.cancelled"
	| "run.completed"
	| "run.failed"
	| "run.interrupted"
	| "run.limit_reached"
	| "input.accepted"
	| "input.consumed"
	| "input.sent_to_model"
	| "input.discarded"
	| "ask.answered"
	| "approval.decided"
	| "approval.revoked"
	| "approval.blocked"
	| "ask.expired"
	| "tool.started"
	| "tool.completed";

export interface SessionRecord {
	id: string;
	title?: string;
	systemPrompt?: string;
	modelProvider: string;
	modelId: string;
	modelApi: string;
	modelBaseUrl?: string;
	activeRunId?: string;
	nextSeq: number;
	createdAt: number;
	updatedAt: number;
}

export interface RunRecord {
	id: string;
	sessionId: string;
	epoch: number;
	status: RunStatus;
	promptText: string;
	resultText?: string;
	errorSummary?: string;
	turnsUsed: number;
	toolCallsUsed: number;
	maxTurns: number;
	maxToolCalls: number;
	limitKind?: "max_turns" | "max_tool_calls";
	limitUsed?: number;
	limitMax?: number;
	cancelRequested: boolean;
	createdAt: number;
	startedAt?: number;
	updatedAt: number;
	finishedAt?: number;
}

export interface RunInputRecord {
	id: string;
	sessionId: string;
	runId: string;
	epoch: number;
	kind: "steer";
	status: RunInputStatus;
	text: string;
	createdAt: number;
	consumedAt?: number;
	sentAt?: number;
	discardedAt?: number;
}

export interface PendingRequestRecord {
	id: string;
	sessionId: string;
	runId: string;
	epoch: number;
	kind: PendingRequestKind;
	status: PendingRequestStatus;
	prompt: string;
	options?: string[];
	toolCallId: string;
	toolName: string;
	argsHash?: string;
	argsSummary?: unknown;
	resourceVersion?: string;
	responseText?: string;
	decisionNote?: string;
	/** Single-source reference to the canonical `messages.id` row storing the outcome. */
	resultMessageId?: number;
	expiresAt?: number;
	createdAt: number;
	resolvedAt?: number;
	consumedAt?: number;
}

export interface RuntimeEvent {
	id: number;
	sessionId: string;
	runId?: string;
	seq: number;
	type: RuntimeEventType;
	payload: Record<string, unknown>;
	createdAt: number;
}

export interface StoredMessageRecord {
	id: number;
	sessionId: string;
	runId?: string;
	seq: number;
	role: AgentMessage["role"];
	toolCallId?: string;
	message: AgentMessage;
	createdAt: number;
}

export interface RuntimeToolSpec {
	tool: AgentTool<any>;
	requiresApproval?: boolean;
	describeApproval?: (args: unknown) => string;
	approvalTtlMs?: number;
	/** Optional resource version snapshot captured at approval creation and re-checked right before execution. */
	getResourceVersion?: (args: unknown) => string | undefined | Promise<string | undefined>;
	/** Optional permission check re-run immediately before executing an approved call. */
	verifyPermission?: (args: unknown) => boolean | string | Promise<boolean | string>;
}

export type ToolBindingEntry = AgentTool<any> | RuntimeToolSpec;

export interface SessionExecutionBinding {
	tools?: readonly ToolBindingEntry[];
	limits?: AgentExecutionLimits;
	model?: Model<Api>;
	authSource?: string;
	streamFn?: StreamFn;
	fetch?: FetchFunction;
	questionTtlMs?: number;
}

export interface CreateSessionOptions extends SessionExecutionBinding {
	id?: string;
	title?: string;
	systemPrompt?: string;
}

export interface SubmitRunOptions {
	runId?: string;
	limits?: AgentExecutionLimits;
}

export interface SubmitRunResult {
	sessionId: string;
	runId: string;
	status: "running" | "queued";
	epoch: number;
}

export interface SteerRunResult {
	sessionId: string;
	runId: string;
	inputId?: string;
	accepted: boolean;
	reason?: string;
}

export interface StopRunResult {
	sessionId: string;
	runId: string;
	cancelled: boolean;
	previousStatus?: RunStatus;
	reason?: string;
}

export interface ReplyOptions {
	/** When false, persists the decision and transitions Run to `ready` without waking yet. Defaults to true. */
	wake?: boolean;
}

export interface ReplyResult {
	ok: boolean;
	sessionId: string;
	runId?: string;
	askId: string;
	kind?: PendingRequestKind;
	status?: PendingRequestStatus;
	runStatus?: RunStatus;
	reason?: string;
}

export interface RecoverySummary {
	interruptedRuns: number;
	readyRuns: number;
	waitingRuns: number;
	expiredRequests: number;
	queuedRuns: number;
}

export interface RuntimeOptions {
	dbPath: string;
	models?: Models;
	defaultModel: Model<Api>;
	defaultAuthSource?: string;
	streamFn?: StreamFn;
	fetch?: FetchFunction;
	defaultLimits?: AgentExecutionLimits;
	defaultQuestionTtlMs?: number;
	defaultApprovalTtlMs?: number;
	/** Global cap on simultaneously executing `running` runs. Defaults to 4. */
	maxConcurrentRuns?: number;
	/** Explicit secret strings scrubbed before any persistence write. */
	redactSecrets?: readonly string[];
	now?: () => number;
}

export type RuntimeEventListener = (event: RuntimeEvent) => void;
