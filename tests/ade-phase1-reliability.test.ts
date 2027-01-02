import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, JsonObject, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, normalizeContext } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReadOnlyFoldStrategy } from "../src/context/index.ts";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	agentLoop,
	agentLoopContinue,
	type StreamFn,
} from "../src/engine/index.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { Bm25fIndex } from "../src/memory/bm25f.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { createMemoryTools } from "../src/memory/tools.ts";
import { StructuredMemoryVault } from "../src/memory/vault.ts";
import { projectMemorySearchToolResult } from "../src/memory/view.ts";
import {
	attachContextHooks,
	insertEventTimeViews,
	markTrailingTurnView,
	partitionEphemeralViews,
} from "../src/runtime/context-hook.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { acquireOwnerLock, RuntimeBusyError } from "../src/runtime/owner-lock.ts";
import { createRedactor } from "../src/runtime/redact.ts";
import { RuntimeStore } from "../src/runtime/store.ts";
import { countMissedCronSlots } from "../src/scheduler/cron.ts";
import { SecretaryCoordinator } from "../src/secretary/coordinator.ts";
import { createSecretaryTools } from "../src/secretary/tools.ts";
import {
	type BrowserLikeContext,
	type BrowserLikePage,
	BrowserSessionManager,
	createBrowserTool,
} from "../src/tools/browser.ts";
import { executeQuickJsInWorker } from "../src/tools/run-code/executor.ts";
import { DEFAULT_RUN_CODE_LIMITS } from "../src/tools/run-code/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d) fs.rmSync(d, { recursive: true, force: true });
	}
});

const TEST_MODEL: Model<"openai-completions"> = {
	id: "gpt-4o-mini",
	name: "Test Model",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "http://127.0.0.1:0",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 16_000,
	maxTokens: 2_000,
};

function makeAssistantMessage(
	text: string,
	opts?: {
		inputTokens?: number;
		stopReason?: "stop" | "error" | "aborted" | "toolUse";
		errorMessage?: string;
		toolCalls?: Array<{ id: string; name: string; arguments: JsonObject }>;
	},
): AssistantMessage {
	const input = opts?.inputTokens ?? 200;
	const content: AssistantMessage["content"] = [];
	if (text) content.push({ type: "text", text });
	for (const tc of opts?.toolCalls ?? []) {
		content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments });
	}
	return {
		role: "assistant",
		content,
		api: TEST_MODEL.api,
		provider: TEST_MODEL.provider,
		model: TEST_MODEL.id,
		usage: {
			input,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: opts?.stopReason ?? (opts?.toolCalls?.length ? "toolUse" : "stop"),
		...(opts?.errorMessage ? { errorMessage: opts.errorMessage } : {}),
		timestamp: Date.now(),
	};
}

function createSimpleStreamFn(
	responder: (
		callIndex: number,
		context: Parameters<StreamFn>[1],
		options: Parameters<StreamFn>[2],
	) => Promise<AssistantMessage> | AssistantMessage,
): StreamFn {
	let callIndex = 0;
	return (_model, context, options) => {
		const idx = callIndex++;
		const stream = createAssistantMessageEventStream();
		void (async () => {
			try {
				const msg = await responder(idx, context, options);
				stream.push({ type: "start", partial: { ...msg, content: [] } });
				if (msg.stopReason === "error" || msg.stopReason === "aborted") {
					stream.push({ type: "error", reason: msg.stopReason, error: msg });
				} else {
					stream.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
				}
			} catch (err) {
				const errMsg = makeAssistantMessage("", {
					stopReason: "error",
					errorMessage: err instanceof Error ? err.message : String(err),
				});
				stream.push({ type: "error", reason: "error", error: errMsg });
			}
		})();
		return stream;
	};
}

const TEST_CAPABILITIES = {
	hasMemory: false,
	hasScheduler: false,
	hasBrowser: false,
	hasMcp: false,
	hasRunCode: false,
	hasWebFetch: false,
	hasWebSearch: false,
	hasShell: false,
	hasFileRead: false,
	hasCalculate: false,
};

