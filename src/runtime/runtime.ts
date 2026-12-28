import { randomUUID } from "node:crypto";
import type { Api, AssistantMessage, FetchFunction, Model, Models, ToolResultMessage } from "@earendil-works/pi-ai";
import type { Agent, AgentEvent, AgentMessage, AgentTool, AgentToolCall, StreamFn } from "../engine/index.ts";
import { type AgentExecutionLimits, type AgentLimitReached, createConversationAgent } from "../model/index.ts";
import { createRedactor, type Redactor } from "./redact.ts";
import { RuntimeStore } from "./store.ts";
import type {
	CreateSessionOptions,
	RecoverySummary,
	RunInputRecord,
	RunRecord,
	RuntimeEvent,
	RuntimeEventListener,
	RuntimeEventType,
	RuntimeOptions,
	SessionExecutionBinding,
	SessionRecord,
	SteerRunResult,
	StopRunResult,
	StoredMessageRecord,
	SubmitRunOptions,
	SubmitRunResult,
} from "./types.ts";

interface ResolvedBinding {
	tools: AgentTool<any>[];
	limits?: AgentExecutionLimits;
	model: Model<Api>;
	authSource: string;
	streamFn?: StreamFn;
	fetch?: FetchFunction;
}

interface PendingSteer {
	inputId: string;
	text: string;
}

interface ActiveRunContext {
	sessionId: string;
	runId: string;
	epoch: number;
	agent: Agent;
	authSource: string;
	cancelled: boolean;
	sawInitialPromptUser: boolean;
	inFlightSteers: PendingSteer[];
	consumedAwaitingRequest: PendingSteer[];
	limitHit?: AgentLimitReached;
	lastStopReason?: string;
	lastErrorMessage?: string;
	lastAssistantText?: string;
	promise: Promise<void>;
	resolvePromise: () => void;
}

function extractAssistantText(message: AssistantMessage): string {
	return message.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("");
}

