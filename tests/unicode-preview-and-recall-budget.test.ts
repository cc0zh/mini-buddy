import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	type Model,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { createReadOnlyFoldStrategy } from "../src/context/index.ts";
import type { StreamFn } from "../src/engine/index.ts";
import { openRuntime, PLAN_UPDATE_TOOL_NAME } from "../src/runtime/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";

function makeTempDir(prefix = "mb-uprb-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function fakeModel(contextWindow = 64_000): Model<any> {
	return {
		id: "mock-model",
		name: "mock-model",
		api: "openai-completions",
		provider: "mock",
		baseUrl: "http://127.0.0.1:1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 2_048,
	};
}

function asst(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 100,
			output: 40,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 140,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function makeStream(fn: (idx: number, ctx: Context) => AssistantMessage | Promise<AssistantMessage>): StreamFn {
	let idx = 0;
	return (_model, ctx) => {
		const s = createAssistantMessageEventStream();
		void (async () => {
			const msg = await fn(idx++, ctx);
			s.push({ type: "done", reason: (msg.stopReason as any) || "stop", message: msg });
			s.end(msg);
		})();
		return s;
	};
}

function lastUserText(ctx: Context): string {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i]!;
		if (m.role !== "user") continue;
		return typeof m.content === "string"
			? m.content
			: m.content
					.filter((b: any) => b.type === "text")
					.map((b: any) => b.text)
					.join("");
	}
	return "";
}

function parseToolJson(ctx: Context, callId: string): any {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i] as any;
		if (m.role === "toolResult" && m.toolCallId === callId) {
			return JSON.parse(m.content[0].text);
		}
	}
	return undefined;
}