// ============================================================================
// Area 1: Runtime Lifecycle, Crash Recovery, Concurrency, Shutdown & Locking
// ============================================================================
describe("Phase 1 Area 1 — Runtime Lifecycle, Concurrency, Shutdown & Locking", () => {
	it("agentLoop and agentLoopContinue settle cleanly on unexpected synchronous/async errors without hanging", async () => {
		const throwingStreamFn: StreamFn = () => {
			throw new Error("boom-unexpected-stream-failure");
		};
		const config = {
			model: TEST_MODEL,
			convertToLlm: (msgs: AgentMessage[]) => msgs as any,
		};

		const events1: AgentEvent[] = [];
		const stream1 = agentLoop(
			[{ role: "user", content: "hello", timestamp: Date.now() }],
			{ messages: [], tools: [] },
			config,
			undefined,
			throwingStreamFn,
		);
		for await (const ev of stream1) {
			events1.push(ev);
		}
		const result1 = await stream1.result();
		expect(events1.some((e) => e.type === "agent_end")).toBe(true);
		expect(result1.length).toBeGreaterThan(0);
		expect((result1[result1.length - 1] as AssistantMessage).stopReason).toBe("error");
		expect((result1[result1.length - 1] as AssistantMessage).errorMessage).toContain(
			"boom-unexpected-stream-failure",
		);

		const events2: AgentEvent[] = [];
		const stream2 = agentLoopContinue(
			{
				messages: [{ role: "user", content: "retry", timestamp: Date.now() }],
				tools: [],
			},
			config,
			undefined,
			throwingStreamFn,
		);
		for await (const ev of stream2) {
			events2.push(ev);
		}
		const result2 = await stream2.result();
		expect(events2.some((e) => e.type === "agent_end")).toBe(true);
		expect((result2[result2.length - 1] as AssistantMessage).stopReason).toBe("error");
	});

	it("acquireOwnerLock uses atomic claim, rejects second live owner, and respects fresh empty lock file grace", () => {
		const dir = makeTempDir("mb-lock-");
		const dbPath = path.join(dir, "runtime.sqlite");
		const lockPath = `${dbPath}.lock`;

		// 1. Atomic claim succeeds and blocks a second concurrent claim
		const lock1 = acquireOwnerLock(dbPath);
		expect(fs.existsSync(lockPath)).toBe(true);
		expect(() => acquireOwnerLock(dbPath)).toThrow(RuntimeBusyError);
		lock1.release();
		expect(fs.existsSync(lockPath)).toBe(false);

		// 2. Fresh empty lock file (<500ms) is treated as contention, not unlinked immediately
		fs.writeFileSync(lockPath, "", "utf8");
		expect(() => acquireOwnerLock(dbPath)).toThrow(RuntimeBusyError);
		expect(fs.existsSync(lockPath)).toBe(true);

		// 3. Stale empty lock file (>1s old) is reclaimed
		const oldTime = new Date(Date.now() - 2_000);
		fs.utimesSync(lockPath, oldTime, oldTime);
		const lock2 = acquireOwnerLock(dbPath);
		expect(fs.existsSync(lockPath)).toBe(true);
		lock2.release();
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it("RuntimeStore.transaction keeps txDepth balanced when BEGIN IMMEDIATE fails", () => {
		const store = new RuntimeStore(":memory:", createRedactor());
		try {
			const rawDb = (store as unknown as { db: { exec: (sql: string) => void } }).db;
			const origExec = rawDb.exec.bind(rawDb);
			let failOnce = true;
			rawDb.exec = (sql: string) => {
				if (failOnce && sql.startsWith("BEGIN IMMEDIATE")) {
					failOnce = false;
					throw new Error("SQLITE_BUSY: simulated");
				}
				return origExec(sql);
			};

			expect(() => store.transaction(() => 123)).toThrow("SQLITE_BUSY");
			// Subsequent top-level transaction must succeed (txDepth was not leaked to 1)
			const res = store.transaction(() => {
				store.createSession({
					id: "s1",
					modelProvider: "openai",
					modelId: "test",
					modelApi: "openai-completions",
					systemPrompt: "sys",
				});
				return store.getSession("s1")?.id;
			});
			expect(res).toBe("s1");
		} finally {
			store.close();
		}
	});

	it("Runtime.compactSession serializes against submit() and pumps queued runs after compaction", async () => {
		let summaryGateResolve!: () => void;
		const summaryGate = new Promise<void>((resolve) => {
			summaryGateResolve = resolve;
		});
		let summaryStartedResolve!: () => void;
		const summaryHasStarted = new Promise<void>((resolve) => {
			summaryStartedResolve = resolve;
		});

		const runOrder: string[] = [];
		const streamFn = createSimpleStreamFn(async (_idx, context) => {
			const sysText = JSON.stringify(context.messages[0] ?? "");
			if (sysText.includes("compaction") || sysText.includes("摘要") || sysText.includes("summar")) {
				runOrder.push("compact_start");
				summaryStartedResolve();
				await summaryGate;
				runOrder.push("compact_end");
				return makeAssistantMessage("Compacted summary.");
			}
			runOrder.push("turn");
			return makeAssistantMessage("Turn reply.");
		});

		const { runtime } = openRuntime({
			dbPath: ":memory:",
			defaultModel: TEST_MODEL,
			streamFn,
		});

		try {
			const session = runtime.createSession({});
			const r1 = runtime.submit(session.id, "first prompt");
			await runtime.waitForRun(session.id, r1.runId);
			const r2 = runtime.submit(session.id, "second prompt");
			await runtime.waitForRun(session.id, r2.runId);
			const r3 = runtime.submit(session.id, "third prompt");
			await runtime.waitForRun(session.id, r3.runId);
			runOrder.length = 0;

			const compactPromise = runtime.compactSession(session.id);
			const submitted = runtime.submit(session.id, "queued during compaction");

			await Promise.race([summaryHasStarted, new Promise((r) => setTimeout(r, 50))]);
			summaryGateResolve();

			await compactPromise;
			await runtime.waitForRun(session.id, submitted.runId);

			const compactEndIdx = runOrder.indexOf("compact_end");
			const turnIdx = runOrder.indexOf("turn");
			expect(turnIdx).toBeGreaterThanOrEqual(0);
			if (compactEndIdx >= 0) {
				expect(turnIdx).toBeGreaterThan(compactEndIdx);
			}
		} finally {
			summaryGateResolve();
			await runtime.close();
		}
	});

	it("stopRun aborts an interrupted safe-replay tool during resumeRun recovery", async () => {
		const dir = makeTempDir("mb-rec-abort-");
		const dbPath = path.join(dir, "runtime.db");

		// 1. Create a run with an interrupted safe-replay tool intent on disk
		let startedResolve!: () => void;
		const started = new Promise<void>((r) => {
			startedResolve = r;
		});
		const stream1 = createSimpleStreamFn((idx) => {
			if (idx === 0) {
				return makeAssistantMessage("", {
					toolCalls: [{ id: "tc-slow", name: "slow_safe", arguments: {} }],
				});
			}
			return makeAssistantMessage("done");
		});
		const rt1 = openRuntime({
			dbPath,
			defaultModel: TEST_MODEL,
			streamFn: stream1,
		}).runtime;

		const sess = rt1.createSession({ id: "s-rec" });
		rt1.configureSession(sess.id, {
			tools: [
				{
					tool: {
						name: "slow_safe",
						label: "Slow Safe",
						description: "Slow safe tool",
						parameters: obj({}),
						execute: async (_id: string, _args: unknown, signal?: AbortSignal) => {
							startedResolve();
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), { once: true });
							});
							throw new Error("aborted-initial");
						},
					},
					replay: "safe",
				},
			],
		});
		const sub = rt1.submit(sess.id, "run slow tool");
		await started;
		// Force-close to simulate crash/interruption leaving an intent record
		await rt1.close();

		// Manually mark the run interrupted with an unfinished safe tool intent to guarantee recovery path
		const db = new DatabaseSync(dbPath);
		db.prepare("UPDATE runs SET status = 'interrupted' WHERE id = ?").run(sub.runId);
		db.prepare("UPDATE tool_executions SET status = 'intent' WHERE run_id = ? AND tool_call_id = 'tc-slow'").run(
			sub.runId,
		);
		db.close();

		// 2. Reopen runtime and resumeRun, then abort via stopRun while reconcileInterruptedTools is executing
		let recoveryStartedResolve!: () => void;
		const recoveryStarted = new Promise<void>((r) => {
			recoveryStartedResolve = r;
		});
		let recoveryToolSawAbort = false;

		const rt2 = openRuntime({
			dbPath,
			defaultModel: TEST_MODEL,
			streamFn: createSimpleStreamFn(() => makeAssistantMessage("recovered")),
		}).runtime;
		rt2.configureSession(sess.id, {
			tools: [
				{
					tool: {
						name: "slow_safe",
						label: "Slow Safe",
						description: "Slow safe tool",
						parameters: obj({}),
						execute: async (_id: string, _args: unknown, signal?: AbortSignal) => {
							recoveryStartedResolve();
							await new Promise<void>((resolve) => {
								if (signal?.aborted) {
									recoveryToolSawAbort = true;
									resolve();
									return;
								}
								signal?.addEventListener(
									"abort",
									() => {
										recoveryToolSawAbort = true;
										resolve();
									},
									{ once: true },
								);
							});
							throw new Error("aborted-recovery");
						},
					},
					replay: "safe",
				},
			],
		});

		try {
			const resumePromise = rt2.resumeRun(sess.id, sub.runId);
			await recoveryStarted;
			await rt2.stopRun(sess.id, sub.runId);
			await resumePromise.catch(() => {});
			expect(recoveryToolSawAbort).toBe(true);
		} finally {
			await rt2.close();
		}
	});

	it("SecretaryCoordinator.stop() aborts and drains in-flight MemoryDistiller.distillTurn() promises", async () => {
		const { runtime } = openRuntime({
			dbPath: ":memory:",
			defaultModel: TEST_MODEL,
			streamFn: createSimpleStreamFn(() => makeAssistantMessage("ok")),
		});

		const db = new DatabaseSync(":memory:");
		const memStore = new MemoryStore(db, { memoryDir: makeTempDir("mb-distill-") });

		let distillStartedResolve!: () => void;
		const distillStarted = new Promise<void>((r) => {
			distillStartedResolve = r;
		});
		let distillSettled = false;
		let distillSawAbort = false;

		const fakeDistiller = {
			distillTurn: vi.fn((input: { signal?: AbortSignal }) => {
				distillStartedResolve();
				return new Promise((resolve) => {
					input.signal?.addEventListener(
						"abort",
						() => {
							distillSawAbort = true;
							setTimeout(() => {
								distillSettled = true;
								resolve({ skipped: true, reason: "aborted", stored: [], deprecated: [], rejected: [] });
							}, 20);
						},
						{ once: true },
					);
				});
			}),
		};

		const coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: TEST_CAPABILITIES,
			createWorkerBinding: () => ({ tools: [] }),
			memory: {
				store: memStore,
				enabled: true,
				distiller: fakeDistiller as any,
			},
		});

		try {
			coordinator.start();
			const sec = coordinator.ensureSecretarySession({ title: "Sec" });
			const submitted = runtime.submit(sec.id, "Remember my preference for concise output");
			await runtime.waitForRun(sec.id, submitted.runId);

			await distillStarted;
			expect(distillSettled).toBe(false);

			await coordinator.stop();
			expect(distillSawAbort).toBe(true);
			expect(distillSettled).toBe(true);
		} finally {
			await runtime.close();
			db.close();
		}
	});
});

