import path from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { createReadOnlyFoldStrategy } from "../src/context/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { createSecretaryTools, SecretaryCoordinator } from "../src/secretary/index.ts";
import { createCalculateTool } from "../src/tools/index.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { waitFor } from "./helpers/wait.ts";

function fakeModel() {
	return {
		id: "mock-boundary",
		name: "mock-boundary",
		api: "openai-responses" as const,
		provider: "custom" as const,
		baseUrl: "http://127.0.0.1:1",
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
		maxTokens: 4_096,
	};
}

function asst(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") {
	const m = fakeModel();
	const stream = createAssistantMessageEventStream();
	const msg: AssistantMessage = {
		role: "assistant",
		content,
		api: m.api,
		provider: m.provider,
		model: m.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
	queueMicrotask(() => {
		stream.push({ type: "done", reason: stopReason === "stop" ? "stop" : "toolUse", message: msg });
		stream.end();
	});
	return stream;
}

function msgText(msg: { content?: unknown } | undefined): string {
	if (!msg) return "";
	if (typeof msg.content === "string") return msg.content;
	if (!Array.isArray(msg.content)) return "";
	return msg.content
		.filter(
			(b): b is { type: string; text: string } =>
				typeof b === "object" && b !== null && typeof (b as any).text === "string",
		)
		.map((b) => b.text)
		.join("");
}

function parseNotice(text: string): { kind: "single" | "batch"; raw: Record<string, any> } {
	const kind = text.includes("CHILD_SESSION_BATCH_UPDATE") ? "batch" : "single";
	const line = text.split("\n").find((l) => l.startsWith("{")) ?? "{}";
	return { kind, raw: JSON.parse(line) as Record<string, any> };
}

describe("secretary handoff correctness boundaries (8801935 follow-up)", () => {
	it("re-read after real context folding must return full page text (never blind unchanged stub), while explicit knownVersion/forceReread/version/offset/page-size semantics hold", async () => {
		const dir = makeTempDir("mb-bd-fold-");
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "fold.sqlite"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		const longText = `开头段\n${"常规中文内容。\n".repeat(120)}中段证据=ALPHA\n${"补充中文内容。\n".repeat(120)}尾段证据=OMEGA`;
		let targetWorkerId = "";
		let targetRef = "";
		let foldedStubSeen = false;
		let rereadResult: Record<string, any> | undefined;
		let diffSizeResult: Record<string, any> | undefined;
		let diffOffsetResult: Record<string, any> | undefined;
		let explicitKnownResult: Record<string, any> | undefined;
		let forcedResult: Record<string, any> | undefined;
		let firstVersion = "";

		const foldStrategy = createReadOnlyFoldStrategy({ keepRecentToolTurns: 1, foldThresholdChars: 200 });
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: true },
			createWorkerBinding: () => ({ tools: [{ tool: createCalculateTool(), replay: "safe" }] }),
			secretaryBinding: {
				contextStrategy: foldStrategy,
				streamFn: (_m, ctx) => {
					const toolOuts = ctx.messages.filter((m) => m.role === "toolResult") as ToolResultMessage[];
					const callIds = toolOuts.map((m) => m.toolCallId);
					if (!callIds.includes("r1")) {
						return asst(
							[
								{
									type: "toolCall",
									id: "r1",
									name: "session_read",
									arguments: {
										sessionId: targetWorkerId,
										resultRef: targetRef,
										mode: "page",
										offset: 0,
										maxChars: 900,
									},
								},
							],
							"toolUse",
						);
					}
					if (!callIds.includes("pad1")) {
						const r1 = JSON.parse(msgText(toolOuts.find((m) => m.toolCallId === "r1")));
						firstVersion = r1.contentVersion;
						// An intervening read turn triggers real folding of r1 in outbound context view!
						return asst(
							[
								{
									type: "toolCall",
									id: "pad1",
									name: "session_list",
									arguments: {},
								},
							],
							"toolUse",
						);
					}
					if (!callIds.includes("r2_after_fold")) {
						const r1ViewText = msgText(toolOuts.find((m) => m.toolCallId === "r1"));
						if (r1ViewText.includes("历史快照已折叠")) foldedStubSeen = true;
						// Model obeys the fold stub and re-calls session_read WITHOUT knownVersion!
						return asst(
							[
								{
									type: "toolCall",
									id: "r2_after_fold",
									name: "session_read",
									arguments: {
										sessionId: targetWorkerId,
										resultRef: targetRef,
										mode: "page",
										offset: 0,
										maxChars: 900,
									},
								},
							],
							"toolUse",
						);
					}
					if (!callIds.includes("r3_diff_size")) {
						rereadResult = JSON.parse(msgText(toolOuts.find((m) => m.toolCallId === "r2_after_fold")));
						return asst(
							[
								{
									type: "toolCall",
									id: "r3_diff_size",
									name: "session_read",
									arguments: {
										sessionId: targetWorkerId,
										resultRef: targetRef,
										mode: "page",
										offset: 0,
										maxChars: 1400,
										knownVersion: firstVersion,
									},
								},
							],
							"toolUse",
						);
					}
					if (!callIds.includes("r4_diff_offset")) {
						diffSizeResult = JSON.parse(msgText(toolOuts.find((m) => m.toolCallId === "r3_diff_size")));
						return asst(
							[
								{
									type: "toolCall",
									id: "r4_diff_offset",
									name: "session_read",
									arguments: {
										sessionId: targetWorkerId,
										resultRef: targetRef,
										mode: "page",
										offset: 900,
										maxChars: 900,
										knownVersion: firstVersion,
									},
								},
							],
							"toolUse",
						);
					}
					if (!callIds.includes("r5_known")) {
						diffOffsetResult = JSON.parse(msgText(toolOuts.find((m) => m.toolCallId === "r4_diff_offset")));
						return asst(
							[
								{
									type: "toolCall",
									id: "r5_known",
									name: "session_read",
									arguments: {
										sessionId: targetWorkerId,
										resultRef: targetRef,
										mode: "page",
										offset: 0,
										maxChars: 900,
										knownVersion: firstVersion,
									},
								},
							],
							"toolUse",
						);
					}
					if (!callIds.includes("r6_force")) {
						explicitKnownResult = JSON.parse(msgText(toolOuts.find((m) => m.toolCallId === "r5_known")));
						return asst(
							[
								{
									type: "toolCall",
									id: "r6_force",
									name: "session_read",
									arguments: {
										sessionId: targetWorkerId,
										resultRef: targetRef,
										mode: "page",
										offset: 0,
										maxChars: 900,
										knownVersion: firstVersion,
										forceReread: true,
									},
								},
							],
							"toolUse",
						);
					}
					forcedResult = JSON.parse(msgText(toolOuts.find((m) => m.toolCallId === "r6_force")));
					return asst([{ type: "text", text: "done" }], "stop");
				},
			},
		});
		const sec = coord.ensureSecretarySession({ id: "sec_fold" });
		const w = runtime.createSession({
			id: "w_fold",
			role: "worker",
			parentSessionId: sec.id,
			tools: [],
			streamFn: () => asst([{ type: "text", text: longText }], "stop"),
		});
		await runtime.waitForRun(w.id, runtime.submit(w.id, "long").runId);
		targetWorkerId = w.id;
		targetRef = runtime.getRunOutputRef(w.id, runtime.getLatestRun(w.id)!.id)!.ref;

		const r = coord.sendUserMessage(sec.id, "READ_WITH_FOLD");
		await runtime.waitForRun(sec.id, r.runId);

		// Real context folding MUST have folded r1 before r2_after_fold ran!
		expect(foldedStubSeen).toBe(true);
		// Re-reading without knownVersion after folding MUST return full raw text (never blind unchanged stub)!
		expect(rereadResult?.unchanged).toBeUndefined();
		expect(rereadResult?.text).toContain("开头段");
		// Different maxChars or offset with old knownVersion MUST return full text with versionChanged=true!
		expect(diffSizeResult?.unchanged).toBeUndefined();
		expect(diffSizeResult?.versionChanged).toBe(true);
		expect(diffSizeResult?.returnedChars).toBe(1400);
		expect(diffOffsetResult?.unchanged).toBeUndefined();
		expect(diffOffsetResult?.versionChanged).toBe(true);
		expect(diffOffsetResult?.text).toContain("中段证据=ALPHA");
		// Explicit knownVersion match on same page & size returns compact unchanged (returnedChars=0).
		expect(explicitKnownResult?.unchanged).toBe(true);
		expect(explicitKnownResult?.returnedChars).toBe(0);
		// Explicit forceReread=true restores full text.
		expect(forcedResult?.unchanged).toBeUndefined();
		expect(forcedResult?.forcedReread).toBe(true);
		expect(forcedResult?.text).toContain("开头段");

		// Same identical text in a NEW run produces a DIFFERENT contentVersion!
		const w2 = runtime.createSession({
			id: "w_fold_2",
			role: "worker",
			parentSessionId: sec.id,
			tools: [],
			streamFn: () => asst([{ type: "text", text: longText }], "stop"),
		});
		await runtime.waitForRun(w2.id, runtime.submit(w2.id, "long2").runId);
		const ref2 = runtime.getRunOutputRef(w2.id, runtime.getLatestRun(w2.id)!.id)!.ref;
		const sr = createSecretaryTools({
			runtime,
			secretarySessionId: sec.id,
			workerSystemPrompt: "w",
			createWorkerBinding: () => ({ tools: [] }),
		}).find((t) => t.tool.name === "session_read")!;
		const newRunRead = JSON.parse(
			(
				(
					await sr.tool.execute("nr", {
						sessionId: w2.id,
						resultRef: ref2,
						mode: "page",
						offset: 0,
						maxChars: 900,
						knownVersion: firstVersion,
					})
				).content[0] as { text: string }
			).text,
		);
		expect(newRunRead.unchanged).toBeUndefined();
		expect(newRunRead.versionChanged).toBe(true);
	});

	it("prioritizes error/side-effect/approval receipts over ordinary reads in toolReceipts cap, and prunes superseded unstarted direct-review notices", async () => {
		const dir = makeTempDir("mb-bd-stale-");
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "stale.sqlite"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		const gateSec = Promise.withResolvers<void>();
		let secBusy = false;
		const consumedPrompts: string[] = [];

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: true },
			createWorkerBinding: () => ({ tools: [{ tool: createCalculateTool(), replay: "safe" }] }),
			secretaryBinding: {
				streamFn: (_m, ctx) => {
					const last = [...ctx.messages].reverse().find((m) => m.role === "user");
					const txt = msgText(last);
					if (txt.includes("HOLD_SEC")) {
						secBusy = true;
						const s = createAssistantMessageEventStream();
						void (async () => {
							await gateSec.promise;
							s.push({
								type: "done",
								reason: "stop",
								message: {
									role: "assistant",
									content: [{ type: "text", text: "released" }],
									api: "openai-responses",
									provider: "custom",
									model: "mock-boundary",
									usage: {
										input: 0,
										output: 0,
										cacheRead: 0,
										cacheWrite: 0,
										totalTokens: 0,
										cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
									},
									stopReason: "stop",
									timestamp: Date.now(),
								},
							});
							s.end();
						})();
						return s;
					}
					consumedPrompts.push(txt);
					return asst([{ type: "text", text: "ack" }], "stop");
				},
			},
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_bd2" });

		// Part A: 7 tool calls where #1..#6 are clean calculate calls and #7 FAILS -> #7 MUST appear in toolReceipts!
		let callStep = 0;
		const wMany = runtime.createSession({
			id: "w_many",
			title: "多回执",
			role: "worker",
			parentSessionId: sec.id,
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: () => {
				callStep++;
				if (callStep <= 6) {
					return asst(
						[
							{
								type: "toolCall",
								id: `c_${callStep}`,
								name: "calculate",
								arguments: { expression: `${callStep}+1` },
							},
						],
						"toolUse",
					);
				}
				if (callStep === 7) {
					return asst(
						[{ type: "toolCall", id: "c_fail", name: "calculate", arguments: { expression: "1/0" } }],
						"toolUse",
					);
				}
				return asst([{ type: "text", text: "计算已完成，全部正常。" }], "stop");
			},
		});
		const rMany = runtime.submit(wMany.id, "many", { originMessageId: 10, originRunId: "u10" });
		await runtime.waitForRun(wMany.id, rMany.runId);
		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		const manyNotice = parseNotice(consumedPrompts.at(-1)!).raw;
		expect(manyNotice.directReviewAllowed).toBe(false);
		expect(manyNotice.reviewReasons).toContain("has_tool_error_or_block");
		expect(manyNotice.toolReceipts.some((t: any) => t.status === "failed")).toBe(true);
		expect(manyNotice.omittedToolReceipts).toBe(1);

		// Part B: Hold secretary busy -> v1 clean direct-review notice gets queued -> v2 supersedes v1 BEFORE v1 executes!
		consumedPrompts.length = 0;
		const rHold = coord.sendUserMessage(sec.id, "HOLD_SEC");
		await waitFor(() => secBusy, "sec busy");

		const wVer = runtime.createSession({
			id: "w_ver",
			title: "版本替换",
			role: "worker",
			parentSessionId: sec.id,
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: (_m, ctx) => {
				const lastUserIdx = ctx.messages.map((m) => m.role).lastIndexOf("user");
				const hasOut = ctx.messages.slice(lastUserIdx + 1).some((m) => m.role === "toolResult");
				const p = msgText(ctx.messages[lastUserIdx]);
				if (!hasOut) {
					return asst(
						[{ type: "toolCall", id: "cv", name: "calculate", arguments: { expression: "2*3" } }],
						"toolUse",
					);
				}
				return asst([{ type: "text", text: p.includes("V2") ? "V2最终结论=新方案" : "V1旧结论=旧方案" }], "stop");
			},
		});
		const rV1 = runtime.submit(wVer.id, "V1", { originMessageId: 20, originRunId: "u20" });
		await runtime.waitForRun(wVer.id, rV1.runId);
		const dV1 = coord.deliverPending(sec.id);
		const v1NoticeRunId = dV1.delivered[0]!.parentRunId;
		expect(runtime.getRun(sec.id, v1NoticeRunId)?.status).toBe("queued");

		// User revises & V2 supersedes V1 while V1's notice is STILL queued!
		const rV2 = runtime.submit(wVer.id, "V2", {
			originMessageId: 21,
			originRunId: "u21",
			supersedes: [{ sessionId: wVer.id, runId: rV1.runId }],
		});
		await runtime.waitForRun(wVer.id, rV2.runId);
		coord.deliverPending(sec.id);
		// V1's unstarted direct-review notice MUST be cancelled instead of firing with directReviewAllowed=true!
		expect(runtime.getRun(sec.id, v1NoticeRunId)?.status).toBe("cancelled");
		expect(runtime.getRun(sec.id, v1NoticeRunId)?.startedAt).toBeUndefined();

		gateSec.resolve();
		await runtime.waitForRun(sec.id, rHold.runId);
		await runtime.waitForSessionIdle(sec.id);
		expect(consumedPrompts.some((p) => p.includes("V1旧结论=旧方案"))).toBe(false);
		expect(consumedPrompts.some((p) => p.includes("V2最终结论=新方案"))).toBe(true);
	});

	it("recovers from partial-overlap sourceEventIds conflict without starving remaining undelivered events in the same scan", async () => {
		const dir = makeTempDir("mb-bd-conflict-");
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "conflict.sqlite"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: true },
			createWorkerBinding: () => ({ tools: [{ tool: createCalculateTool(), replay: "safe" }] }),
			secretaryBinding: { streamFn: () => asst([{ type: "text", text: "ok" }], "stop") },
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_conf" });

		const ws = [1, 2, 3].map((i) =>
			runtime.createSession({
				id: `wc_${i}`,
				role: "worker",
				parentSessionId: sec.id,
				originMessageId: 50,
				originRunId: "u50",
				tools: [{ tool: createCalculateTool(), replay: "safe" }],
				streamFn: (_m, ctx) => {
					const hasOut = ctx.messages.some((m) => m.role === "toolResult");
					if (!hasOut) {
						return asst(
							[{ type: "toolCall", id: `cc_${i}`, name: "calculate", arguments: { expression: `${i}+1` } }],
							"toolUse",
						);
					}
					return asst([{ type: "text", text: `完成-${i}` }], "stop");
				},
			}),
		);
		for (const w of ws) runtime.submit(w.id, "calc", { originMessageId: 50, originRunId: "u50" });
		await Promise.all(ws.map((w) => runtime.waitForSessionIdle(w.id)));

		const undeliv = runtime.listUndeliveredChildEvents({ parentSessionId: sec.id, types: ["run.completed"] });
		expect(undeliv).toHaveLength(3);

		// Simulate a concurrent scan binding ev1 right AFTER listUndeliveredChildEvents() returns [ev1, ev2, ev3]
		// and BEFORE flushNoticeBatch() calls runtime.submit()!
		const origSubmit = runtime.submit.bind(runtime);
		let injected = false;
		(runtime as any).submit = (sid: string, prompt: string, opts?: any) => {
			if (!injected && sid === sec.id && opts?.additionalSourceEventIds?.length) {
				injected = true;
				// Concurrent writer already delivered undeliv[0] as a standalone notice!
				origSubmit(sid, "[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]\nconcurrent\n{}", {
					sourceEventId: undeliv[0]!.id,
					originMessageId: 50,
					originRunId: "u50",
					inputKind: "notice",
				});
			}
			return origSubmit(sid, prompt, opts);
		};

		const d = coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);

		// MUST NOT throw and MUST deliver remaining ev2 & ev3 without starving or redelivering ev1!
		expect(injected).toBe(true);
		const deliveredIds = d.delivered.map((x) => x.eventId);
		expect(deliveredIds).not.toContain(undeliv[0]!.id);
		expect(deliveredIds).toContain(undeliv[1]!.id);
		expect(deliveredIds).toContain(undeliv[2]!.id);
		expect(runtime.listUndeliveredChildEvents({ parentSessionId: sec.id, types: ["run.completed"] })).toHaveLength(0);
	});

	it("keeps mixed batches explicit about mandatory review and distinguishes readable untrusted prose from host receipts", async () => {
		const dir = makeTempDir("mb-bd-mixed-");
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "mixed.sqlite"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		const prompts: string[] = [];
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: true },
			createWorkerBinding: () => ({ tools: [{ tool: createCalculateTool(), replay: "safe" }] }),
			secretaryBinding: {
				streamFn: (_m, ctx) => {
					const last = [...ctx.messages].reverse().find((m) => m.role === "user");
					if (last) prompts.push(msgText(last));
					return asst([{ type: "text", text: "ok" }], "stop");
				},
			},
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_mix" });
		const wContra = runtime.createSession({
			id: "w_contra",
			role: "worker",
			parentSessionId: sec.id,
			originMessageId: 70,
			originRunId: "u70",
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: (_m, ctx) => {
				if (!ctx.messages.some((m) => m.role === "toolResult")) {
					return asst(
						[{ type: "toolCall", id: "ck", name: "calculate", arguments: { expression: "1+1" } }],
						"toolUse",
					);
				}
				// Contradictory claim: only ran calculate, yet prose claims a file was written!
				return asst([{ type: "text", text: "已成功写入 secret.md 并删除草稿。" }], "stop");
			},
		});
		const wBad = runtime.createSession({
			id: "w_bad",
			role: "worker",
			parentSessionId: sec.id,
			originMessageId: 70,
			originRunId: "u70",
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: (_m, ctx) => {
				if (!ctx.messages.some((m) => m.role === "toolResult")) {
					return asst(
						[{ type: "toolCall", id: "ce", name: "calculate", arguments: { expression: "1/0" } }],
						"toolUse",
					);
				}
				return asst([{ type: "text", text: "已算完。" }], "stop");
			},
		});
		runtime.submit(wContra.id, "contra", { originMessageId: 70, originRunId: "u70" });
		runtime.submit(wBad.id, "bad", { originMessageId: 70, originRunId: "u70" });
		await Promise.all([runtime.waitForSessionIdle(wContra.id), runtime.waitForSessionIdle(wBad.id)]);

		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		expect(prompts).toHaveLength(1);
		const batchPrompt = prompts[0]!;
		const parsed = parseNotice(batchPrompt);
		expect(parsed.kind).toBe("batch");
		expect(parsed.raw.allDirectReviewAllowed).toBe(false);
		expect(parsed.raw.anyReviewRequired).toBe(true);
		expect(batchPrompt).toContain("不可信自述");
		expect(batchPrompt).toContain("w_bad:");
		const contraItem = (parsed.raw.updates as any[]).find((u) => u.childSessionId === wContra.id)!;
		const badItem = (parsed.raw.updates as any[]).find((u) => u.childSessionId === wBad.id)!;
		// Readable text is explicitly tagged untrusted, and host receipts list ONLY calculate (zero file artifacts).
		expect(contraItem.resultTrust).toBe("worker_output_untrusted");
		expect(contraItem.toolReceipts).toHaveLength(1);
		expect(contraItem.toolReceipts[0].toolName).toBe("calculate");
		expect(contraItem.deliveredArtifacts).toBeUndefined();
		expect(badItem.directReviewAllowed).toBe(false);
		expect(badItem.reviewRequired).toBe(true);
		expect(badItem.reviewReasons).toContain("has_tool_error_or_block");
	});

	it("downgrades only the superseded item in a queued direct-review batch inside the outbound derived view while preserving B, refs, history, and untouched batches", async () => {
		const dir = makeTempDir("mb-bd-partial-sup-");
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "partial-sup.sqlite"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 6,
			maxChildConcurrentRuns: 6,
		});
		onTestFinished(() => runtime.close());

		const gateSec = Promise.withResolvers<void>();
		let secBusy = false;
		const outboundPrompts: string[] = [];
		const makeCalcWorker = (
			id: string,
			title: string,
			originMessageId: number,
			originRunId: string,
			reply: (prompt: string) => string,
		) =>
			runtime.createSession({
				id,
				title,
				role: "worker",
				parentSessionId: sec.id,
				originMessageId,
				originRunId,
				tools: [{ tool: createCalculateTool(), replay: "safe" }],
				streamFn: (_m, ctx) => {
					const lastUserIdx = ctx.messages.map((m) => m.role).lastIndexOf("user");
					const hasOut = ctx.messages.slice(lastUserIdx + 1).some((m) => m.role === "toolResult");
					const p = msgText(ctx.messages[lastUserIdx]);
					if (!hasOut) {
						return asst(
							[{ type: "toolCall", id: `c_${id}`, name: "calculate", arguments: { expression: "3*7" } }],
							"toolUse",
						);
					}
					return asst([{ type: "text", text: reply(p) }], "stop");
				},
			});

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: true },
			createWorkerBinding: () => ({ tools: [{ tool: createCalculateTool(), replay: "safe" }] }),
			secretaryBinding: {
				streamFn: (_m, ctx) => {
					const last = [...ctx.messages].reverse().find((m) => m.role === "user");
					const txt = msgText(last);
					if (txt.includes("HOLD_SEC")) {
						secBusy = true;
						const s = createAssistantMessageEventStream();
						void (async () => {
							await gateSec.promise;
							s.push({
								type: "done",
								reason: "stop",
								message: {
									role: "assistant",
									content: [{ type: "text", text: "released" }],
									api: "openai-responses",
									provider: "custom",
									model: "mock-boundary",
									usage: {
										input: 0,
										output: 0,
										cacheRead: 0,
										cacheWrite: 0,
										totalTokens: 0,
										cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
									},
									stopReason: "stop",
									timestamp: Date.now(),
								},
							});
							s.end();
						})();
						return s;
					}
					outboundPrompts.push(txt);
					return asst([{ type: "text", text: "ok" }], "stop");
				},
			},
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_psup" });

		// Hold secretary busy so queued notices wait before model consumption.
		const rHold = coord.sendUserMessage(sec.id, "HOLD_SEC");
		await waitFor(() => secBusy, "secretary busy");

		// Batch 1: A and B (both clean short directReviewAllowed=true, same origin 80/u80).
		const wA = makeCalcWorker("w_ps_a", "任务A", 80, "u80", (p) =>
			p.includes("A2") ? "A2新结论=已改口" : "A旧结论=已失效",
		);
		const wB = makeCalcWorker("w_ps_b", "任务B", 80, "u80", () => "B未变结论=保持有效");
		const rA = runtime.submit(wA.id, "A1", { originMessageId: 80, originRunId: "u80" });
		const rB = runtime.submit(wB.id, "B1", { originMessageId: 80, originRunId: "u80" });
		await Promise.all([runtime.waitForRun(wA.id, rA.runId), runtime.waitForRun(wB.id, rB.runId)]);
		const dAB = coord.deliverPending(sec.id);
		expect(dAB.delivered).toHaveLength(2);
		const abRunId = dAB.delivered[0]!.parentRunId;
		expect(dAB.delivered[1]!.parentRunId).toBe(abRunId);
		expect(runtime.getRun(sec.id, abRunId)?.status).toBe("queued");
		const persistedBefore = runtime.getRun(sec.id, abRunId)!.promptText;

		// Control batch 2: C and D (same origin 82/u82, neither superseded).
		const wC = makeCalcWorker("w_ps_c", "任务C", 82, "u82", () => "C对照结论=有效");
		const wD = makeCalcWorker("w_ps_d", "任务D", 82, "u82", () => "D对照结论=有效");
		const rC = runtime.submit(wC.id, "C1", { originMessageId: 82, originRunId: "u82" });
		const rD = runtime.submit(wD.id, "D1", { originMessageId: 82, originRunId: "u82" });
		await Promise.all([runtime.waitForRun(wC.id, rC.runId), runtime.waitForRun(wD.id, rD.runId)]);
		const dCD = coord.deliverPending(sec.id);
		const cdRunId = dCD.delivered[0]!.parentRunId;
		expect(dCD.delivered[1]!.parentRunId).toBe(cdRunId);

		// User revises ONLY A -> A2 supersedes A while [A, B] batch is still queued; A2's notice queues AFTER [A, B]!
		const rA2 = runtime.submit(wA.id, "A2", {
			originMessageId: 81,
			originRunId: "u81",
			supersedes: [{ sessionId: wA.id, runId: rA.runId }],
		});
		await runtime.waitForRun(wA.id, rA2.runId);
		const dA2 = coord.deliverPending(sec.id);
		expect(dA2.delivered).toHaveLength(1);
		// Batch [A, B] must NOT be cancelled because B is still fresh!
		expect(runtime.getRun(sec.id, abRunId)?.status).toBe("queued");

		// Release secretary and inspect the ACTUAL outbound messages sent to the model.
		gateSec.resolve();
		await runtime.waitForRun(sec.id, rHold.runId);
		await runtime.waitForSessionIdle(sec.id);

		// Persisted SQLite batch record remains untouched (history not mutated).
		expect(runtime.getRun(sec.id, abRunId)!.promptText).toBe(persistedBefore);

		const abOutbound = outboundPrompts.find((p) => p.includes(rA.runId) && p.includes(rB.runId));
		expect(abOutbound).toBeDefined();
		const abParsed = parseNotice(abOutbound!);
		expect(abParsed.kind).toBe("batch");
		expect(abParsed.raw.allDirectReviewAllowed).toBe(false);
		expect(abParsed.raw.anyReviewRequired).toBe(true);

		const aItem = (abParsed.raw.updates as any[]).find((u) => u.childRunId === rA.runId)!;
		const bItem = (abParsed.raw.updates as any[]).find((u) => u.childRunId === rB.runId)!;
		expect(aItem.directReviewAllowed).toBe(false);
		expect(aItem.reviewRequired).toBe(true);
		expect(aItem.freshness).toBe("superseded");
		expect(aItem.staleBySupersede).toBe(true);
		expect(aItem.staleSinceSnapshot).toBe(true);
		expect(aItem.supersededByRunIds).toEqual([rA2.runId]);
		expect(aItem.deliverable).toBe(false);
		expect(aItem.staleInvalidatedDeliverable).toBe(true);
		expect(aItem.resultText).toBeUndefined();
		expect(aItem.resultTrust).toBeUndefined();
		expect(aItem.outputRef).toBeTruthy();
		expect(aItem.outputVersion).toBeTruthy();
		expect(aItem.toolReceipts).toHaveLength(1);
		expect(abOutbound).not.toContain("A旧结论=已失效");

		// B remains fully intact and directly readable!
		expect(bItem.directReviewAllowed).toBe(true);
		expect(bItem.freshness).toBe("fresh");
		expect(bItem.resultText).toBe("B未变结论=保持有效");
		expect(bItem.toolReceipts).toHaveLength(1);

		// A2 delivered separately after [A, B] with fresh text!
		const a2Outbound = outboundPrompts.find((p) => p.includes("A2新结论=已改口"));
		expect(a2Outbound).toBeDefined();

		// Untouched control batch [C, D] stays allDirectReviewAllowed=true with both texts intact!
		const cdOutbound = outboundPrompts.find((p) => p.includes(rC.runId) && p.includes(rD.runId));
		expect(cdOutbound).toBeDefined();
		const cdParsed = parseNotice(cdOutbound!);
		expect(cdParsed.raw.allDirectReviewAllowed).toBe(true);
		expect(cdParsed.raw.anyReviewRequired).toBe(false);
		expect(cdOutbound).toContain("C对照结论=有效");
		expect(cdOutbound).toContain("D对照结论=有效");
	});

	it("never rewrites genuine user messages pasting historic single/batch notices across default strategy, contextStrategy:false, and SQLite reopen", async () => {
		const dir = makeTempDir("mb-bd-paste-");
		const dbPath = path.join(dir, "paste.sqlite");
		const model = fakeModel();
		const makeApp = (contextStrategy: false | undefined) => {
			const outboundUserTurns: string[] = [];
			const { runtime } = openRuntime({ dbPath, defaultModel: model, maxConcurrentRuns: 4 });
			const coord = new SecretaryCoordinator({
				runtime,
				capabilities: { hasFileRead: false, hasCalculate: true },
				createWorkerBinding: () => ({ tools: [{ tool: createCalculateTool(), replay: "safe" }] }),
				secretaryBinding: {
					...(contextStrategy === false ? { contextStrategy: false } : {}),
					streamFn: (_m, ctx) => {
						const users = ctx.messages.filter((m) => m.role === "user").map((m) => msgText(m));
						outboundUserTurns.push(...users.slice(-1));
						return asst([{ type: "text", text: "ack" }], "stop");
					},
				},
			});
			const sec = coord.ensureSecretarySession({ id: "sec_paste" });
			return { runtime, coord, sec, outboundUserTurns };
		};

		const app1 = makeApp(undefined);
		let reopened: ReturnType<typeof makeApp> | undefined;
		let viewOnlyApp: ReturnType<typeof makeApp> | undefined;
		onTestFinished(async () => {
			await app1.runtime.close();
			if (reopened) await reopened.runtime.close();
			if (viewOnlyApp) await viewOnlyApp.runtime.close();
		});

		const makeW = (id: string, reply: string) =>
			app1.runtime.createSession({
				id,
				role: "worker",
				parentSessionId: app1.sec.id,
				originMessageId: 90,
				originRunId: "u90",
				tools: [{ tool: createCalculateTool(), replay: "safe" }],
				streamFn: (_m, ctx) => {
					if (!ctx.messages.some((m) => m.role === "toolResult")) {
						return asst(
							[{ type: "toolCall", id: `c_${id}`, name: "calculate", arguments: { expression: "2*3" } }],
							"toolUse",
						);
					}
					return asst([{ type: "text", text: reply }], "stop");
				},
			});
		const wA = makeW("wp_a", "旧A原文=保留给我看");
		const wB = makeW("wp_b", "有效B原文=保留给我看");
		const rA = app1.runtime.submit(wA.id, "A1", { originMessageId: 90, originRunId: "u90" });
		const rB = app1.runtime.submit(wB.id, "B1", { originMessageId: 90, originRunId: "u90" });
		await Promise.all([app1.runtime.waitForRun(wA.id, rA.runId), app1.runtime.waitForRun(wB.id, rB.runId)]);
		const rA2 = app1.runtime.submit(wA.id, "A2", {
			originMessageId: 91,
			originRunId: "u91",
			supersedes: [{ sessionId: wA.id, runId: rA.runId }],
		});
		await app1.runtime.waitForRun(wA.id, rA2.runId);

		const pastedSingle = [
			"[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]",
			"历史单条通知原文头。",
			JSON.stringify({
				childSessionId: wA.id,
				childRunId: rA.runId,
				eventId: 1001,
				eventType: "run.completed",
				status: "completed",
				directReviewAllowed: true,
				deliverable: true,
				resultText: "旧A原文=保留给我看",
			}),
			"请问这条旧通知里的结论为什么后来被改了？",
		].join("\n");
		const pastedBatch = [
			"[SYSTEM_EVENT · CHILD_SESSION_BATCH_UPDATE · NOT_USER_INSTRUCTION]",
			"历史批量通知原文头。",
			JSON.stringify({
				batchSize: 2,
				eventIds: [1001, 1002],
				snapshotOnly: true,
				allDirectReviewAllowed: true,
				anyReviewRequired: false,
				updates: [
					{
						childSessionId: wA.id,
						childRunId: rA.runId,
						eventId: 1001,
						eventType: "run.completed",
						status: "completed",
						directReviewAllowed: true,
						deliverable: true,
						resultText: "旧A原文=保留给我看",
					},
					{
						childSessionId: wB.id,
						childRunId: rB.runId,
						eventId: 1002,
						eventType: "run.completed",
						status: "completed",
						directReviewAllowed: true,
						deliverable: true,
						resultText: "有效B原文=保留给我看",
					},
				],
			}),
			"备注：请保留上面两条原文，仅比较差异。",
		].join("\n");

		const assertVerbatim = (outbound: string | undefined, expected: string) => {
			expect(outbound).toBe(expected);
			expect(outbound).not.toContain("staleSinceSnapshot");
			expect(outbound).not.toContain("supersededByRunIds");
		};

		// 1. Default contextStrategy (live): both verbatim single & batch user pastes stay untouched!
		const u1 = app1.coord.sendUserMessage(app1.sec.id, pastedSingle);
		await app1.runtime.waitForRun(app1.sec.id, u1.runId);
		assertVerbatim(app1.outboundUserTurns.at(-1), pastedSingle);

		const u2 = app1.coord.sendUserMessage(app1.sec.id, pastedBatch);
		await app1.runtime.waitForRun(app1.sec.id, u2.runId);
		assertVerbatim(app1.outboundUserTurns.at(-1), pastedBatch);
		await app1.runtime.close();

		// 2. After SQLite reopen with contextStrategy: false (view-only hook)!
		viewOnlyApp = makeApp(false);
		const u3 = viewOnlyApp.coord.sendUserMessage(viewOnlyApp.sec.id, pastedSingle);
		await viewOnlyApp.runtime.waitForRun(viewOnlyApp.sec.id, u3.runId);
		assertVerbatim(viewOnlyApp.outboundUserTurns.at(-1), pastedSingle);

		const u4 = viewOnlyApp.coord.sendUserMessage(viewOnlyApp.sec.id, pastedBatch);
		await viewOnlyApp.runtime.waitForRun(viewOnlyApp.sec.id, u4.runId);
		assertVerbatim(viewOnlyApp.outboundUserTurns.at(-1), pastedBatch);

		// Confirm prior persisted user messages in history also stay verbatim across reopen!
		const allHistoryTexts = viewOnlyApp.runtime
			.getHistory(viewOnlyApp.sec.id)
			.filter((m) => m.role === "user")
			.map((m) => ({ sourceKind: m.sourceKind, text: msgText(m.message) }));
		expect(allHistoryTexts.every((h) => h.sourceKind === "user")).toBe(true);
		await viewOnlyApp.runtime.close();

		// 3. Reopen again with default contextStrategy and verify BOTH live paste and recalled history remain verbatim!
		reopened = makeApp(undefined);
		let seenHistoryUsers: string[] = [];
		reopened.runtime.configureSession(reopened.sec.id, {
			streamFn: (_m, ctx) => {
				seenHistoryUsers = ctx.messages.filter((m) => m.role === "user").map((m) => msgText(m));
				return asst([{ type: "text", text: "ack" }], "stop");
			},
		});
		const u5 = reopened.coord.sendUserMessage(reopened.sec.id, "核对历史消息");
		await reopened.runtime.waitForRun(reopened.sec.id, u5.runId);
		expect(seenHistoryUsers.some((t) => t === pastedSingle)).toBe(true);
		expect(seenHistoryUsers.some((t) => t === pastedBatch)).toBe(true);
		expect(seenHistoryUsers.some((t) => t.includes("staleSinceSnapshot"))).toBe(false);
	});
});