describe("code-point preview unification, recall budget fitting, and stale deliverable facts", () => {
	it("aligns notification, session_read overview, and recall strictly on Unicode code points across 1199/1200/1201 non-BMP boundaries, secondary clipping, and middle gaps", async () => {
		const dir = makeTempDir();
		// Build 1199 code points with 1190 non-BMP emoji (2380 UTF-16 code units) + 9 BMP chars = 2389 UTF-16 code units!
		const cp1199 = `${"😀".repeat(1190)}尾标-OK-123`;
		const cp1200 = `${cp1199}!`;
		const cp1201 = `${cp1200}末`;
		expect(Array.from(cp1199).length).toBe(1199);
		expect(cp1199.length).toBe(2389);
		expect(Array.from(cp1200).length).toBe(1200);
		expect(Array.from(cp1201).length).toBe(1201);

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "unicode.db"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		const notices: any[] = [];
		const readResults: Record<string, any> = {};
		const workerIds: Record<string, string> = {};
		let secToolsSeen: string[] = [];

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: false, hasCalculate: false },
			maxPreviewChars: 1200,
			secretaryBinding: {
				streamFn: makeStream((_idx, ctx) => {
					if (secToolsSeen.length === 0 && Array.isArray(ctx.tools)) {
						secToolsSeen = ctx.tools.map((t) => t.name);
					}
					const last = lastUserText(ctx);
					if (last.includes("CHILD_SESSION_UPDATE") || last.includes("CHILD_SESSION_BATCH_UPDATE")) {
						const line = last.split("\n").find((l) => l.startsWith("{"));
						if (line) {
							const parsed = JSON.parse(line);
							if (Array.isArray(parsed.updates)) {
								notices.push(...parsed.updates);
							} else {
								notices.push(parsed);
							}
						}
						return asst([{ type: "text", text: "noted" }]);
					}
					if (last.includes("DISPATCH_ALL") && !parseToolJson(ctx, "c1")) {
						return asst(
							[
								{
									type: "toolCall",
									id: "c1",
									name: "session_create",
									arguments: { title: "w1199", task: "T1199" },
								},
								{
									type: "toolCall",
									id: "c2",
									name: "session_create",
									arguments: { title: "w1200", task: "T1200" },
								},
								{
									type: "toolCall",
									id: "c3",
									name: "session_create",
									arguments: { title: "w1201", task: "T1201" },
								},
							],
							"toolUse",
						);
					}
					if (last.includes("DISPATCH_ALL")) {
						workerIds.w1199 = parseToolJson(ctx, "c1").sessionId;
						workerIds.w1200 = parseToolJson(ctx, "c2").sessionId;
						workerIds.w1201 = parseToolJson(ctx, "c3").sessionId;
						return asst([{ type: "text", text: "dispatched" }]);
					}
					if (last.includes("READ_ALL") && !parseToolJson(ctx, "r1")) {
						return asst(
							[
								{ type: "toolCall", id: "r1", name: "session_read", arguments: { sessionId: workerIds.w1199 } },
								{ type: "toolCall", id: "r2", name: "session_read", arguments: { sessionId: workerIds.w1200 } },
								{ type: "toolCall", id: "r3", name: "session_read", arguments: { sessionId: workerIds.w1201 } },
							],
							"toolUse",
						);
					}
					if (last.includes("READ_ALL")) {
						readResults.w1199 = parseToolJson(ctx, "r1");
						readResults.w1200 = parseToolJson(ctx, "r2");
						readResults.w1201 = parseToolJson(ctx, "r3");
						return asst([{ type: "text", text: "read done" }]);
					}
					const gapMatch = /GAP_READ:(\w+):(\d+):(\d+)/.exec(last);
					if (gapMatch && !parseToolJson(ctx, `rg_${gapMatch[2]}`)) {
						const [, ref, off, max] = gapMatch;
						return asst(
							[
								{
									type: "toolCall",
									id: `rg_${off}`,
									name: "session_read",
									arguments: {
										sessionId: workerIds.w1201,
										resultRef: `msg:${ref}`,
										mode: "page",
										offset: Number(off),
										maxChars: Number(max),
									},
								},
							],
							"toolUse",
						);
					}
					if (gapMatch) return asst([{ type: "text", text: "gap read ok" }]);
					const covMatch = /CHECK_COV_(\d+)/.exec(last);
					if (covMatch && !parseToolJson(ctx, `rcov_${covMatch[1]}`)) {
						return asst(
							[
								{
									type: "toolCall",
									id: `rcov_${covMatch[1]}`,
									name: "session_read",
									arguments: { sessionId: workerIds.w1201 },
								},
							],
							"toolUse",
						);
					}
					if (covMatch) {
						readResults.cov = parseToolJson(ctx, `rcov_${covMatch[1]}`);
						return asst([{ type: "text", text: "cov ok" }]);
					}
					return asst([{ type: "text", text: "ok" }]);
				}),
			},
			createWorkerBinding: () => ({
				tools: [],
				streamFn: makeStream((_idx, ctx) => {
					const last = lastUserText(ctx);
					if (last.includes("T1199")) return asst([{ type: "text", text: cp1199 }]);
					if (last.includes("T1200")) return asst([{ type: "text", text: cp1200 }]);
					return asst([{ type: "text", text: cp1201 }]);
				}),
			}),
		});
		onTestFinished(() => coord.stop());
		coord.start();

		const sec = coord.ensureSecretarySession({ id: "sec_u" });
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "DISPATCH_ALL").runId);
		// Default Secretary toolset omits plan_update overhead (opt-in still supported).
		expect(secToolsSeen).not.toContain(PLAN_UPDATE_TOOL_NAME);

		await runtime.waitForSessionIdle(workerIds.w1199);
		await runtime.waitForSessionIdle(workerIds.w1200);
		await runtime.waitForSessionIdle(workerIds.w1201);
		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);

		const n1199 = notices.find((n) => n.childSessionId === workerIds.w1199)!;
		const n1200 = notices.find((n) => n.childSessionId === workerIds.w1200)!;
		const n1201 = notices.find((n) => n.childSessionId === workerIds.w1201)!;
		expect(n1199.resultRequiresRecall).toBe(false);
		expect(n1200.resultRequiresRecall).toBe(false);
		expect(n1201.resultRequiresRecall).toBe(true);

		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "READ_ALL").runId);
		const r1199 = readResults.w1199.runs[0];
		const r1200 = readResults.w1200.runs[0];
		const r1201 = readResults.w1201.runs[0];

		expect(r1199.resultTextTruncated).toBeUndefined();
		expect(r1199.contentKind).toBe("text");
		expect(r1199.resultText).toBe(cp1199);

		expect(r1200.resultTextTruncated).toBeUndefined();
		expect(r1200.contentKind).toBe("text");
		expect(r1200.resultText).toBe(cp1200);

		expect(r1201.resultTextTruncated).toBe(true);
		expect(r1201.contentKind).toBe("long_text");
		expect(r1201.reviewCoverage?.fullyRead).toBe(false);

		// Read head + tail leaving a middle hole [200, 1000) -> unreadTailChars=0, unreadChars=800, fullyRead=false!
		const refNum = String(r1201.outputRef).replace("msg:", "");
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, `GAP_READ:${refNum}:0:200`).runId);
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, `GAP_READ:${refNum}:1000:250`).runId);
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "CHECK_COV_1").runId);
		const covGap = readResults.cov.runs[0].reviewCoverage;
		expect(covGap.viewedRanges).toEqual([
			[0, 200],
			[1000, 1201],
		]);
		expect(covGap.unreadTailChars).toBe(0);
		expect(covGap.unreadChars).toBe(800);
		expect(covGap.fullyRead).toBe(false);

		// Close the middle hole [200, 1000) -> unreadChars=0, fullyRead=true!
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, `GAP_READ:${refNum}:200:800`).runId);
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "CHECK_COV_2").runId);
		const covFull = readResults.cov.runs[0].reviewCoverage;
		expect(covFull.unreadChars).toBe(0);
		expect(covFull.unreadTailChars).toBe(0);
		expect(covFull.fullyRead).toBe(true);
	});

	it("marks secondary budget clipping as truncated/long_text with reviewCoverage, and exposes stale deliverable=false on notices & session_read", async () => {
		const dir = makeTempDir();
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "clip.db"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		const longShortEnough = "核心结论".repeat(120); // 480 code points <= 1200 preview, > 300 secondary clip!
		let wAId = "";
		let wARun1 = "";
		let wBId = "";
		let wBRun1 = "";
		let listSnap: any;
		let readB1: any;

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: false, hasCalculate: false },
			maxPreviewChars: 1200,
			secretaryBinding: {
				streamFn: makeStream((_idx, ctx) => {
					const last = lastUserText(ctx);
					if (last.includes("CHILD_SESSION_UPDATE") || last.includes("CHILD_SESSION_BATCH_UPDATE")) {
						return asst([{ type: "text", text: "ok" }]);
					}
					if (last.includes("SETUP") && !parseToolJson(ctx, "ca")) {
						return asst(
							[{ type: "toolCall", id: "ca", name: "session_create", arguments: { title: "A", task: "DO_A1" } }],
							"toolUse",
						);
					}
					if (last.includes("SETUP")) {
						wAId = parseToolJson(ctx, "ca").sessionId;
						wARun1 = parseToolJson(ctx, "ca").runId;
						return asst([{ type: "text", text: "a1" }]);
					}
					if (last.includes("MAKE_B") && !parseToolJson(ctx, "cb")) {
						return asst(
							[
								{
									type: "toolCall",
									id: "cb",
									name: "session_create",
									arguments: {
										title: "B",
										task: "DO_B1",
										dependsOn: [{ sessionId: wAId, runId: wARun1 }],
									},
								},
							],
							"toolUse",
						);
					}
					if (last.includes("MAKE_B")) {
						wBId = parseToolJson(ctx, "cb").sessionId;
						wBRun1 = parseToolJson(ctx, "cb").runId;
						return asst([{ type: "text", text: "b1" }]);
					}
					if (last.includes("REPLACE_A") && !parseToolJson(ctx, "ca2")) {
						return asst(
							[
								{
									type: "toolCall",
									id: "ca2",
									name: "session_send",
									arguments: {
										sessionId: wAId,
										message: "DO_A2",
										supersedes: [{ sessionId: wAId, runId: wARun1 }],
									},
								},
							],
							"toolUse",
						);
					}
					if (last.includes("REPLACE_A")) return asst([{ type: "text", text: "a2" }]);
					if (last.includes("INSPECT") && !parseToolJson(ctx, "sl")) {
						return asst(
							[
								{ type: "toolCall", id: "sl", name: "session_list", arguments: {} },
								{
									type: "toolCall",
									id: "sr",
									name: "session_read",
									arguments: { sessionId: wBId, runId: wBRun1 },
								},
							],
							"toolUse",
						);
					}
					if (last.includes("INSPECT")) {
						listSnap = parseToolJson(ctx, "sl");
						readB1 = parseToolJson(ctx, "sr");
						return asst([{ type: "text", text: "inspected" }]);
					}
					return asst([{ type: "text", text: "ok" }]);
				}),
			},
			createWorkerBinding: () => ({
				tools: [],
				streamFn: makeStream((_idx, ctx) => {
					const last = lastUserText(ctx);
					if (last.includes("DO_B1")) return asst([{ type: "text", text: longShortEnough }]);
					return asst([{ type: "text", text: "A_OK" }]);
				}),
			}),
		});
		const sec = coord.ensureSecretarySession({ id: "sec_clip" });
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "SETUP").runId);
		await runtime.waitForSessionIdle(wAId);
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "MAKE_B").runId);
		await runtime.waitForSessionIdle(wBId);
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "REPLACE_A").runId);
		await runtime.waitForSessionIdle(wAId);

		// Also queue a superseded/blocked dependent and confirm session_list separates it from waitingDepsRunIds!
		const blockedQueued = runtime.submit(wBId, "BLOCKED_Q", {
			dependsOn: [{ sessionId: wAId, runId: wARun1 }],
		});
		expect(blockedQueued.status).toBe("queued");

		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "INSPECT").runId);
		const bEntry = listSnap.workers.find((w: any) => w.sessionId === wBId);
		expect(bEntry.blockedRunIds).toContain(blockedQueued.runId);
		expect(bEntry.waitingDepsRunIds ?? []).not.toContain(blockedQueued.runId);

		// B1 finished with executionFacts.deliverable=true historically, but now lineage is stale -> currentlyDeliverable=false!
		const b1Run = readB1.runs[0];
		expect(b1Run.lineage?.freshness).toBe("stale");
		expect(b1Run.executionFacts?.deliverable).toBe(true);
		expect(b1Run.currentlyDeliverable).toBe(false);
		expect(b1Run.resultTextTruncated).toBeUndefined();
		expect(b1Run.contentKind).toBe("text");

		// Secondary clipping test: use tight maxResponseChars=2000 on a run with a 480-cp reply and bulky promptPreview.
		const tinyTools = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: false, hasCalculate: false },
			maxPreviewChars: 1200,
			secretaryBinding: { streamFn: makeStream(() => asst([{ type: "text", text: "ok" }])) },
			createWorkerBinding: () => ({ tools: [] }),
		});
		void tinyTools;
		const { createSecretaryTools } = await import("../src/secretary/tools.ts");
		const toolsTight = createSecretaryTools({
			runtime,
			secretarySessionId: sec.id,
			workerSystemPrompt: "w",
			createWorkerBinding: () => ({ tools: [] }),
			maxPreviewChars: 1200,
			maxResponseChars: 2000,
		});
		const srTight = toolsTight.find((t) => t.tool.name === "session_read")!;
		// Add a bulky prompt run so total JSON exceeds 2000 chars and forces secondary clipping of resultText!
		const sBulk = runtime.createSession({
			id: "w_bulk",
			role: "worker",
			parentSessionId: sec.id,
			streamFn: makeStream(() => asst([{ type: "text", text: longShortEnough }])),
		});
		const rBulk = await runtime.waitForRun(sBulk.id, runtime.submit(sBulk.id, `P${"说明".repeat(350)}`).runId);
		const readTight = await srTight.tool.execute("call_tight", { sessionId: sBulk.id, runId: rBulk!.id });
		const tightJson = readTight.details as any;
		expect(tightJson.omissions.truncated).toBe(true);
		expect(tightJson.runs[0].resultTextTruncated).toBe(true);
		expect(tightJson.runs[0].contentKind).toBe("long_text");
		expect(tightJson.runs[0].reviewCoverage?.fullyRead).toBe(false);
	});

	it("keeps compact budget-fitted recall excerpts pointing to the real unread middle offset and never drops the middle of tiny items", () => {
		const shortRec: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "hr_0",
			toolName: "history_read",
			content: [
				{
					type: "text",
					text: `[history_read] ref="msg:2" mode=page offset=0 returned=42/42 hasMore=false trust=tool_output\n预算上限=780000，关键标记=TINY_MID_OK，语言=中文。`,
				},
			],
			details: { ref: "msg:2", offset: 0, totalChars: 42 },
			isError: false,
			timestamp: 3,
		};
		const longText = `开头说明 ${"普通背景文字填充".repeat(110)} 中部条件=MID_ONLY_99 ${"结尾背景文字填充".repeat(110)} 尾部标记=TAIL_END`;
		const longRec: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "hr_1",
			toolName: "history_read",
			content: [
				{
					type: "text",
					text: `[history_read] ref="msg:9" mode=page offset=0 returned=${longText.length}/${longText.length + 500} hasMore=true nextOffset=${longText.length} trust=tool_output\n${longText}\n\n…[hasMore=true; continue with history_read(ref="msg:9", offset=${longText.length}, maxChars=4000)]`,
				},
			],
			details: { ref: "msg:9", offset: 0, totalChars: longText.length + 500 },
			isError: false,
			timestamp: 4,
		};
		const strat = createReadOnlyFoldStrategy({ foldThresholdChars: 200, keepRecentToolTurns: 2 });
		const out = strat.transform({
			sessionId: "sec_mid",
			role: "secretary",
			messages: [
				{ role: "system", content: "SYS", timestamp: 0 },
				{ role: "user", content: "核对", timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "hr_0", name: "history_read", arguments: {} },
						{ type: "toolCall", id: "hr_1", name: "history_read", arguments: {} },
					],
					api: "openai-completions",
					provider: "p",
					model: "m",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 2,
				},
				shortRec,
				longRec,
			],
			model: { contextWindow: 1_800, maxTokens: 300 },
			pressureOverride: "tight",
			canRecall: true,
			resolveToolResultRef: (m) =>
				m.role === "toolResult"
					? { ref: m.toolCallId === "hr_0" ? "msg:20" : "msg:21", messageId: m.toolCallId === "hr_0" ? 20 : 21 }
					: undefined,
		});
		const t0 = (out.messages[3] as ToolResultMessage).content[0] as { type: "text"; text: string };
		const t1 = (out.messages[4] as ToolResultMessage).content[0] as { type: "text"; text: string };
		expect(t0.text).toContain("TINY_MID_OK");
		expect(t1.text).toContain("budgetFitted=true");
		// Stale trailing hasMore jump past unread middle MUST be stripped from budget-fitted excerpts.
		expect(t1.text).not.toContain("maxChars=4000");
		const m = /history_read\(ref="msg:9", offset=(\d+), maxChars=(\d+)\)/.exec(t1.text);
		expect(m).toBeTruthy();
		expect(Number(m![1])).toBeGreaterThan(0); // Jumps to real unread middle, NOT offset=0!
		expect(Number(m![1])).toBeLessThan(longText.length);
		expect(Number(m![2])).toBeGreaterThanOrEqual(200);

		// When a hard narrow window genuinely cannot fit even a stub, emit recallBudgetExceeded=true with bounded maxChars=400.
		const overOut = strat.transform({
			sessionId: "sec_over",
			role: "secretary",
			messages: [
				{ role: "system", content: "SYS".repeat(600), timestamp: 0 },
				{ role: "user", content: "核对", timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "hr_1", name: "history_read", arguments: {} }],
					api: "openai-completions",
					provider: "p",
					model: "m",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 2,
				},
				longRec,
			],
			model: { contextWindow: 1_200, maxTokens: 256 },
			pressureOverride: "tight",
			canRecall: true,
			resolveToolResultRef: () => ({ ref: "msg:21", messageId: 21 }),
		});
		const overText = (overOut.messages[3] as ToolResultMessage).content[0] as { type: "text"; text: string };
		expect(overText.text).toContain("recallBudgetExceeded=true");
		expect(overText.text).toContain("maxChars=400");
		expect(overText.text).not.toContain("maxChars=800");
	});
});