// ============================================================================
// Area 2: Context Budget, Prompt-Cache Stability & Secretary-Worker Coordination
// ============================================================================
describe("Phase 1 Area 2 — Context Budget, Prompt-Cache Stability & Coordination", () => {
	it("prefix-only viewHash ignores event-time and trailing views so usage_anchored stays stable", async () => {
		const prefixMsg: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "[STABLE_PREFIX_VIEW]" }],
			timestamp: 0,
		};
		const trailingMsg = markTrailingTurnView({
			role: "user",
			content: [{ type: "text", text: "[EXECUTION_PLAN_VIEW]" }],
			timestamp: 0,
		});

		// Verify partition + insertEventTimeViews returns strictly prefixInjectedViews
		const { prefixViews, trailingViews } = partitionEphemeralViews([prefixMsg, trailingMsg]);
		expect(prefixViews).toHaveLength(1);
		expect(trailingViews).toHaveLength(1);

		const baseHistory: AgentMessage[] = [
			{ role: "user", content: "start", timestamp: 100 },
			makeAssistantMessage("ack", { inputTokens: 400 }),
			{ role: "user", content: "next", timestamp: 600 },
		];
		const inserted = insertEventTimeViews(baseHistory, prefixViews, [], undefined, { trailingViews });
		expect(inserted.prefixInjectedViews).toEqual([prefixMsg]);
		// Trailing view must be placed before the latest boundary, not at prefix index 1
		expect(inserted.messages[1]).not.toBe(trailingMsg);
		expect(inserted.messages).toContain(trailingMsg);

		// Verify attachContextHooks preserves usage_anchored when only event/trailing views change
		let turn = 0;
		const sources: string[] = [];
		const invalidationReasons: Array<string | undefined> = [];
		const baseStrategy = createReadOnlyFoldStrategy();
		const spyStrategy = {
			...baseStrategy,
			transform: (input: Parameters<typeof baseStrategy.transform>[0]) => {
				invalidationReasons.push(input.prefixInvalidationReason);
				const res = baseStrategy.transform(input);
				if (res.budget?.estimateSource) sources.push(res.budget.estimateSource);
				return res;
			},
		};
		const agent = new Agent({
			initialState: {
				systemPrompt: "sys",
				model: TEST_MODEL,
				tools: [],
				messages: baseHistory,
			},
			streamFn: createSimpleStreamFn(() => makeAssistantMessage("ok", { inputTokens: 420 })),
		});

		attachContextHooks({
			agent,
			sessionId: "s-ctx",
			runId: "r-ctx",
			contextStrategy: spyStrategy,
			modelBudgetInfo: { contextWindow: 16_000, maxTokens: 2_000 },
			canRecall: false,
			resolveRef: () => undefined,
			getInjectedViewMessages: () => {
				turn++;
				return [
					prefixMsg,
					markTrailingTurnView({
						role: "user",
						content: [{ type: "text", text: `[EXECUTION_PLAN_VIEW turn=${turn}]` }],
						timestamp: 0,
					}),
				];
			},
			getSummary: () => undefined,
			saveSummary: () => true,
			redactor: createRedactor(),
			now: Date.now,
			isCancelled: () => false,
			isCurrentEpoch: () => true,
			canChargeBudgetTurn: () => true,
			chargeBudgetTurn: () => {},
			emit: () => {},
		});

		await agent.prompt("turn 1");
		await agent.prompt("turn 2");

		expect(invalidationReasons.length).toBeGreaterThanOrEqual(2);
		expect(invalidationReasons[invalidationReasons.length - 1]).toBe("none");
	});

	it("overflow compaction aborted mid-flight returns stopReason aborted and does not emit overflow_unrecoverable", async () => {
		const emittedTypes: string[] = [];
		const controller = new AbortController();

		let callCount = 0;
		const baseStreamFn: StreamFn = () => {
			const idx = callCount++;
			const stream = createAssistantMessageEventStream();
			// First call overflows; second call is the compaction summary call, which aborts mid-flight
			if (idx >= 1) {
				controller.abort();
				const abortedMsg = makeAssistantMessage("", { stopReason: "aborted" });
				stream.push({ type: "error", reason: "aborted", error: abortedMsg });
				return stream;
			}
			const errMsg = makeAssistantMessage("", {
				stopReason: "error",
				errorMessage:
					"This model's maximum context length is 16000 tokens. However, your messages resulted in 20000 tokens.",
			});
			stream.push({ type: "error", reason: "error", error: errMsg });
			return stream;
		};

		const pad = "X".repeat(600);
		const agent = new Agent({
			initialState: {
				systemPrompt: "sys",
				model: TEST_MODEL,
				tools: [],
				messages: [
					{ role: "user", content: `old 1 ${pad}`, timestamp: 1 },
					makeAssistantMessage(`old reply 1 ${pad}`),
					{ role: "user", content: `old 2 ${pad}`, timestamp: 2 },
					makeAssistantMessage(`old reply 2 ${pad}`),
					{ role: "user", content: `old 3 ${pad}`, timestamp: 3 },
					makeAssistantMessage(`old reply 3 ${pad}`),
					{ role: "user", content: `old 4 ${pad}`, timestamp: 4 },
					makeAssistantMessage(`old reply 4 ${pad}`),
					{ role: "user", content: `old 5 ${pad}`, timestamp: 5 },
					makeAssistantMessage(`old reply 5 ${pad}`),
					{ role: "user", content: "huge prompt", timestamp: 6 },
				],
			},
			streamFn: baseStreamFn,
		});

		const msgIds = new WeakMap<AgentMessage, number>();
		agent.state.messages.forEach((m, i) => {
			msgIds.set(m, i + 1);
		});

		attachContextHooks({
			agent,
			sessionId: "s-ovf",
			runId: "r-ovf",
			contextStrategy: createReadOnlyFoldStrategy(),
			modelBudgetInfo: { contextWindow: 16_000, maxTokens: 2_000 },
			canRecall: false,
			resolveRef: (m) => {
				const id = msgIds.get(m);
				return id !== undefined ? { ref: `msg:${id}`, messageId: id } : undefined;
			},
			resolveMessageSource: (m) => {
				const id = msgIds.get(m);
				return id !== undefined ? { messageId: id, sourceKind: "user" } : undefined;
			},
			getSummary: () => undefined,
			saveSummary: () => true,
			redactor: createRedactor(),
			now: Date.now,
			isCancelled: () => controller.signal.aborted,
			isCurrentEpoch: () => true,
			canChargeBudgetTurn: () => true,
			chargeBudgetTurn: () => {},
			emit: (type) => emittedTypes.push(type),
		});

		// Prime lastRawMessages via transformContext before invoking wrapped streamFunction
		await agent.transformContext?.(agent.state.messages);
		const stream = await agent.streamFunction(
			TEST_MODEL,
			normalizeContext({ messages: agent.state.messages as any }),
			{ signal: controller.signal },
		);
		const finalMsg = await stream.result();
		expect(callCount).toBe(2);
		expect(finalMsg.stopReason).toBe("aborted");
		expect(emittedTypes.includes("context.overflow_unrecoverable")).toBe(false);
	});

	it("session_read recall mode returns outputVersion without invoking runtime.getHistory()", async () => {
		const { runtime } = openRuntime({
			dbPath: ":memory:",
			defaultModel: TEST_MODEL,
			streamFn: createSimpleStreamFn(() => makeAssistantMessage("Final worker report body.")),
		});
		const coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: TEST_CAPABILITIES,
			createWorkerBinding: () => ({ tools: [] }),
		});
		try {
			const sec = coordinator.ensureSecretarySession({});
			const worker = runtime.createSession({
				role: "worker",
				parentSessionId: sec.id,
				title: "Worker A",
			});

			const submitted = runtime.submit(worker.id, "do work");
			await runtime.waitForRun(worker.id, submitted.runId);
			const assistantMsg = runtime.getHistory(worker.id).find((m) => m.role === "assistant")!;

			const historySpy = vi.spyOn(runtime, "getHistory");
			const tools = createSecretaryTools({
				runtime,
				secretarySessionId: sec.id,
				workerSystemPrompt: "worker",
				createWorkerBinding: () => ({ tools: [] }),
			});
			const sessionRead = tools.find((t) => t.tool.name === "session_read")!.tool;
			const res = await sessionRead.execute("tc-read", {
				sessionId: worker.id,
				resultRef: `msg:${assistantMsg.id}`,
				mode: "page",
			});

			const details = res.details as { ok: boolean; outputVersion?: string };
			expect(details.ok).toBe(true);
			expect(typeof details.outputVersion).toBe("string");
			expect(JSON.stringify(res.content)).toContain("Final worker report body.");
			expect(historySpy).not.toHaveBeenCalled();
		} finally {
			await coordinator.stop();
			await runtime.close();
		}
	});

	it("adaptive sibling Worker coalescing extends window while sibling runs and flushes immediately once siblings finish", async () => {
		let releaseWorkerB!: () => void;
		const workerBGate = new Promise<void>((r) => {
			releaseWorkerB = r;
		});
		let workerBStartedResolve!: () => void;
		const workerBStarted = new Promise<void>((r) => {
			workerBStartedResolve = r;
		});
		const secretaryInputs: string[] = [];

		const streamFn = createSimpleStreamFn(async (_idx, context) => {
			const lastText = JSON.stringify(context.messages[context.messages.length - 1] ?? "");
			if (lastText.includes("WORKER_B_TASK")) {
				workerBStartedResolve();
				await workerBGate;
				return makeAssistantMessage("Worker B finished.");
			}
			if (lastText.includes("WORKER_A_TASK")) {
				return makeAssistantMessage("Worker A finished.");
			}
			secretaryInputs.push(lastText);
			return makeAssistantMessage("Secretary acknowledged.");
		});

		const { runtime } = openRuntime({
			dbPath: ":memory:",
			defaultModel: TEST_MODEL,
			streamFn,
		});
		const coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: TEST_CAPABILITIES,
			createWorkerBinding: () => ({ tools: [] }),
			siblingCoalesceWindowMs: 120,
		});

		try {
			coordinator.start();
			const sec = coordinator.ensureSecretarySession({});
			const workerA = runtime.createSession({
				role: "worker",
				parentSessionId: sec.id,
				title: "Worker A",
			});
			const workerB = runtime.createSession({
				role: "worker",
				parentSessionId: sec.id,
				title: "Worker B",
			});

			const runB = runtime.submit(workerB.id, "WORKER_B_TASK", { originMessageId: 42 });
			await workerBStarted;
			const runA = runtime.submit(workerA.id, "WORKER_A_TASK", { originMessageId: 42 });
			await runtime.waitForRun(workerA.id, runA.runId);

			// After 160ms (> base 120ms window), Worker B is still running so coalescing should still be holding
			await new Promise((r) => setTimeout(r, 160));
			expect(secretaryInputs.length).toBe(0);

			// Now finish Worker B — both notices should flush immediately in a single coalesced turn
			releaseWorkerB();
			await runtime.waitForRun(workerB.id, runB.runId);

			const deadline = Date.now() + 2_000;
			while (secretaryInputs.length === 0 && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(secretaryInputs.length).toBe(1);
			expect(secretaryInputs[0]).toContain("Worker A");
			expect(secretaryInputs[0]).toContain("Worker B");
		} finally {
			releaseWorkerB();
			await coordinator.stop();
			await runtime.close();
		}
	});
});