function extractUserText(message: AgentMessage): string {
	if (message.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("");
}

function extractToolCalls(message: AgentMessage | undefined): AgentToolCall[] {
	if (!message || message.role !== "assistant") return [];
	return message.content.filter((b): b is AgentToolCall => b.type === "toolCall");
}

function isTerminalRunStatus(status: RunRecord["status"]): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

/**
 * Minimal M2-1 Runtime:
 * - Single SQLite store with short atomic transactions (WAL + synchronous=FULL)
 * - Isolated sessions, FIFO queued runs vs mid-run steering (3-stage delivery tracking)
 * - Targeted stop by `(sessionId, runId)` with monotonic `epoch` fencing
 * - Pure side-effect-free `openRuntime()` recovery (`running -> interrupted`)
 * - Reuses M1 `createConversationAgent` without touching vendored Pi
 */
export class Runtime {
	private readonly store: RuntimeStore;
	private readonly redactor: Redactor;
	private readonly now: () => number;
	private readonly models?: Models;
	private readonly defaultModel: Model<Api>;
	private readonly defaultAuthSource: string;
	private readonly defaultStreamFn?: StreamFn;
	private readonly defaultFetch?: FetchFunction;
	private readonly defaultLimits?: AgentExecutionLimits;
	private readonly maxConcurrentRuns: number;

	private readonly bindings = new Map<string, ResolvedBinding>();
	private readonly activatedSessions = new Set<string>();
	private readonly activeBySession = new Map<string, ActiveRunContext>();
	private readonly activeByRun = new Map<string, ActiveRunContext>();
	private readonly listeners = new Set<RuntimeEventListener>();
	private closed = false;

	constructor(options: RuntimeOptions) {
		this.now = options.now ?? Date.now;
		this.models = options.models;
		this.defaultModel = options.defaultModel;
		this.defaultAuthSource = options.defaultAuthSource ?? "local";
		this.defaultStreamFn = options.streamFn;
		this.defaultFetch = options.fetch;
		this.defaultLimits = options.defaultLimits;
		const cap = options.maxConcurrentRuns ?? 4;
		if (!Number.isSafeInteger(cap) || cap <= 0) {
			throw new Error(`Invalid maxConcurrentRuns: expected positive integer, got ${cap}.`);
		}
		this.maxConcurrentRuns = cap;
		this.redactor = createRedactor(options.redactSecrets);
		this.store = new RuntimeStore(options.dbPath, this.redactor, this.now);
	}

	private assertOpen(): void {
		if (this.closed) throw new Error("Runtime is closed.");
	}

	private emit(
		sessionId: string,
		type: RuntimeEventType,
		payload: Record<string, unknown>,
		runId?: string,
	): RuntimeEvent {
		const event = this.store.appendEvent(sessionId, type, payload, runId);
		this.notifyListeners(event);
		return event;
	}

	private notifyListeners(event: RuntimeEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// Observer errors must not break runtime transitions.
			}
		}
	}

	private getBinding(sessionId: string): ResolvedBinding {
		const existing = this.bindings.get(sessionId);
		if (existing) return existing;
		return {
			tools: [],
			limits: this.defaultLimits,
			model: this.defaultModel,
			authSource: this.defaultAuthSource,
			streamFn: this.defaultStreamFn,
			fetch: this.defaultFetch,
		};
	}

	subscribe(listener: RuntimeEventListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Side-effect-free recovery: marks orphaned `running` runs as `interrupted`.
	 * Never fires model requests, executes tools, or auto-starts queued runs.
	 */
	recover(): RecoverySummary {
		this.assertOpen();
		let interruptedRuns = 0;
		for (const run of this.store.listRunningRuns()) {
			if (this.activeByRun.has(run.id)) continue;
			const updated = this.store.transitionRunStatus(run.sessionId, run.id, ["running"], "interrupted", {
				expectedEpoch: run.epoch,
				errorSummary: "Process exited while run was active.",
			});
			if (!updated) continue;
			interruptedRuns++;
			this.emit(run.sessionId, "run.interrupted", { runId: run.id, epoch: run.epoch }, run.id);
		}
		return { interruptedRuns, queuedRuns: this.store.countQueuedRuns() };
	}

	createSession(options: CreateSessionOptions = {}): SessionRecord {
		this.assertOpen();
		const id = options.id?.trim() || `sess_${randomUUID()}`;
		const model = options.model ?? this.defaultModel;
		const { session, event } = this.store.createSession({
			id,
			title: options.title,
			systemPrompt: options.systemPrompt,
			modelProvider: model.provider,
			modelId: model.id,
			modelApi: model.api,
			modelBaseUrl: model.baseUrl || undefined,
		});
		this.bindings.set(session.id, {
			tools: options.tools ? [...options.tools] : [],
			limits: options.limits ?? this.defaultLimits,
			model,
			authSource: options.authSource ?? this.defaultAuthSource,
			streamFn: options.streamFn ?? this.defaultStreamFn,
			fetch: options.fetch ?? this.defaultFetch,
		});
		this.notifyListeners(event);
		return session;
	}

	configureSession(sessionId: string, binding: SessionExecutionBinding): void {
		this.assertOpen();
		if (!this.store.getSession(sessionId)) {
			throw new Error(`Session "${sessionId}" not found.`);
		}
		const prev = this.getBinding(sessionId);
		this.bindings.set(sessionId, {
			tools: binding.tools !== undefined ? [...binding.tools] : prev.tools,
			limits: binding.limits ?? prev.limits,
			model: binding.model ?? prev.model,
			authSource: binding.authSource ?? prev.authSource,
			streamFn: binding.streamFn ?? prev.streamFn,
			fetch: binding.fetch ?? prev.fetch,
		});
	}

	getSession(sessionId: string): SessionRecord | undefined {
		this.assertOpen();
		return this.store.getSession(sessionId);
	}

	listSessions(): SessionRecord[] {
		this.assertOpen();
		return this.store.listSessions();
	}

	getHistory(sessionId: string): StoredMessageRecord[] {
		this.assertOpen();
		return this.store.listMessages(sessionId);
	}

	getRun(sessionId: string, runId: string): RunRecord | undefined {
		this.assertOpen();
		return this.store.getRun(sessionId, runId);
	}

	listRuns(sessionId: string): RunRecord[] {
		this.assertOpen();
		return this.store.listRuns(sessionId);
	}

	listInputs(sessionId: string, runId?: string): RunInputRecord[] {
		this.assertOpen();
		return this.store.listInputs(sessionId, runId);
	}

	listEvents(sessionId: string, runId?: string): RuntimeEvent[] {
		this.assertOpen();
		return this.store.listEvents(sessionId, runId);
	}

	async waitForRun(sessionId: string, runId: string): Promise<RunRecord | undefined> {
		const live = this.activeByRun.get(runId);
		if (live && live.sessionId === sessionId) {
			await live.promise;
		}
		return this.store.getRun(sessionId, runId);
	}

	async waitForSessionIdle(sessionId: string): Promise<void> {
		while (true) {
			const live = this.activeBySession.get(sessionId);
			if (!live) return;
			await live.promise;
		}
	}

	/**
	 * Submit a new prompt run in a session.
	 * Activates automatic queue advancement for this session during the current runtime lifetime.
	 */
	submit(sessionId: string, prompt: string, options: SubmitRunOptions = {}): SubmitRunResult {
		this.assertOpen();
		if (typeof prompt !== "string" || prompt.trim().length === 0) {
			throw new Error("Prompt must not be empty or whitespace-only.");
		}
		if (!this.store.getSession(sessionId)) {
			throw new Error(`Session "${sessionId}" not found.`);
		}

		this.activatedSessions.add(sessionId);
		const runId = options.runId?.trim() || `run_${randomUUID()}`;
		const blocking = this.store.getBlockingRun(sessionId);
		const slotAvailable = this.activeByRun.size < this.maxConcurrentRuns;

		if (blocking || this.activeBySession.has(sessionId) || !slotAvailable) {
			const run = this.store.createRun({ id: runId, sessionId, status: "queued", promptText: prompt });
			this.emit(sessionId, "run.queued", { runId, epoch: run.epoch }, runId);
			return { sessionId, runId, status: "queued", epoch: run.epoch };
		}

		const run = this.store.createRun({ id: runId, sessionId, status: "running", promptText: prompt });
		this.emit(sessionId, "run.started", { runId, epoch: run.epoch }, runId);
		this.launchRun(run, options.limits);
		return { sessionId, runId, status: "running", epoch: run.epoch };
	}

	/**
	 * Explicitly kick off eligible queued runs across sessions (up to `maxConcurrentRuns`).
	 * Once started, subsequent queued runs advance automatically as earlier runs settle.
	 */
	startPending(): RunRecord[] {
		this.assertOpen();
		for (const sessionId of this.store.listQueuedSessions()) {
			this.activatedSessions.add(sessionId);
		}
		return this.pumpQueues();
	}

	/**
	 * Inject a steering instruction into an actively running execution.
	 * Persists `accepted` before enqueueing into Pi; tracks `consumed` (`message_end`)
	 * and `sent_to_model` (`prepareRequest`) distinctly.
	 */
	steer(sessionId: string, text: string, targetRunId?: string): SteerRunResult {
		this.assertOpen();
		if (typeof text !== "string" || text.trim().length === 0) {
			return { sessionId, runId: targetRunId ?? "", accepted: false, reason: "Steering text must not be empty." };
		}
		const active = this.activeBySession.get(sessionId);
		if (!active) {
			return {
				sessionId,
				runId: targetRunId ?? "",
				accepted: false,
				reason: "No active running execution to steer. Use submit() to queue new work.",
			};
		}
		if (targetRunId && active.runId !== targetRunId) {
			return {
				sessionId,
				runId: targetRunId,
				accepted: false,
				reason: `Target run "${targetRunId}" is not active ("${active.runId}").`,
			};
		}
		if (active.cancelled) {
			return { sessionId, runId: active.runId, accepted: false, reason: "Active run is cancelling." };
		}

		const inputId = `inp_${randomUUID()}`;
		const safeText = this.redactor.text(text, 16_384);
		this.store.createSteerInput({
			id: inputId,
			sessionId,
			runId: active.runId,
			epoch: active.epoch,
			text: safeText,
		});
		active.inFlightSteers.push({ inputId, text: safeText });
		this.emit(sessionId, "input.accepted", { inputId, kind: "steer", textLength: safeText.length }, active.runId);
		active.agent.steer({ role: "user", content: [{ type: "text", text }], timestamp: this.now() });
		return { sessionId, runId: active.runId, inputId, accepted: true };
	}

	/**
	 * Targeted cancellation by `(sessionId, runId)`.
	 * Cancelling a queued run never disrupts an active run; wrong/finished stops no-op cleanly.
	 */
	stopRun(sessionId: string, runId: string): StopRunResult {
		this.assertOpen();
		const run = this.store.getRun(sessionId, runId);
		if (!run) {
			return { sessionId, runId, cancelled: false, reason: "Run not found for this session." };
		}
		if (isTerminalRunStatus(run.status)) {
			return {
				sessionId,
				runId,
				cancelled: false,
				previousStatus: run.status,
				reason: `Run is already ${run.status}.`,
			};
		}

		if (run.status === "queued") {
			const updated = this.store.transitionRunStatus(sessionId, runId, ["queued"], "cancelled", {
				expectedEpoch: run.epoch,
				cancelRequested: true,
				setFinishedAt: true,
			});
			if (!updated) return { sessionId, runId, cancelled: false, reason: "Run state changed concurrently." };
			this.emit(sessionId, "run.cancelled", { runId, previousStatus: "queued" }, runId);
			return { sessionId, runId, cancelled: true, previousStatus: "queued" };
		}

		if (run.status === "interrupted") {
			this.fillMissingToolResults(sessionId, runId, "Run cancelled after interruption.");
			const updated = this.store.transitionRunStatus(sessionId, runId, ["interrupted"], "cancelled", {
				expectedEpoch: run.epoch,
				cancelRequested: true,
				setFinishedAt: true,
			});
			if (!updated) return { sessionId, runId, cancelled: false, reason: "Run state changed concurrently." };
			this.discardRemainingInputs(sessionId, runId, run.epoch);
			this.emit(sessionId, "run.cancelled", { runId, previousStatus: "interrupted" }, runId);
			this.pumpQueues();
			return { sessionId, runId, cancelled: true, previousStatus: "interrupted" };
		}

		// Active running run
		this.store.markRunCancelRequested(sessionId, runId, run.epoch);
		this.emit(sessionId, "run.cancel_requested", { runId }, runId);
		const live = this.activeByRun.get(runId);
		if (live && live.sessionId === sessionId) {
			live.cancelled = true;
			if (live.agent.hasQueuedMessages()) {
				live.agent.clearAllQueues();
			}
			live.agent.abort();
		} else {
			this.fillMissingToolResults(sessionId, runId, "Operation cancelled by user.");
			this.store.transitionRunStatus(sessionId, runId, ["running"], "cancelled", {
				expectedEpoch: run.epoch,
				cancelRequested: true,
				setFinishedAt: true,
			});
			this.discardRemainingInputs(sessionId, runId, run.epoch);
			this.emit(sessionId, "run.cancelled", { runId, previousStatus: "running" }, runId);
			this.pumpQueues();
		}
		return { sessionId, runId, cancelled: true, previousStatus: "running" };
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.store.close();
	}

	// ──────────────────── Internal Scheduling & Pi Wiring ────────────────────

	private pumpQueues(): RunRecord[] {
		if (this.closed) return [];
		const started: RunRecord[] = [];
		for (const sessionId of this.activatedSessions) {
			if (this.activeByRun.size >= this.maxConcurrentRuns) break;
			if (this.activeBySession.has(sessionId)) continue;
			if (this.store.getBlockingRun(sessionId)) continue;
			const next = this.store.getNextQueuedRun(sessionId);
			if (!next) continue;
			const transitioned = this.store.transitionRunStatus(sessionId, next.id, ["queued"], "running", {
				expectedEpoch: next.epoch,
				setStartedAt: true,
			});
			if (!transitioned) continue;
			this.emit(sessionId, "run.started", { runId: transitioned.id, epoch: transitioned.epoch }, transitioned.id);
			this.launchRun(transitioned);
			started.push(transitioned);
		}
		return started;
	}

	private isCurrentEpoch(ctx: ActiveRunContext): boolean {
		const row = this.store.getRun(ctx.sessionId, ctx.runId);
		return row !== undefined && row.epoch === ctx.epoch && row.status === "running";
	}

	private discardRemainingInputs(sessionId: string, runId: string, epoch: number): void {
		const ids = this.store.discardUnconsumedInputs(sessionId, runId, epoch);
		for (const inputId of ids) {
			this.emit(sessionId, "input.discarded", { inputId }, runId);
		}
	}

	private fillMissingToolResults(sessionId: string, runId: string, reason: string): void {
		const msgs = this.store.listMessages(sessionId);
		let lastAssistant: AssistantMessage | undefined;
		for (let i = msgs.length - 1; i >= 0; i--) {
			if (msgs[i].role === "assistant") {
				lastAssistant = msgs[i].message as AssistantMessage;
				break;
			}
		}
		if (!lastAssistant) return;
		const binding = this.getBinding(sessionId);
		for (const tc of extractToolCalls(lastAssistant)) {
			if (this.store.hasToolResultForRun(runId, tc.id)) continue;
			const tr: ToolResultMessage = {
				role: "toolResult",
				toolCallId: tc.id,
				toolName: tc.name,
				content: [{ type: "text", text: reason }],
				details: { code: "CANCELLED_OR_ERROR" },
				isError: true,
				timestamp: this.now(),
			};
			this.store.appendMessage(sessionId, tr, runId, binding.authSource);
		}
	}

	private launchRun(run: RunRecord, limitsOverride?: AgentExecutionLimits): void {
		const binding = this.getBinding(run.sessionId);
		const session = this.store.getSession(run.sessionId)!;
		const history = this.store.listMessages(run.sessionId).map((m) => m.message);

		let resolvePromise = () => {};
		const promise = new Promise<void>((resolve) => {
			resolvePromise = resolve;
		});

		const models =
			this.models ??
			({
				streamSimple: () => {
					throw new Error("No Models registry or streamFn configured.");
				},
			} as unknown as Models);

		const ctx: ActiveRunContext = {
			sessionId: run.sessionId,
			runId: run.id,
			epoch: run.epoch,
			agent: undefined as unknown as Agent,
			authSource: binding.authSource,
			cancelled: false,
			sawInitialPromptUser: false,
			inFlightSteers: [],
			consumedAwaitingRequest: [],
			promise,
			resolvePromise,
		};

		const agent = createConversationAgent({
			models,
			model: binding.model,
			systemPrompt: history.length === 0 ? session.systemPrompt : undefined,
			tools: [...binding.tools],
			streamFn: binding.streamFn,
			fetch: binding.fetch,
			limits: limitsOverride ?? binding.limits ?? this.defaultLimits,
			onLimitReached: (limit) => {
				ctx.limitHit = limit;
			},
		});
		agent.sessionId = run.sessionId;
		if (history.length > 0) {
			agent.state.messages = history;
		}
		ctx.agent = agent;

		// Wrap prepareRequest to mark `consumed` steering inputs as `sent_to_model` right before streamFn.
		const origPrepareRequest = agent.prepareRequest;
		agent.prepareRequest = async (request, signal) => {
			if (!signal?.aborted && !ctx.cancelled && this.isCurrentEpoch(ctx) && ctx.consumedAwaitingRequest.length > 0) {
				const sent = ctx.consumedAwaitingRequest.splice(0);
				for (const item of sent) {
					if (this.store.markInputSentToModel(item.inputId, ctx.sessionId, ctx.runId, ctx.epoch)) {
						this.emit(ctx.sessionId, "input.sent_to_model", { inputId: item.inputId }, ctx.runId);
					}
				}
			}
			const res = await origPrepareRequest?.(request, signal);
			return res === undefined ? undefined : res;
		};

		let persistedInitialSystem = history.length > 0;
		agent.subscribe((event: AgentEvent) => {
			if (!this.isCurrentEpoch(ctx)) return;
			if (event.type === "message_start" && !persistedInitialSystem && event.message.role !== "system") {
				const lead = agent.state.messages[0];
				if (lead?.role === "system") {
					this.store.appendMessage(ctx.sessionId, lead, ctx.runId, ctx.authSource);
					persistedInitialSystem = true;
				}
			}
			if (event.type === "tool_execution_start") {
				this.emit(
					ctx.sessionId,
					"tool.started",
					{ toolCallId: event.toolCallId, toolName: event.toolName },
					ctx.runId,
				);
				return;
			}
			if (event.type === "tool_execution_end") {
				this.emit(
					ctx.sessionId,
					"tool.completed",
					{
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						isError: event.isError,
						...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
					},
					ctx.runId,
				);
				return;
			}
			if (event.type !== "message_end") return;
			const msg = event.message;

			if (msg.role === "user") {
				if (!ctx.sawInitialPromptUser) {
					ctx.sawInitialPromptUser = true;
				} else if (ctx.inFlightSteers.length > 0) {
					const text = this.redactor.text(extractUserText(msg), 16_384);
					if (ctx.inFlightSteers[0].text === text) {
						const item = ctx.inFlightSteers.shift()!;
						if (this.store.markInputConsumed(item.inputId, ctx.sessionId, ctx.runId, ctx.epoch)) {
							this.emit(ctx.sessionId, "input.consumed", { inputId: item.inputId }, ctx.runId);
							ctx.consumedAwaitingRequest.push(item);
						}
					}
				}
				this.store.appendMessage(ctx.sessionId, msg, ctx.runId, ctx.authSource);
				return;
			}

			if (msg.role === "assistant") {
				ctx.lastStopReason = msg.stopReason;
				if (msg.errorMessage) ctx.lastErrorMessage = msg.errorMessage;
				if (msg.stopReason !== "aborted" && msg.stopReason !== "error") {
					ctx.lastAssistantText = extractAssistantText(msg);
				}
				this.store.appendMessage(ctx.sessionId, msg, ctx.runId, ctx.authSource);
				return;
			}

			this.store.appendMessage(ctx.sessionId, msg, ctx.runId, ctx.authSource);
		});

		this.activeBySession.set(ctx.sessionId, ctx);
		this.activeByRun.set(ctx.runId, ctx);

		void (async () => {
			try {
				await agent.prompt(run.promptText);
			} catch (error) {
				ctx.lastStopReason = ctx.cancelled ? "aborted" : "error";
				ctx.lastErrorMessage = error instanceof Error ? error.message : String(error);
			} finally {
				this.finalizeRun(ctx);
			}
		})();
	}

	private finalizeRun(ctx: ActiveRunContext): void {
		if (this.activeBySession.get(ctx.sessionId) === ctx) this.activeBySession.delete(ctx.sessionId);
		if (this.activeByRun.get(ctx.runId) === ctx) this.activeByRun.delete(ctx.runId);

		try {
			if (ctx.agent.hasQueuedMessages()) {
				ctx.agent.clearAllQueues();
			}
			const current = this.store.getRun(ctx.sessionId, ctx.runId);
			if (!current || current.epoch !== ctx.epoch || current.status !== "running") {
				return;
			}

			this.discardRemainingInputs(ctx.sessionId, ctx.runId, ctx.epoch);

			if (ctx.cancelled || current.cancelRequested || ctx.lastStopReason === "aborted") {
				this.fillMissingToolResults(ctx.sessionId, ctx.runId, "Operation cancelled by user.");
				const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "cancelled", {
					expectedEpoch: ctx.epoch,
					cancelRequested: true,
					setFinishedAt: true,
				});
				if (updated) {
					this.emit(ctx.sessionId, "run.cancelled", { runId: ctx.runId, previousStatus: "running" }, ctx.runId);
				}
			} else if (ctx.lastStopReason === "error") {
				const safeErr = this.redactor.safeError(ctx.lastErrorMessage, ctx.authSource);
				this.fillMissingToolResults(ctx.sessionId, ctx.runId, safeErr);
				const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "failed", {
					expectedEpoch: ctx.epoch,
					errorSummary: safeErr,
					setFinishedAt: true,
				});
				if (updated) {
					this.emit(ctx.sessionId, "run.failed", { errorSummary: safeErr }, ctx.runId);
				}
			} else if (ctx.limitHit) {
				const summary = `Stopped: reached ${ctx.limitHit.kind} limit (${ctx.limitHit.used}/${ctx.limitHit.limit}).`;
				const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "failed", {
					expectedEpoch: ctx.epoch,
					errorSummary: summary,
					limitKind: ctx.limitHit.kind,
					limitUsed: ctx.limitHit.used,
					limitMax: ctx.limitHit.limit,
					setFinishedAt: true,
				});
				if (updated) {
					this.emit(
						ctx.sessionId,
						"run.limit_reached",
						{
							kind: ctx.limitHit.kind,
							used: ctx.limitHit.used,
							limit: ctx.limitHit.limit,
							hadQueuedMessages: ctx.limitHit.hadQueuedMessages,
						},
						ctx.runId,
					);
				}
			} else {
				const updated = this.store.transitionRunStatus(ctx.sessionId, ctx.runId, ["running"], "completed", {
					expectedEpoch: ctx.epoch,
					resultText: ctx.lastAssistantText ?? "",
					setFinishedAt: true,
				});
				if (updated) {
					this.emit(
						ctx.sessionId,
						"run.completed",
						{
							runId: ctx.runId,
							stopReason: ctx.lastStopReason ?? "stop",
							resultLength: (ctx.lastAssistantText ?? "").length,
						},
						ctx.runId,
					);
				}
			}
		} finally {
			ctx.resolvePromise();
		}

		if (!this.closed) {
			this.pumpQueues();
		}
	}
}

export function openRuntime(options: RuntimeOptions): { runtime: Runtime; recovery: RecoverySummary } {
	const runtime = new Runtime(options);
	const recovery = runtime.recover();
	return { runtime, recovery };
}
