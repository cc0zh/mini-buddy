import type { Api, FetchFunction, Model, Models } from "@earendil-works/pi-ai";
import type { AgentMessage, AgentTool, StreamFn } from "../engine/index.ts";
import type { AgentExecutionLimits } from "../model/index.ts";

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

export type RunInputStatus = "accepted" | "consumed" | "sent_to_model" | "discarded";

export type RuntimeEventType =
	| "session.created"
	| "run.queued"
	| "run.started"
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

export interface SessionExecutionBinding {
	tools?: readonly AgentTool<any>[];
	limits?: AgentExecutionLimits;
	model?: Model<Api>;
	authSource?: string;
	streamFn?: StreamFn;
	fetch?: FetchFunction;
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

export interface RecoverySummary {
	interruptedRuns: number;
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
	/** Global cap on simultaneously executing `running` runs. Defaults to 4. */
	maxConcurrentRuns?: number;
	/** Explicit secret strings scrubbed before any persistence write. */
	redactSecrets?: readonly string[];
	now?: () => number;
}

export type RuntimeEventListener = (event: RuntimeEvent) => void;