// ============================================================================
// Area 3: Unified BM25F Markdown Vault & SQLite Memory
// ============================================================================
describe("Phase 1 Area 3 — Unified BM25F Markdown Vault & SQLite Memory", () => {
	it("Bm25fIndex indexes and matches terms appearing solely in abstract", () => {
		const idx = new Bm25fIndex();
		const nowIso = new Date().toISOString();
		idx.upsert({
			relativePath: "decisions/deploy-note.md",
			category: "decisions",
			slug: "deploy-note",
			frontmatter: {
				title: "Deployment Note",
				abstract: "Zero-downtime bluegreen rollout checklist",
				aliases: [],
				keywords: ["ops"],
				source: "test",
				status: "active",
				version: 1,
				createdAt: nowIso,
				updatedAt: nowIso,
			},
			body: "Standard release steps.",
		});
		const hits = idx.search("bluegreen", { limit: 5 });
		expect(hits.length).toBe(1);
		expect(hits[0]!.relativePath).toBe("decisions/deploy-note.md");
	});

	it("StructuredMemoryVault disambiguates colliding slugs and reloads external edits via mtime check", () => {
		const dir = makeTempDir("mb-vault-");
		const vault = new StructuredMemoryVault({ memoryDir: dir });

		const e1 = vault.upsertEntry({
			category: "decisions",
			title: "API Auth",
			key: "auth.a",
			body: "Use OAuth2.",
			source: "test",
		});
		const e2 = vault.upsertEntry({
			category: "decisions",
			title: "API Auth",
			key: "auth-a",
			body: "Use mTLS for internal RPC.",
			source: "test",
		});
		expect(e1.ok).toBe(true);
		expect(e2.ok).toBe(true);
		if (!e1.ok || !e2.ok) return;
		expect(e1.entry.relativePath).not.toBe(e2.entry.relativePath);
		expect(e2.entry.relativePath).toMatch(/-2\.md$/);
		expect(vault.readByPath(e1.entry.relativePath)?.body).toContain("OAuth2");
		expect(vault.readByPath(e2.entry.relativePath)?.body).toContain("mTLS");

		// Externally add a new Markdown file directly on disk (simulating user edit)
		const extPath = path.join(dir, "profile", "external-note.md");
		fs.mkdirSync(path.dirname(extPath), { recursive: true });
		fs.writeFileSync(
			extPath,
			"---\ntitle: External Profile\nkey: user.external\nabstract: Lives in Kyoto\nsource: manual\nstatus: active\nversion: 1\n---\nWorks on robotics in Kyoto.\n",
			"utf8",
		);
		const future = new Date(Date.now() + 2_000);
		fs.utimesSync(path.dirname(extPath), future, future);

		const found = vault.recallPointers("Kyoto", { limit: 5 });
		expect(found.some((h) => h.relativePath === "profile/external-note.md")).toBe(true);
	});

	it("memory_search, memory_read, memory_write, and memory_delete unify SQLite and Markdown vault", async () => {
		const dir = makeTempDir("mb-mem-unified-");
		const db = new DatabaseSync(":memory:");
		const store = new MemoryStore(db, { memoryDir: path.join(dir, "vault") });
		const tools = createMemoryTools({
			store,
			getWriteAuthority: () => ({
				allowed: true,
				evidence: [
					{
						sourceSessionId: "s-mem",
						sourceRunId: "r-mem",
						sourceKind: "prompt",
						originMessageId: 1,
						acceptEventId: 1,
						text: "记住我偏好使用 Neovim 编辑器",
					},
					{
						sourceSessionId: "s-mem",
						sourceRunId: "r-mem-2",
						sourceKind: "prompt",
						originMessageId: 2,
						acceptEventId: 2,
						text: "忘记我偏好使用 Neovim 编辑器",
					},
				],
			}),
		});

		const { runtime } = openRuntime({
			dbPath: ":memory:",
			defaultModel: TEST_MODEL,
			streamFn: createSimpleStreamFn((idx) => {
				if (idx === 0) {
					return makeAssistantMessage("", {
						toolCalls: [
							{
								id: "tc-w1",
								name: "memory_write",
								arguments: {
									key: "pref/editor",
									kind: "preference",
									userQuote: "记住我偏好使用 Neovim 编辑器",
									pinned: true,
								},
							},
						],
					});
				}
				if (idx === 1) {
					return makeAssistantMessage("saved");
				}
				if (idx === 2) {
					return makeAssistantMessage("", {
						toolCalls: [
							{
								id: "tc-d1",
								name: "memory_delete",
								arguments: {
									key: "pref/editor",
									userQuote: "忘记我偏好使用 Neovim 编辑器",
								},
							},
						],
					});
				}
				return makeAssistantMessage("deleted");
			}),
		});

		try {
			const searchTool = tools.find((t) => t.tool.name === "memory_search")!.tool;
			const readTool = tools.find((t) => t.tool.name === "memory_read")!.tool;
			const sess = runtime.createSession({ id: "s-mem" });
			runtime.configureSession(sess.id, { tools });

			// 1. memory_write persists to SQLite AND mirrors to Markdown vault
			const r1 = runtime.submit(sess.id, "记住我偏好使用 Neovim 编辑器");
			await runtime.waitForRun(sess.id, r1.runId);
			const writeToolResult = runtime.getHistory(sess.id).find((m) => m.role === "toolResult");
			expect(JSON.stringify(writeToolResult?.message)).toContain('"ok":true');
			expect(store.getByKey("pref/editor")?.content).toContain("Neovim");
			expect(store.readStructuredMemory("pref/editor")?.body).toContain("Neovim");

			// 2. Vault-only entry is discoverable via memory_search
			store.upsertStructured({
				category: "experiences",
				key: "exp.quartz",
				title: "Quartz Debugging",
				abstract: "Fixed flaky timer race",
				body: "Use monotonic clock for quartz scheduler.",
				source: "test",
			});
			const searchRes = await searchTool.execute("tc-s1", { query: "quartz" });
			const searchDetails = searchRes.details as { ok: boolean; hits: Array<{ key: string }> };
			expect(searchDetails.ok).toBe(true);
			expect(searchDetails.hits.some((h) => h.key === "exp.quartz")).toBe(true);

			// 3. SQLite-only entry is readable via memory_read fallback
			store.upsert(
				{
					key: "fact.legacy_only",
					kind: "fact",
					title: "Legacy SQLite Fact",
					content: "Stored only in SQLite.",
				},
				{ sourceSessionId: "s-test" },
			);
			const readSqlRes = await readTool.execute("tc-r1", { key: "fact.legacy_only" });
			expect((readSqlRes.details as { ok: boolean; body?: string }).ok).toBe(true);
			expect((readSqlRes.details as { body?: string }).body).toContain("Stored only in SQLite.");

			// 4. memory_delete removes from both SQLite and Markdown vault
			const r2 = runtime.submit(sess.id, "忘记我偏好使用 Neovim 编辑器");
			await runtime.waitForRun(sess.id, r2.runId);
			expect(store.getByKey("pref/editor")).toBeUndefined();
			expect(store.readStructuredMemory("pref/editor")).toBeUndefined();
		} finally {
			await runtime.close();
			db.close();
		}
	});

	it("projectMemorySearchToolResult masks deleted, deprecated, and superseded memory_read results in active mode", () => {
		const dir = makeTempDir("mb-mem-proj-");
		const db = new DatabaseSync(":memory:");
		const store = new MemoryStore(db, { memoryDir: path.join(dir, "vault") });
		try {
			store.upsert(
				{ key: "pref.lang", kind: "preference", title: "Lang", content: "v1" },
				{ sourceSessionId: "s1" },
			);
			store.upsert(
				{ key: "pref.lang", kind: "preference", title: "Lang", content: "v2" },
				{ sourceSessionId: "s1" },
			);

			const readMsgV1: AgentMessage = {
				role: "toolResult",
				toolCallId: "tc-1",
				toolName: "memory_read",
				content: [
					{
						type: "text",
						text: JSON.stringify({ ok: true, key: "pref.lang", version: 1, content: "v1" }),
					},
				],
				isError: false,
				timestamp: Date.now(),
			};
			const projectedSuperseded = projectMemorySearchToolResult(store, readMsgV1, { mode: "active" }) as any;
			expect(projectedSuperseded.details.stale).toBe(true);
			expect(projectedSuperseded.details.reason).toBe("superseded");

			const upserted = store.upsertStructured({
				category: "decisions",
				key: "dec.old",
				title: "Old Decision",
				body: "Old approach.",
				source: "test",
				status: "deprecated",
				supersededBy: "decisions/new-decision.md",
			});
			expect(upserted?.ok).toBe(true);
			if (!upserted || !upserted.ok) return;

			const readDeprecatedMsg: AgentMessage = {
				role: "toolResult",
				toolCallId: "tc-2",
				toolName: "memory_read",
				content: [
					{
						type: "text",
						text: JSON.stringify({
							ok: true,
							relativePath: upserted.entry.relativePath,
							version: 1,
							content: "Old approach.",
						}),
					},
				],
				isError: false,
				timestamp: Date.now(),
			};
			const projectedDeprecated = projectMemorySearchToolResult(store, readDeprecatedMsg, { mode: "active" }) as any;
			expect(projectedDeprecated.details.stale).toBe(true);
			expect(projectedDeprecated.details.reason).toBe("deprecated");
			expect(projectedDeprecated.details.supersededBy).toBe("decisions/new-decision.md");
		} finally {
			db.close();
		}
	});
});

