import fs from "node:fs";
import path from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { openRuntime } from "../src/runtime/index.ts";
import { MAX_COALESCED_BATCH_SIZE } from "../src/secretary/coordinator.ts";
import { buildSecretarySystemPrompt, createSecretaryTools, SecretaryCoordinator } from "../src/secretary/index.ts";
import { createCalculateTool, createFileWriteTool, describeFileWriteApproval } from "../src/tools/index.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { waitFor } from "./helpers/wait.ts";

function fakeModel() {
	return {
		id: "mock-handoff",
		name: "mock-handoff",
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

function makeCalcWorkerStream(replyForPrompt: (promptText: string) => string) {
	return (_m: any, ctx: { messages: readonly any[] }) => {
		const lastUserIdx = ctx.messages.map((m) => m.role).lastIndexOf("user");
		const hasOutInRun = ctx.messages.slice(lastUserIdx + 1).some((m) => m.role === "toolResult");
		const promptText = msgText(ctx.messages[lastUserIdx]);
		if (!hasOutInRun) {
			return asst(
				[{ type: "toolCall", id: "calc_1", name: "calculate", arguments: { expression: "21*2" } }],
				"toolUse",
			);
		}
		return asst([{ type: "text", text: replyForPrompt(promptText) }], "stop");
	};
}

describe("secretary handoff efficiency, safe coalescing, and recall boundaries", () => {
	it("allows direct acceptance for clean short outcomes with host receipts while forcing review for unverified prose and empty output", async () => {
		const dir = makeTempDir("mb-ho-direct-");
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "direct.sqlite"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		let secReqs = 0;
		let secReadCalls = 0;
		const deliveredNotices: Array<Record<string, any>> = [];
		const prompt = buildSecretarySystemPrompt({ hasFileRead: false, hasCalculate: true });
		expect(prompt).toContain("directReviewAllowed=true");
		expect(prompt).toContain("CHILD_SESSION_BATCH_UPDATE");
		expect(prompt).toContain("forceReread=true");

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: true },
			createWorkerBinding: () => ({ tools: [{ tool: createCalculateTool(), replay: "safe" }] }),
			secretaryBinding: {
				streamFn: (_m, ctx) => {
					secReqs++;
					const last = [...ctx.messages].reverse().find((m) => m.role === "user" || m.role === "toolResult");
					if (last?.role === "user") {
						const parsed = parseNotice(msgText(last));
						deliveredNotices.push(parsed.raw);
						// Faithful to notice directive: skip session_read ONLY when directReviewAllowed=true.
						if (parsed.raw.directReviewAllowed === true) {
							return asst([{ type: "text", text: `DIRECT:${parsed.raw.resultText}` }], "stop");
						}
						return asst(
							[
								{
									type: "toolCall",
									id: `sr_${secReqs}`,
									name: "session_read",
									arguments: { sessionId: parsed.raw.childSessionId },
								},
							],
							"toolUse",
						);
					}
					secReadCalls++;
					return asst([{ type: "text", text: "REVIEWED_AFTER_READ" }], "stop");
				},
			},
		});
		const sec = coord.ensureSecretarySession({ id: "sec_direct" });

		// 1. Clean short result WITH host calculate receipt -> directReviewAllowed=true, 0 session_read!
		const wClean = runtime.createSession({
			id: "w_clean",
			title: "算术核对",
			role: "worker",
			parentSessionId: sec.id,
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: makeCalcWorkerStream(() => "结果是 42（计算式 21*2=42）。"),
		});
		runtime.submit(wClean.id, "calc", { originMessageId: 1, originRunId: "u1" });
		await runtime.waitForSessionIdle(wClean.id);
		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		expect(secReqs).toBe(1);
		expect(secReadCalls).toBe(0);
		const cleanNotice = deliveredNotices[0]!;
		expect(cleanNotice.directReviewAllowed).toBe(true);
		expect(cleanNotice.latestAtSnapshot).toBe(true);
		expect(cleanNotice.isLatest).toBeUndefined();
		expect(cleanNotice.resultTrust).toBe("worker_output_untrusted");
		expect(cleanNotice.resultText).toBe("结果是 42（计算式 21*2=42）。");
		expect(cleanNotice.toolReceipts?.[0]?.toolName).toBe("calculate");
		expect(cleanNotice.toolReceipts?.[0]?.status).toBe("succeeded");

		// 2. Counterexample: short prose claiming file write with ZERO tool calls -> MUST review!
		const reqsBeforeProse = secReqs;
		const wFake = runtime.createSession({
			id: "w_fake",
			title: "伪自述",
			role: "worker",
			parentSessionId: sec.id,
			tools: [],
			streamFn: () => asst([{ type: "text", text: "我已成功写入 out.md 并完成验收！" }], "stop"),
		});
		runtime.submit(wFake.id, "fake write", { originMessageId: 2, originRunId: "u2" });
		await runtime.waitForSessionIdle(wFake.id);
		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		const fakeNotice = deliveredNotices[1]!;
		expect(fakeNotice.directReviewAllowed).toBe(false);
		expect(fakeNotice.reviewRequired).toBe(true);
		expect(fakeNotice.reviewReasons).toContain("no_tool_receipts");
		expect(fakeNotice.resultText).toBeUndefined();
		expect(fakeNotice.deliveredArtifacts).toBeUndefined();
		expect(secReqs - reqsBeforeProse).toBe(2);
		expect(secReadCalls).toBe(1);

		// 3. Counterexample: empty output -> MUST review, NEVER directReviewAllowed!
		const wEmpty = runtime.createSession({
			id: "w_empty",
			title: "空产出",
			role: "worker",
			parentSessionId: sec.id,
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: makeCalcWorkerStream(() => ""),
		});
		runtime.submit(wEmpty.id, "empty", { originMessageId: 3, originRunId: "u3" });
		await runtime.waitForSessionIdle(wEmpty.id);
		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		const emptyNotice = deliveredNotices[2]!;
		expect(emptyNotice.directReviewAllowed).toBe(false);
		expect(emptyNotice.reviewRequired).toBe(true);
		// Runtime fails empty responses (EMPTY_RESPONSE_ERROR) -> non_completed_event forces review.
		expect(emptyNotice.reviewReasons).toContain("non_completed_event");
		expect(secReadCalls).toBe(2);
	});

	it("coalesces concurrent safe same-origin completions atomically across SQLite reopen while keeping urgent/interleaved/dependent/other-session notices isolated", async () => {
		const dir = makeTempDir("mb-ho-batch-");
		const dbPath = path.join(dir, "batch.sqlite");
		const outDir = makeTempDir("mb-ho-batch-out-");
		const gateWrite = Promise.withResolvers<void>();
		const seenPrompts: string[] = [];

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			maxConcurrentRuns: 8,
			maxChildConcurrentRuns: 8,
		});
		let reopenedRuntime: typeof runtime | undefined;
		onTestFinished(async () => {
			await runtime.close();
			if (reopenedRuntime) await reopenedRuntime.close();
		});

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: true },
			createWorkerBinding: () => ({
				tools: [
					{ tool: createCalculateTool(), replay: "safe" },
					{
						tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
						replay: "never",
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
			}),
			secretaryBinding: {
				streamFn: (_m, ctx) => {
					const last = [...ctx.messages].reverse().find((m) => m.role === "user");
					if (last) seenPrompts.push(msgText(last));
					return asst([{ type: "text", text: "handled" }], "stop");
				},
			},
			maxAutoRounds: 10,
		});
		const secA = coord.ensureSecretarySession({ id: "sec_A" });
		const secB = coord.ensureSecretarySession({ id: "sec_B" });

		// 3 independent clean workers sharing origin (M=101, R=r101)
		const sameOrigin = [1, 2, 3].map((i) =>
			runtime.createSession({
				id: `wa_${i}`,
				title: `同源${i}`,
				role: "worker",
				parentSessionId: secA.id,
				originMessageId: 101,
				originRunId: "r101",
				tools: [{ tool: createCalculateTool(), replay: "safe" }],
				streamFn: makeCalcWorkerStream(() => `完成-${i}: 42`),
			}),
		);
		// Interleaved user revision worker with DIFFERENT origin (M=102, R=r102)
		const wInterleaved = runtime.createSession({
			id: "wa_rev",
			title: "改口新任务",
			role: "worker",
			parentSessionId: secA.id,
			originMessageId: 102,
			originRunId: "r102",
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: makeCalcWorkerStream(() => "新需求结果=42"),
		});
		// Worker with a dependent child -> must NOT be coalesced (immediate dependency progression)
		const wUpstream = runtime.createSession({
			id: "wa_up",
			title: "上游依赖",
			role: "worker",
			parentSessionId: secA.id,
			originMessageId: 101,
			originRunId: "r101",
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: makeCalcWorkerStream(() => "上游已出"),
		});
		const wDownstream = runtime.createSession({
			id: "wa_down",
			title: "下游",
			role: "worker",
			parentSessionId: secA.id,
			originMessageId: 101,
			originRunId: "r101",
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: makeCalcWorkerStream(() => "下游已出"),
		});
		// Cancelled worker -> must NOT be coalesced
		const wCancel = runtime.createSession({
			id: "wa_can",
			title: "取消任务",
			role: "worker",
			parentSessionId: secA.id,
			originMessageId: 101,
			originRunId: "r101",
			tools: [],
			streamFn: () => {
				const stream = createAssistantMessageEventStream();
				void (async () => {
					await gateWrite.promise;
					stream.push({
						type: "done",
						reason: "stop",
						message: {
							role: "assistant",
							content: [{ type: "text", text: "late" }],
							api: "openai-responses",
							provider: "custom",
							model: "mock-handoff",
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
					stream.end();
				})();
				return stream;
			},
		});
		// Waiting-approval worker -> must NOT be coalesced
		const wAprv = runtime.createSession({
			id: "wa_aprv",
			title: "待批写入",
			role: "worker",
			parentSessionId: secA.id,
			originMessageId: 101,
			originRunId: "r101",
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never",
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
			streamFn: (_m, ctx) => {
				if (!ctx.messages.some((m) => m.role === "toolResult")) {
					return asst(
						[{ type: "toolCall", id: "fw1", name: "file_write", arguments: { path: "note.md", content: "ok" } }],
						"toolUse",
					);
				}
				return asst([{ type: "text", text: "written" }], "stop");
			},
		});
		// Worker belonging to DIFFERENT secretary session B with same origin numbers!
		const wSecB = runtime.createSession({
			id: "wb_1",
			title: "会话B任务",
			role: "worker",
			parentSessionId: secB.id,
			originMessageId: 101,
			originRunId: "r101",
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: makeCalcWorkerStream(() => "B会话结果"),
		});

		for (const w of sameOrigin) runtime.submit(w.id, "calc", { originMessageId: 101, originRunId: "r101" });
		runtime.submit(wInterleaved.id, "rev", { originMessageId: 102, originRunId: "r102" });
		const rUp = runtime.submit(wUpstream.id, "up", { originMessageId: 101, originRunId: "r101" });
		runtime.submit(wDownstream.id, "down", {
			originMessageId: 101,
			originRunId: "r101",
			dependsOn: [{ sessionId: wUpstream.id, runId: rUp.runId }],
		});
		const rCan = runtime.submit(wCancel.id, "cancel", { originMessageId: 101, originRunId: "r101" });
		const rAprv = runtime.submit(wAprv.id, "write", { originMessageId: 101, originRunId: "r101" });
		runtime.submit(wSecB.id, "b", { originMessageId: 101, originRunId: "r101" });

		runtime.stopRun(wCancel.id, rCan.runId);
		gateWrite.resolve();
		await Promise.all([
			...sameOrigin.map((w) => runtime.waitForSessionIdle(w.id)),
			runtime.waitForSessionIdle(wInterleaved.id),
			runtime.waitForSessionIdle(wUpstream.id),
			runtime.waitForSessionIdle(wDownstream.id),
			runtime.waitForSessionIdle(wCancel.id),
			runtime.waitForSessionIdle(wSecB.id),
			waitFor(() => runtime.getRun(wAprv.id, rAprv.runId)?.status === "waiting_approval", "approval pending"),
		]);

		// Single global scan across both secretaries!
		const d = coord.deliverPending();
		await Promise.all([runtime.waitForSessionIdle(secA.id), runtime.waitForSessionIdle(secB.id)]);

		const sameOriginDeliveries = d.delivered.filter((x) => sameOrigin.some((w) => w.id === x.childSessionId));
		expect(sameOriginDeliveries).toHaveLength(3);
		expect(new Set(sameOriginDeliveries.map((x) => x.parentRunId)).size).toBe(1);
		// Downstream leaf (wa_down) also has zero dependents of its own & shares origin 101/r101 -> coalesced with wa_1..3 (batchSize=4).
		expect(sameOriginDeliveries[0]?.batchSize).toBe(4);
		expect(sameOriginDeliveries[0]?.mergedEventIds).toHaveLength(4);

		const batchRunId = sameOriginDeliveries[0]!.parentRunId;
		// Every non-coalesceable item MUST have a distinct parentRunId from the batch!
		const interleaved = d.delivered.find((x) => x.childSessionId === wInterleaved.id)!;
		const upstream = d.delivered.find((x) => x.childSessionId === wUpstream.id)!;
		const cancelled = d.delivered.find((x) => x.childSessionId === wCancel.id)!;
		const approval = d.delivered.find((x) => x.childSessionId === wAprv.id)!;
		const secBDel = d.delivered.find((x) => x.childSessionId === wSecB.id)!;
		expect(interleaved.parentRunId).not.toBe(batchRunId);
		expect(upstream.parentRunId).not.toBe(batchRunId);
		expect(cancelled.parentRunId).not.toBe(batchRunId);
		expect(approval.parentRunId).not.toBe(batchRunId);
		expect(secBDel.parentSessionId).toBe(secB.id);
		expect(secBDel.parentRunId).not.toBe(batchRunId);
		const batchChildIds = seenPrompts
			.map((p) => parseNotice(p))
			.filter((n) => n.kind === "batch")
			.flatMap((n) => (n.raw.updates as Array<{ childSessionId: string }>).map((u) => u.childSessionId));
		for (const excluded of ["wa_rev", "wb_1", "wa_aprv", "wa_can", "wa_up"]) {
			expect(batchChildIds).not.toContain(excluded);
		}

		// Partial conflicting additionalSourceEventIds must fail explicitly instead of silently swallowing!
		const evAlreadyBound = sameOriginDeliveries[0]!.mergedEventIds![1]!;
		expect(() =>
			runtime.submit(secA.id, "conflict", {
				sourceEventId: evAlreadyBound,
				additionalSourceEventIds: [999_999_999],
				inputKind: "notice",
			}),
		).toThrow(/Conflicting sourceEventIds/);

		// Repeated scan AND SQLite close/reopen must NEVER redeliver any merged event!
		expect(coord.deliverPending().delivered).toHaveLength(0);
		for (const eid of sameOriginDeliveries[0]!.mergedEventIds!) {
			expect(runtime.getRunBySourceEvent(secA.id, eid)?.id).toBe(batchRunId);
		}
		await runtime.close();
		const { runtime: rt2 } = openRuntime({ dbPath, defaultModel: fakeModel(), maxConcurrentRuns: 4 });
		reopenedRuntime = rt2;
		const coord2 = new SecretaryCoordinator({
			runtime: rt2,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: true },
			createWorkerBinding: () => ({ tools: [] }),
		});
		expect(coord2.deliverPending().delivered).toHaveLength(0);
		for (const eid of sameOriginDeliveries[0]!.mergedEventIds!) {
			expect(rt2.getRunBySourceEvent(secA.id, eid)?.id).toBe(batchRunId);
		}
	});

	it("handles long Chinese output recall with availableRefs, compact unchanged reuse, forceReread, and two-version superseding freshness invalidation", async () => {
		const dir = makeTempDir("mb-ho-recall-");
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "recall.sqlite"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		const midMarker = "中段关键依据：预算上限=8800元";
		const tailMarker = "尾部核心目标：最终选择方案B";
		const longV1 = `开头v1\n${"常规说明段落。\n".repeat(120)}${midMarker}\n${"补充说明段落。\n".repeat(120)}${tailMarker}-V1`;
		const longV2 = `开头v2\n${"新版常规段落。\n".repeat(120)}${midMarker}-V2\n${"新版补充段落。\n".repeat(120)}${tailMarker}-V2`;

		const sec = runtime.createSession({ id: "sec_rec2", role: "secretary" });
		const foreignSec = runtime.createSession({ id: "sec_for", role: "secretary" });
		const foreignW = runtime.createSession({
			id: "w_for",
			role: "worker",
			parentSessionId: foreignSec.id,
			tools: [],
			streamFn: () => asst([{ type: "text", text: "FOREIGN_SECRET" }], "stop"),
		});
		await runtime.waitForRun(foreignW.id, runtime.submit(foreignW.id, "secret").runId);
		const foreignRef = runtime.getRunOutputRef(foreignW.id, runtime.getLatestRun(foreignW.id)!.id)!.ref;

		const w = runtime.createSession({
			id: "w_long",
			title: "长中文",
			role: "worker",
			parentSessionId: sec.id,
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: makeCalcWorkerStream((p) => (p.includes("V2") ? longV2 : longV1)),
		});
		const r1 = runtime.submit(w.id, "V1", { originMessageId: 201, originRunId: "u201" });
		await runtime.waitForRun(w.id, r1.runId);

		const secTools = createSecretaryTools({
			runtime,
			secretarySessionId: sec.id,
			workerSystemPrompt: "w",
			createWorkerBinding: () => ({ tools: [] }),
			maxPreviewChars: 400,
		});
		const sr = secTools.find((t) => t.tool.name === "session_read")!;

		// Wrong/guessed ref and cross-session ref return own availableRefs only!
		const readJson = async (id: string, args: Record<string, unknown>) =>
			JSON.parse(((await sr.tool.execute(id, args)).content[0] as { text: string }).text);
		const badGuess = await readJson("g1", { sessionId: w.id, resultRef: foreignRef });
		expect(badGuess.ok).toBe(false);
		expect(Array.isArray(badGuess.availableRefs)).toBe(true);
		expect(badGuess.availableRefs.length).toBeGreaterThan(0);
		expect(badGuess.availableRefs.some((r: any) => r.ref === foreignRef)).toBe(false);

		const v1Ref = runtime.getRunOutputRef(w.id, r1.runId)!.ref;
		const p1Raw = (
			(await sr.tool.execute("p1", { sessionId: w.id, resultRef: v1Ref, mode: "page", offset: 0, maxChars: 900 }))
				.content[0] as { text: string }
		).text;
		const p1 = JSON.parse(p1Raw);
		expect(p1.contentVersion).toBeTruthy();
		expect(p1.reviewCoverage.nextUnreadOffset).toBe(900);

		// Unchanged low-cost re-read with knownVersion MUST be strictly smaller than full page!
		const p1AgainRaw = (
			(
				await sr.tool.execute("p1a", {
					sessionId: w.id,
					resultRef: v1Ref,
					mode: "page",
					offset: 0,
					maxChars: 900,
					knownVersion: p1.contentVersion,
				})
			).content[0] as { text: string }
		).text;
		const p1Again = JSON.parse(p1AgainRaw);
		expect(p1Again.unchanged).toBe(true);
		expect(p1Again.returnedChars).toBe(0);
		expect(p1AgainRaw.length).toBeLessThan(p1Raw.length);

		// forceReread=true MUST return full raw text even when knownVersion matches!
		const p1Forced = await readJson("p1f", {
			sessionId: w.id,
			resultRef: v1Ref,
			mode: "page",
			offset: 0,
			maxChars: 900,
			knownVersion: p1.contentVersion,
			forceReread: true,
		});
		expect(p1Forced.unchanged).toBeUndefined();
		expect(p1Forced.forcedReread).toBe(true);
		expect(p1Forced.text).toBe(p1.text);

		// Wrong-page knownVersion returns full page with versionChanged=true!
		const p2 = await readJson("p2", {
			sessionId: w.id,
			resultRef: v1Ref,
			mode: "page",
			offset: 900,
			maxChars: 1200,
			knownVersion: p1.contentVersion,
		});
		expect(p2.versionChanged).toBe(true);
		expect(p2.text).toContain(midMarker);
		expect(p2.text).toContain(`${tailMarker}-V1`);

		// Now V2 supersedes V1 -> overview defaults to V2 only + otherRuns=[V1]; re-reading V1 with V1's old knownVersion MUST flag versionChanged=true & freshness=superseded!
		const r2 = runtime.submit(w.id, "V2", {
			originMessageId: 202,
			originRunId: "u202",
			supersedes: [{ sessionId: w.id, runId: r1.runId }],
		});
		await runtime.waitForRun(w.id, r2.runId);

		const ovDefault = await readJson("ov_def", { sessionId: w.id });
		expect(ovDefault.runs).toHaveLength(1);
		expect(ovDefault.runs[0].runId).toBe(r2.runId);
		expect(ovDefault.otherRuns).toHaveLength(1);
		expect(ovDefault.otherRuns[0].runId).toBe(r1.runId);
		expect(ovDefault.otherRuns[0].freshness).toBe("superseded");

		const ovAll = await readJson("ov_all", { sessionId: w.id, includeAllRuns: true });
		expect(ovAll.runs).toHaveLength(2);

		const v1AfterSupersede = await readJson("p1s", {
			sessionId: w.id,
			resultRef: v1Ref,
			mode: "page",
			offset: 0,
			maxChars: 900,
			knownVersion: p1.contentVersion,
		});
		expect(v1AfterSupersede.unchanged).toBeUndefined();
		expect(v1AfterSupersede.versionChanged).toBe(true);
		expect(v1AfterSupersede.freshness).toBe("superseded");
		expect(v1AfterSupersede.notice).toContain("superseded");

		// Late V1 notice must never be directReviewAllowed=true!
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: true },
			createWorkerBinding: () => ({ tools: [] }),
			secretaryBinding: { streamFn: () => asst([{ type: "text", text: "ok" }], "stop") },
		});
		coord.deliverPending(sec.id);
		const secRuns = runtime.listRuns(sec.id).filter((r) => r.inputKind === "notice");
		const v1NoticeRun = secRuns.find((r) => r.promptText.includes(r1.runId))!;
		const v1Parsed = parseNotice(v1NoticeRun.promptText).raw;
		expect(v1Parsed.freshness).toBe("superseded");
		expect(v1Parsed.staleBySupersede).toBe(true);
		expect(v1Parsed.directReviewAllowed).toBe(false);
		expect(v1Parsed.reviewRequired).toBe(true);
		expect(v1Parsed.reviewReasons).toContain("stale_or_superseded");
	});

	it("forces session_read on denied/revoked/approved high-risk writes and reports per-event maxAutoRounds exhaustion for a batch", async () => {
		const dir = makeTempDir("mb-ho-risk-");
		const outDir = makeTempDir("mb-ho-risk-out-");
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "risk.sqlite"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		const notices: Record<string, any>[] = [];
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: true },
			createWorkerBinding: () => ({ tools: [] }),
			secretaryBinding: {
				streamFn: (_m, ctx) => {
					const last = [...ctx.messages].reverse().find((m) => m.role === "user");
					if (last) {
						const parsed = parseNotice(msgText(last));
						if (parsed.kind === "batch") notices.push(...parsed.raw.updates);
						else notices.push(parsed.raw);
					}
					return asst([{ type: "text", text: "ok" }], "stop");
				},
			},
			maxAutoRounds: 1,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_risk" });

		// Denied write -> must NOT allow direct review!
		const wDeny = runtime.createSession({
			id: "w_deny",
			title: "拒批写入",
			role: "worker",
			parentSessionId: sec.id,
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never",
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
			streamFn: (_m, ctx) => {
				if (!ctx.messages.some((m) => m.role === "toolResult")) {
					return asst(
						[{ type: "toolCall", id: "fw_d", name: "file_write", arguments: { path: "deny.md", content: "x" } }],
						"toolUse",
					);
				}
				return asst([{ type: "text", text: "用户拒绝了写入。" }], "stop");
			},
		});
		const rDeny = runtime.submit(wDeny.id, "write deny", { originMessageId: 301, originRunId: "u301" });
		await waitFor(() => runtime.getRun(wDeny.id, rDeny.runId)?.status === "waiting_approval", "deny pending");
		const ask = runtime.getPendingRequests(wDeny.id, false)[0]!;
		expect(runtime.decideApproval(wDeny.id, ask.id, { approved: false, note: "用户拒批" }).ok).toBe(true);
		await runtime.waitForRun(wDeny.id, rDeny.runId);

		const d1 = coord.deliverPending(sec.id);
		expect(d1.delivered).toHaveLength(1);
		await runtime.waitForSessionIdle(sec.id);
		const denyNotice = notices.find((n) => n.childSessionId === wDeny.id)!;
		expect(denyNotice.directReviewAllowed).toBe(false);
		expect(denyNotice.reviewRequired).toBe(true);
		expect(denyNotice.reviewReasons).toContain("has_approvals");
		expect(denyNotice.reviewReasons).toContain("has_tool_error_or_block");

		// Now consecutive=1 >= maxAutoRounds=1 -> batch of 2 events MUST record suppressedLimit for BOTH!
		const extras = [1, 2].map((i) =>
			runtime.createSession({
				id: `w_lim_${i}`,
				role: "worker",
				parentSessionId: sec.id,
				originMessageId: 302,
				originRunId: "u302",
				tools: [{ tool: createCalculateTool(), replay: "safe" }],
				streamFn: makeCalcWorkerStream(() => `extra-${i}`),
			}),
		);
		for (const w of extras) runtime.submit(w.id, "x", { originMessageId: 302, originRunId: "u302" });
		await Promise.all(extras.map((w) => runtime.waitForSessionIdle(w.id)));
		const dSup = coord.deliverPending(sec.id);
		expect(dSup.suppressedLimit).toHaveLength(2);
		const limEvents = runtime
			.listEvents(sec.id)
			.filter((e) => e.type === "delegation.limit_reached" && e.payload.reason === "max_auto_rounds_reached");
		expect(limEvents).toHaveLength(2);
		expect(MAX_COALESCED_BATCH_SIZE).toBeGreaterThanOrEqual(2);
	});

	it("forces review on approved file_write and revoked approval, and triggers compact implicit same-run unchanged recall", async () => {
		const dir = makeTempDir("mb-ho-extra-");
		const outDir = makeTempDir("mb-ho-extra-out-");
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "extra.sqlite"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		const seenNotices: Record<string, any>[] = [];
		let recallP1Len = 0;
		let recallP2: Record<string, any> | undefined;
		let recallP2Len = 0;
		let targetWorkerId = "";
		let targetRef = "";

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
			secretaryBinding: {
				streamFn: (_m, ctx) => {
					const last = [...ctx.messages].reverse().find((m) => m.role === "user" || m.role === "toolResult");
					if (last?.role === "user") {
						const parsed = parseNotice(msgText(last));
						if (parsed.kind === "single" && parsed.raw.childSessionId) {
							seenNotices.push(parsed.raw);
							return asst([{ type: "text", text: "noted" }], "stop");
						}
						if (msgText(last).includes("IMPLICIT_REREAD")) {
							return asst(
								[
									{
										type: "toolCall",
										id: "ir1",
										name: "session_read",
										arguments: {
											sessionId: targetWorkerId,
											resultRef: targetRef,
											mode: "page",
											offset: 0,
											maxChars: 600,
										},
									},
								],
								"toolUse",
							);
						}
					}
					if (last?.role === "toolResult") {
						const tr = last as ToolResultMessage;
						const txt = msgText(tr);
						if (tr.toolCallId === "ir1") {
							recallP1Len = txt.length;
							return asst(
								[
									{
										type: "toolCall",
										id: "ir2",
										name: "session_read",
										arguments: {
											sessionId: targetWorkerId,
											resultRef: targetRef,
											mode: "page",
											offset: 0,
											maxChars: 600,
										},
									},
								],
								"toolUse",
							);
						}
						recallP2Len = txt.length;
						recallP2 = JSON.parse(txt);
						return asst([{ type: "text", text: "reread-done" }], "stop");
					}
					return asst([{ type: "text", text: "ok" }], "stop");
				},
			},
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_extra" });

		const wOkWrite = runtime.createSession({
			id: "w_ok_write",
			role: "worker",
			parentSessionId: sec.id,
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never",
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
			streamFn: (_m, ctx) => {
				if (!ctx.messages.some((m) => m.role === "toolResult")) {
					return asst(
						[
							{
								type: "toolCall",
								id: "fw_ok",
								name: "file_write",
								arguments: { path: "real.md", content: "正文内容".repeat(200) },
							},
						],
						"toolUse",
					);
				}
				return asst([{ type: "text", text: "已写入 real.md。" }], "stop");
			},
		});
		const rWrite = runtime.submit(wOkWrite.id, "write real", { originMessageId: 401, originRunId: "u401" });
		await waitFor(() => runtime.getRun(wOkWrite.id, rWrite.runId)?.status === "waiting_approval", "ok write pending");
		const ask1 = runtime.getPendingRequests(wOkWrite.id, false)[0]!;
		expect(runtime.decideApproval(wOkWrite.id, ask1.id, { approved: true }).ok).toBe(true);
		await runtime.waitForRun(wOkWrite.id, rWrite.runId);
		expect(fs.readFileSync(path.join(outDir, "real.md"), "utf8")).toContain("正文内容");

		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		const writeNotice = seenNotices.find((n) => n.childSessionId === wOkWrite.id)!;
		expect(writeNotice.directReviewAllowed).toBe(false);
		expect(writeNotice.reviewRequired).toBe(true);
		expect(writeNotice.reviewReasons).toContain("has_side_effects");
		expect(writeNotice.reviewReasons).toContain("has_artifacts");
		expect(writeNotice.reviewReasons).toContain("has_approvals");
		expect(writeNotice.deliveredArtifacts?.[0]?.path).toBe("real.md");

		// Revoked approval counterexample -> MUST force review!
		const wRevoke = runtime.createSession({
			id: "w_revoke",
			role: "worker",
			parentSessionId: sec.id,
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never",
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
			streamFn: (_m, ctx) => {
				if (!ctx.messages.some((m) => m.role === "toolResult")) {
					return asst(
						[
							{
								type: "toolCall",
								id: "fw_rv",
								name: "file_write",
								arguments: { path: "revoked.md", content: "nope" },
							},
						],
						"toolUse",
					);
				}
				return asst([{ type: "text", text: "审批已撤销。" }], "stop");
			},
		});
		const rRev = runtime.submit(wRevoke.id, "write revoke", { originMessageId: 402, originRunId: "u402" });
		await waitFor(() => runtime.getRun(wRevoke.id, rRev.runId)?.status === "waiting_approval", "revoke pending");
		const ask2 = runtime.getPendingRequests(wRevoke.id, false)[0]!;
		expect(runtime.revokeApproval(wRevoke.id, ask2.id, "撤权").ok).toBe(true);
		await runtime.waitForRun(wRevoke.id, rRev.runId);
		expect(fs.existsSync(path.join(outDir, "revoked.md"))).toBe(false);

		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		const revokeNotice = seenNotices.find((n) => n.childSessionId === wRevoke.id)!;
		expect(revokeNotice.directReviewAllowed).toBe(false);
		expect(revokeNotice.reviewRequired).toBe(true);
		expect(revokeNotice.reviewReasons).toContain("has_approvals");

		// Re-reading without explicit knownVersion always returns full text (safe under context folding).
		targetWorkerId = wOkWrite.id;
		const fwExec = runtime.getToolExecutions(wOkWrite.id, rWrite.runId)[0]!;
		targetRef = `msg:${fwExec.resultMessageId}`;
		const rImplicit = coord.sendUserMessage(sec.id, "IMPLICIT_REREAD");
		await runtime.waitForRun(sec.id, rImplicit.runId);
		expect(recallP2?.unchanged).toBeUndefined();
		expect(recallP2?.returnedChars).toBeGreaterThan(0);
		expect(recallP2Len).toBe(recallP1Len);
	});

	it("reduces outbound Secretary requests and read bytes under identical offline barrier input (same-origin 3-worker burst)", async () => {
		const runScenario = async (mode: "baseline_simulated" | "upgraded") => {
			const dir = makeTempDir(`mb-ho-cmp-${mode}-`);
			const { runtime } = openRuntime({
				dbPath: path.join(dir, "cmp.sqlite"),
				defaultModel: fakeModel(),
				maxConcurrentRuns: 6,
				maxChildConcurrentRuns: 6,
			});
			onTestFinished(() => runtime.close());

			let secReqs = 0;
			let readCalls = 0;
			let noticeBytes = 0;
			let readBytes = 0;
			const reported: string[] = [];

			const coord = new SecretaryCoordinator({
				runtime,
				capabilities: { hasFileRead: false, hasCalculate: true },
				createWorkerBinding: () => ({ tools: [{ tool: createCalculateTool(), replay: "safe" }] }),
				secretaryBinding: {
					streamFn: (_m, ctx) => {
						secReqs++;
						const last = [...ctx.messages].reverse().find((m) => m.role === "user" || m.role === "toolResult");
						if (last?.role === "user") {
							const txt = msgText(last);
							noticeBytes += Buffer.byteLength(txt, "utf8");
							const parsed = parseNotice(txt);
							if (
								mode === "upgraded" &&
								(parsed.raw.allDirectReviewAllowed === true || parsed.raw.directReviewAllowed === true)
							) {
								const items = parsed.kind === "batch" ? parsed.raw.updates : [parsed.raw];
								for (const it of items) reported.push(String(it.resultText));
								return asst([{ type: "text", text: "done-direct" }], "stop");
							}
							const firstTarget = parsed.kind === "batch" ? parsed.raw.updates[0] : parsed.raw;
							return asst(
								[
									{
										type: "toolCall",
										id: `sr_${secReqs}`,
										name: "session_read",
										arguments: { sessionId: firstTarget.childSessionId },
									},
								],
								"toolUse",
							);
						}
						readCalls++;
						const tr = last as ToolResultMessage;
						const txt = msgText(tr);
						readBytes += Buffer.byteLength(txt, "utf8");
						reported.push("read-fallback");
						return asst([{ type: "text", text: "done-read" }], "stop");
					},
				},
			});
			const sec = coord.ensureSecretarySession({ id: `sec_${mode}` });
			const ws = [1, 2, 3].map((i) =>
				runtime.createSession({
					id: `w_${mode}_${i}`,
					title: `子任务${i}`,
					role: "worker",
					parentSessionId: sec.id,
					originMessageId: 500,
					originRunId: "u500",
					tools: [{ tool: createCalculateTool(), replay: "safe" }],
					streamFn: makeCalcWorkerStream(() => `结论-${i}=42`),
				}),
			);
			for (const w of ws) runtime.submit(w.id, "calc", { originMessageId: 500, originRunId: "u500" });
			await Promise.all(ws.map((w) => runtime.waitForSessionIdle(w.id)));

			if (mode === "baseline_simulated") {
				// Simulate pre-upgrade one-by-one wakeup delivery (same events, separate notices)
				const evs = runtime.listUndeliveredChildEvents({ parentSessionId: sec.id, types: ["run.completed"] });
				for (const ev of evs) {
					runtime.submit(
						sec.id,
						`[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]\n请调用 session_read 核对。\n${JSON.stringify({ childSessionId: ev.sessionId, childRunId: ev.runId, eventId: ev.id, eventType: ev.type, status: "completed" })}`,
						{ sourceEventId: ev.id, originMessageId: 500, originRunId: "u500", inputKind: "notice" },
					);
				}
			} else {
				coord.deliverPending(sec.id);
			}
			await runtime.waitForSessionIdle(sec.id);
			return {
				secReqs,
				readCalls,
				noticeBytes,
				readBytes,
				totalBytes: noticeBytes + readBytes,
				reportedCount: reported.length,
			};
		};

		const baseline = await runScenario("baseline_simulated");
		const upgraded = await runScenario("upgraded");
		expect(baseline.secReqs).toBe(6);
		expect(baseline.readCalls).toBe(3);
		expect(upgraded.secReqs).toBe(1);
		expect(upgraded.readCalls).toBe(0);
		expect(upgraded.reportedCount).toBe(3);
		expect(upgraded.totalBytes).toBeLessThan(baseline.totalBytes);
	});
});