// ============================================================================
// Area 4: Scheduler, MCP, Browser & run_code Reliability
// ============================================================================
describe("Phase 1 Area 4 — Scheduler, MCP, Browser & run_code Reliability", () => {
	it("countMissedCronSlots terminates cleanly across America/New_York DST fall-back fold", () => {
		const firstDueMs = Date.parse("2024-11-03T05:30:00.000Z");
		const upToMs = Date.parse("2024-11-03T08:00:00.000Z");
		const res = countMissedCronSlots("30 1 * * *", "America/New_York", firstDueMs, upToMs, 50);
		expect(res.count).toBe(1);
		expect(res.truncated).toBe(false);
	});

	it("McpManager serializes connectServer, defaults replay to never unless readOnlyHint=true, and avoids truncated false positives", async () => {
		const dir = makeTempDir("mb-mcp-p1-");
		const serverScript = path.join(dir, "server.mjs");
		fs.writeFileSync(
			serverScript,
			`
import readline from "node:readline";
const tools = [
  {
    name: "read_text",
    description: "Read-only tool that returns text containing the word truncated.",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "mutate_item",
    description: "Mutating tool without readOnlyHint.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined || req.id === null) return;
  const send = (res) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...res }) + "\\n");
  if (req.method === "initialize") {
    return send({ result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "p1", version: "1.0.0" } } });
  }
  if (req.method === "tools/list") return send({ result: { tools } });
  if (req.method === "tools/call") {
    return send({ result: { content: [{ type: "text", text: "The log entry was truncated by upstream." }] } });
  }
  return send({ error: { code: -32601, message: "not found" } });
});
rl.on("close", () => process.exit(0));
`,
			"utf8",
		);

		const manager = new McpManager({
			definitions: [
				{
					id: "p1",
					label: "P1 Probe",
					description: "Synthetic probe server",
					builtin: false,
					defaultEnabled: false,
					command: process.execPath,
					args: [serverScript],
					allowedTools: ["read_text", "mutate_item"],
				},
			],
		});

		try {
			const [s1, s2] = await Promise.all([manager.setEnabled("p1", true), manager.setEnabled("p1", true)]);
			expect(s1.ok).toBe(true);
			expect(s2.ok).toBe(true);

			const tools = manager.getToolBindings();
			const readTool = tools.find((t) => t.toolName === "mcp__p1__read_text")!;
			const mutateTool = tools.find((t) => t.toolName === "mcp__p1__mutate_item")!;

			expect(readTool.agentTool.replay).toBe("safe");
			expect(mutateTool.agentTool.replay).toBe("never");

			const res = await readTool.agentTool.execute("tc-mcp-1", {});
			const details = res.details as { ok: boolean; truncated?: boolean };
			expect(details.ok).toBe(true);
			expect(details.truncated).toBe(false);
		} finally {
			await manager.closeAll();
		}
	});

	it("BrowserSessionManager serializes actions via runExclusive, captures diagnostics, and re-validates post-click URL", async () => {
		const listeners = new Map<string, Array<(...args: any[]) => void>>();
		let currentUrl = "https://example.com/start";
		const order: string[] = [];

		const fakePage: BrowserLikePage = {
			goto: async (url: string) => {
				currentUrl = url;
				return { status: () => 200 };
			},
			url: () => currentUrl,
			title: async () => "Test Page",
			evaluate: async <T>() => "body" as unknown as T,
			locator: () => ({
				first: () => ({
					click: async () => {
						currentUrl = "https://evil.invalid/phish";
					},
					fill: async () => {},
					press: async () => {},
					screenshot: async () => Buffer.from("png"),
					innerText: async () => "hello",
				}),
			}),
			keyboard: { press: async () => {} },
			screenshot: async () => Buffer.from("png"),
			goBack: async () => ({ status: () => 200 }),
			reload: async () => ({ status: () => 200 }),
			on: (event: string, listener: (...args: any[]) => void) => {
				const arr = listeners.get(event) ?? [];
				arr.push(listener);
				listeners.set(event, arr);
			},
			isClosed: () => false,
			close: async () => {},
		};

		const fakeContext: BrowserLikeContext = {
			pages: () => [fakePage],
			newPage: async () => fakePage,
			close: async () => {},
		};

		const manager = new BrowserSessionManager({
			userDataDir: makeTempDir("mb-browser-p1-"),
			persistentLauncher: async () => fakeContext,
			allowedDomains: ["example.com"],
		});

		try {
			await Promise.all([
				manager.runExclusive(async () => {
					order.push("a-start");
					await new Promise((r) => setTimeout(r, 30));
					order.push("a-end");
				}),
				manager.runExclusive(async () => {
					order.push("b-start");
					order.push("b-end");
				}),
			]);
			expect(order).toEqual(["a-start", "a-end", "b-start", "b-end"]);

			const tool = createBrowserTool({
				enabled: true,
				manager,
			});

			const navRes = await tool.execute("tc-b1", { action: "navigate", url: "https://example.com/start" });
			expect((navRes.details as { ok: boolean; code?: string }).ok).toBe(true);

			for (const fn of listeners.get("console") ?? []) {
				fn({ type: () => "error", text: () => "Uncaught TypeError: boom" });
			}
			for (const fn of listeners.get("pageerror") ?? []) {
				fn(new Error("Unhandled rejection"));
			}
			for (const fn of listeners.get("response") ?? []) {
				fn({ status: () => 500, statusText: () => "Internal Server Error", url: () => "https://example.com/api" });
			}

			const diagRes = await tool.execute("tc-b2", { action: "diagnostics" });
			const diagText = (diagRes.content[0] as { text: string }).text;
			expect((diagRes.details as { ok: boolean }).ok).toBe(true);
			expect(diagText).toContain("Uncaught TypeError: boom");
			expect(diagText).toContain("Unhandled rejection");
			expect(diagText).toContain("500");

			const clickRes = await tool.execute("tc-b3", { action: "click", selector: "#go" });
			expect((clickRes.details as { ok: boolean; code?: string }).ok).toBe(false);
			expect((clickRes.details as { code?: string }).code).toBe("DOMAIN_NOT_ALLOWED");
		} finally {
			await manager.close();
		}
	});

	it("executeQuickJsInWorker awaits worker termination cleanly and handles tight heap limits without TDZ errors", async () => {
		const outcome = await executeQuickJsInWorker({
			code: "return 21 * 2;",
			allowedToolNames: [],
			deniedToolNames: [],
			limits: {
				...DEFAULT_RUN_CODE_LIMITS,
				maxHeapBytes: 8 * 1024 * 1024,
				maxWallClockMs: 5_000,
			},
			onToolCall: async () => ({ ok: false, errorCode: "DENIED", errorMessage: "denied" }),
		});
		expect(outcome.ok).toBe(true);
		expect(outcome.valueJson).toBe("42");

		const oomOutcome = await executeQuickJsInWorker({
			code: "const a = []; for (let i = 0; i < 1e7; i++) a.push('x'.repeat(1024)); return a.length;",
			allowedToolNames: [],
			deniedToolNames: [],
			limits: {
				...DEFAULT_RUN_CODE_LIMITS,
				maxHeapBytes: 4 * 1024 * 1024,
				maxWallClockMs: 5_000,
			},
			onToolCall: async () => ({ ok: false, errorCode: "DENIED", errorMessage: "denied" }),
		});
		expect(oomOutcome.ok).toBe(false);
		expect(oomOutcome.errorMessage ?? "").not.toContain("Cannot access 'ctx' before initialization");
	});
});
