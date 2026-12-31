import fs from "node:fs";
import path from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { openRuntime } from "../src/runtime/index.ts";
import { createSecretaryTools, SecretaryCoordinator } from "../src/secretary/index.ts";
import {
	createCalculateTool,
	createFilePatchTool,
	createFileReadTool,
	createFileWriteTool,
	describeFileWriteApproval,
} from "../src/tools/index.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { waitFor } from "./helpers/wait.ts";

function fakeModel() {
	return {
		id: "mock-progressive",
		name: "mock-progressive",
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

describe("progressive handoff recall hints, artifact deduplication, and approval outcomes", () => {
	it("gives exact single-page recallHint for 1201..4000 code points, recallPagePlan for >4000, zero overhead on short clean notices, and preserves emoji boundaries", async () => {
		const dir = makeTempDir("mb-prog-len-");
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "len.sqlite"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 6,
			maxChildConcurrentRuns: 6,
		});
		onTestFinished(() => runtime.close());

		const seen: Record<string, Record<string, any>> = {};
		const rawSeen: Record<string, string> = {};
		let secReqs = 0;
		let recallCalls = 0;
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
						const parsed = parseNotice(txt);
						const items = parsed.kind === "batch" ? parsed.raw.updates : [parsed.raw];
						for (const it of items) {
							seen[it.childSessionId] = it;
							rawSeen[it.childSessionId] = txt;
						}
						// Follow exact recallHint directly (no overview call, no outline call when mode="page").
						const med = items.find((it: any) => it.childSessionId === "w_1500");
						if (med) {
							return asst(
								[
									{
										type: "toolCall",
										id: `rc_${secReqs}`,
										name: "session_read",
										arguments: {
											sessionId: med.childSessionId,
											resultRef: med.outputRef,
											mode: "page",
											offset: 0,
											maxChars: 4000,
										},
									},
								],
								"toolUse",
							);
						}
						return asst([{ type: "text", text: "ok" }], "stop");
					}
					recallCalls++;
					const tr = JSON.parse(msgText(last as ToolResultMessage));
					expect(tr.hasMore).toBe(false);
					expect(tr.text).toContain("尾标-END-1500");
					return asst([{ type: "text", text: "got-full-page" }], "stop");
				},
			},
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_prog_len" });

		const runText = async (id: string, text: string, origin: number) => {
			const w = runtime.createSession({
				id,
				role: "worker",
				parentSessionId: sec.id,
				originMessageId: origin,
				originRunId: `u${origin}`,
				tools: [{ tool: createCalculateTool(), replay: "safe" }],
				streamFn: (_m, ctx) =>
					ctx.messages.some((m) => m.role === "toolResult")
						? asst([{ type: "text", text }], "stop")
						: asst(
								[{ type: "toolCall", id: "c1", name: "calculate", arguments: { expression: "2*5" } }],
								"toolUse",
							),
			});
			runtime.submit(w.id, id, { originMessageId: origin, originRunId: `u${origin}` });
			await runtime.waitForSessionIdle(w.id);
			coord.deliverPending(sec.id);
			await runtime.waitForSessionIdle(sec.id);
		};

		// Short clean: zero recallHint / recallPagePlan / approvalOutcomes overhead.
		await runText("w_short", "结果是 10。", 1);
		expect(seen.w_short!.directReviewAllowed).toBe(true);
		expect(seen.w_short!.recallHint).toBeUndefined();
		expect(seen.w_short!.recallPagePlan).toBeUndefined();
		expect(seen.w_short!.approvalOutcomes).toBeUndefined();

		// 1201 non-BMP emoji code points: still resultRequiresRecall=true, exact single-page hint!
		const emoji1201 = `${"😀".repeat(1200)}末`;
		await runText("w_emoji", emoji1201, 2);
		expect(seen.w_emoji!.resultRequiresRecall).toBe(true);
		expect(seen.w_emoji!.recallHint).toContain('mode="page", offset=0, maxChars=4000');
		expect(seen.w_emoji!.recallPagePlan).toBeUndefined();

		// 1500-char Chinese result: single direct page call returns 100% including tail (no overview, no outline).
		const med1500 = `${"中".repeat(1488)}尾标-END-1500`;
		const reqsBeforeMed = secReqs;
		await runText("w_1500", med1500, 3);
		expect(seen.w_1500!.reviewReasons).toEqual(["result_truncated"]);
		expect(seen.w_1500!.recallHint).toBe(
			`session_read(sessionId="w_1500", resultRef="${seen.w_1500!.outputRef}", mode="page", offset=0, maxChars=4000)`,
		);
		expect(secReqs - reqsBeforeMed).toBe(2);
		expect(recallCalls).toBe(1);

		// 4000 boundary -> still single page; 4001 boundary -> multi-page outline + tailOffset!
		await runText("w_4000", "甲".repeat(4000), 4);
		expect(seen.w_4000!.recallHint).toContain('mode="page", offset=0, maxChars=4000');
		expect(seen.w_4000!.recallPagePlan).toBeUndefined();

		await runText("w_4001", `${"乙".repeat(3995)}TAIL41`, 5);
		expect(seen.w_4001!.recallHint).toContain('mode="outline"');
		expect(seen.w_4001!.recallPagePlan).toEqual({ pageSize: 4000, pages: 2, tailOffset: 1 });

		// Super-long 9000 -> 3 pages, tailOffset=5000.
		await runText("w_9000", `${"丙".repeat(8994)}TAIL9K`, 6);
		expect(seen.w_9000!.recallPagePlan).toEqual({ pageSize: 4000, pages: 3, tailOffset: 5000 });

		// Mixed batch [short, med_1500]: short stays clean, med carries exact single-page recallHint.
		const wBatchShort = runtime.createSession({
			id: "wb_short",
			role: "worker",
			parentSessionId: sec.id,
			originMessageId: 7,
			originRunId: "u7",
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: (_m, ctx) =>
				ctx.messages.some((m) => m.role === "toolResult")
					? asst([{ type: "text", text: "短结论=10" }], "stop")
					: asst(
							[{ type: "toolCall", id: "cb1", name: "calculate", arguments: { expression: "2*5" } }],
							"toolUse",
						),
		});
		const wBatchMed = runtime.createSession({
			id: "wb_med",
			role: "worker",
			parentSessionId: sec.id,
			originMessageId: 7,
			originRunId: "u7",
			tools: [{ tool: createCalculateTool(), replay: "safe" }],
			streamFn: (_m, ctx) =>
				ctx.messages.some((m) => m.role === "toolResult")
					? asst([{ type: "text", text: "丁".repeat(1600) }], "stop")
					: asst(
							[{ type: "toolCall", id: "cb2", name: "calculate", arguments: { expression: "3*5" } }],
							"toolUse",
						),
		});
		runtime.submit(wBatchShort.id, "bs", { originMessageId: 7, originRunId: "u7" });
		runtime.submit(wBatchMed.id, "bm", { originMessageId: 7, originRunId: "u7" });
		await Promise.all([runtime.waitForSessionIdle(wBatchShort.id), runtime.waitForSessionIdle(wBatchMed.id)]);
		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		expect(seen.wb_short!.directReviewAllowed).toBe(true);
		expect(seen.wb_short!.recallHint).toBeUndefined();
		expect(seen.wb_med!.directReviewAllowed).toBe(false);
		expect(seen.wb_med!.recallHint).toContain('mode="page", offset=0, maxChars=4000');

		// Empty result: fails in Runtime -> no bogus recallHint pointing at an empty outputRef.
		await runText("w_empty", "", 8);
		expect(seen.w_empty!.directReviewAllowed).toBe(false);
		expect(seen.w_empty!.recallHint).toBeUndefined();
	});

	it("deduplicates approved-write artifacts, attaches compact approvalOutcomes, keeps directReviewAllowed=false, and surfaces deny/revoke/conflict outcomes cleanly", async () => {
		const dir = makeTempDir("mb-prog-write-");
		const outDir = makeTempDir("mb-prog-write-out-");
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "write.sqlite"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		const notices: Record<string, Record<string, any>> = {};
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: true, hasFileWrite: true, hasFilePatch: true, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
			secretaryBinding: {
				streamFn: (_m, ctx) => {
					const last = [...ctx.messages].reverse().find((m) => m.role === "user");
					if (last) {
						const p = parseNotice(msgText(last)).raw;
						notices[p.childSessionId] = p;
					}
					return asst([{ type: "text", text: "ok" }], "stop");
				},
			},
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_prog_w" });

		// 1. Approved write: NEVER directReviewAllowed, deduplicated fields, compact approvalOutcomes + exact recallHint!
		const wOk = runtime.createSession({
			id: "ww_ok",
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
			streamFn: (_m, ctx) =>
				ctx.messages.some((m) => m.role === "toolResult")
					? asst([{ type: "text", text: "已写入 summary.md。" }], "stop")
					: asst(
							[
								{
									type: "toolCall",
									id: "fw_ok",
									name: "file_write",
									arguments: { path: "summary.md", content: "# 摘要\n正文\n" },
								},
							],
							"toolUse",
						),
		});
		const rOk = runtime.submit(wOk.id, "write ok", { originMessageId: 10, originRunId: "u10" });
		await waitFor(() => runtime.getRun(wOk.id, rOk.runId)?.status === "waiting_approval", "ok pending");
		const askOk = runtime.getPendingRequests(wOk.id, false)[0]!;
		runtime.decideApproval(wOk.id, askOk.id, { approved: true });
		await runtime.waitForRun(wOk.id, rOk.runId);
		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);

		const nOk = notices.ww_ok!;
		expect(nOk.directReviewAllowed).toBe(false);
		expect(nOk.reviewRequired).toBe(true);
		expect(nOk.reviewReasons).toEqual(["has_side_effects", "has_artifacts", "has_approvals"]);
		expect(nOk.resultText).toBeUndefined();
		expect(nOk.deliveredArtifacts).toHaveLength(1);
		expect(nOk.deliveredArtifacts[0].runId).toBeUndefined();
		expect(nOk.deliveredArtifacts[0].version).toBeTruthy();
		expect(nOk.sideEffects).toBeUndefined();
		expect(nOk.approvalOutcomes).toEqual([
			{
				askId: askOk.id,
				status: "approved",
				outcomeStatus: "succeeded",
				toolName: "file_write",
				toolCallId: "fw_ok",
				ref: nOk.deliveredArtifacts[0].resultRef,
			},
		]);
		expect(nOk.toolReceipts[0].path).toBeUndefined();
		expect(nOk.toolReceipts[0].version).toBeUndefined();
		expect(nOk.toolReceipts[0].approvalId).toBeUndefined();
		expect(nOk.recallHint).toBe(
			`session_read(sessionId="ww_ok", resultRef="${nOk.outputRef}", mode="page", offset=0, maxChars=4000)`,
		);

		// Verify the exact recallHint ref & forceReread work cleanly on the write worker!
		const sr = createSecretaryTools({
			runtime,
			secretarySessionId: sec.id,
			workerSystemPrompt: "w",
			createWorkerBinding: () => ({ tools: [] }),
		}).find((t) => t.tool.name === "session_read")!;
		const recalled = JSON.parse(
			(
				(
					await sr.tool.execute("r_w", {
						sessionId: wOk.id,
						resultRef: nOk.outputRef,
						mode: "page",
						offset: 0,
						maxChars: 4000,
						forceReread: true,
					})
				).content[0] as { text: string }
			).text,
		);
		expect(recalled.ok).toBe(true);
		expect(recalled.text).toBe("已写入 summary.md。");

		// 2. Denied write: surfaces status=denied & decisionNote, zero artifacts.
		const wDeny = runtime.createSession({
			id: "ww_deny",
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
			streamFn: (_m, ctx) =>
				ctx.messages.some((m) => m.role === "toolResult")
					? asst([{ type: "text", text: "用户已拒绝写入。" }], "stop")
					: asst(
							[{ type: "toolCall", id: "fw_d", name: "file_write", arguments: { path: "no.md", content: "x" } }],
							"toolUse",
						),
		});
		const rDeny = runtime.submit(wDeny.id, "write deny", { originMessageId: 11, originRunId: "u11" });
		await waitFor(() => runtime.getRun(wDeny.id, rDeny.runId)?.status === "waiting_approval", "deny pending");
		const askDeny = runtime.getPendingRequests(wDeny.id, false)[0]!;
		const syntheticSecretPath = "C:\\Users\\synthetic-alice\\private\\vault.txt";
		const trickyNote = `x${"🔒".repeat(60)} ${syntheticSecretPath}`;
		runtime.decideApproval(wDeny.id, askDeny.id, { approved: false, note: trickyNote });
		await runtime.waitForRun(wDeny.id, rDeny.runId);
		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		expect(notices.ww_deny!.directReviewAllowed).toBe(false);
		expect(notices.ww_deny!.deliveredArtifacts).toBeUndefined();
		expect(notices.ww_deny!.approvalOutcomes[0]).toMatchObject({
			askId: askDeny.id,
			status: "denied",
			outcomeStatus: "denied",
			hasDecisionNote: true,
		});
		expect(notices.ww_deny!.approvalOutcomes[0].decisionNote).toBeUndefined();
		const denyNoticeRaw = JSON.stringify(notices.ww_deny!);
		expect(denyNoticeRaw).not.toContain("synthetic-alice");
		expect(denyNoticeRaw).not.toContain("vault.txt");
		expect(denyNoticeRaw).not.toContain("🔒");
		// Zero lone UTF-16 surrogates in the outbound notice payload.
		expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(denyNoticeRaw)).toBe(false);
		// Persisted approval record remains intact for authorized viewing via runtime / session_read.
		expect(runtime.getPendingRequests(wDeny.id, true).find((p) => p.id === askDeny.id)?.decisionNote).toBeDefined();

		// 3. Revoked write: surfaces status=revoked, zero artifacts.
		const wRev = runtime.createSession({
			id: "ww_rev",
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
			streamFn: (_m, ctx) =>
				ctx.messages.some((m) => m.role === "toolResult")
					? asst([{ type: "text", text: "审批已撤销。" }], "stop")
					: asst(
							[{ type: "toolCall", id: "fw_r", name: "file_write", arguments: { path: "rv.md", content: "x" } }],
							"toolUse",
						),
		});
		const rRev = runtime.submit(wRev.id, "write rev", { originMessageId: 12, originRunId: "u12" });
		await waitFor(() => runtime.getRun(wRev.id, rRev.runId)?.status === "waiting_approval", "rev pending");
		const askRev = runtime.getPendingRequests(wRev.id, false)[0]!;
		runtime.revokeApproval(wRev.id, askRev.id, "用户撤权");
		await runtime.waitForRun(wRev.id, rRev.runId);
		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		expect(notices.ww_rev!.directReviewAllowed).toBe(false);
		expect(notices.ww_rev!.approvalOutcomes[0]).toMatchObject({
			askId: askRev.id,
			status: "revoked",
			outcomeStatus: "revoked",
			hasDecisionNote: true,
		});
		expect(notices.ww_rev!.approvalOutcomes[0].decisionNote).toBeUndefined();

		// 4. Patch resource conflict after approval: surfaces APPROVAL_RESOURCE_CHANGED directly in notice!
		const targetPath = path.join(outDir, "summary.md");
		const readTool = createFileReadTool({ allowedRoots: [outDir] });
		const patchTool = createFilePatchTool({ allowedWriteRoots: [outDir] });
		let patchVersion = "";
		const wConflict = runtime.createSession({
			id: "ww_conf",
			role: "worker",
			parentSessionId: sec.id,
			tools: [
				{ tool: readTool, replay: "safe" },
				{
					tool: patchTool,
					replay: "never",
					requiresApproval: true,
					describeApproval: () => "Approve file_patch summary.md",
					getResourceVersion: (args) => {
						const target = (args as { path?: string }).path;
						return target ? `ver:${fs.statSync(path.join(outDir, target)).size}` : undefined;
					},
				},
			],
			streamFn: (_m, ctx) => {
				const outs = ctx.messages.filter((m) => m.role === "toolResult") as ToolResultMessage[];
				if (outs.length === 0) {
					return asst(
						[{ type: "toolCall", id: "fr1", name: "file_read", arguments: { path: "summary.md" } }],
						"toolUse",
					);
				}
				if (outs.length === 1) {
					const m = /version=([a-f0-9]+)/.exec(msgText(outs[0]));
					patchVersion = m?.[1] ?? "";
					return asst(
						[
							{
								type: "toolCall",
								id: "fp1",
								name: "file_patch",
								arguments: {
									path: "summary.md",
									expectedVersion: patchVersion,
									patch: "*** Begin Patch\n*** Update File: summary.md\n@@\n 正文\n+新增\n*** End Patch",
								},
							},
						],
						"toolUse",
					);
				}
				return asst([{ type: "text", text: "补丁因外部变更被阻断。" }], "stop");
			},
		});
		const rConf = runtime.submit(wConflict.id, "patch conflict", { originMessageId: 13, originRunId: "u13" });
		await waitFor(() => runtime.getRun(wConflict.id, rConf.runId)?.status === "waiting_approval", "conflict pending");
		const askConf = runtime.getPendingRequests(wConflict.id, false)[0]!;
		fs.appendFileSync(targetPath, "外部修改\n", "utf8");
		runtime.decideApproval(wConflict.id, askConf.id, { approved: true });
		await runtime.waitForRun(wConflict.id, rConf.runId);
		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		expect(notices.ww_conf!.directReviewAllowed).toBe(false);
		expect(notices.ww_conf!.deliveredArtifacts).toBeUndefined();
		expect(notices.ww_conf!.approvalOutcomes[0]).toMatchObject({
			askId: askConf.id,
			status: "approved",
			outcomeStatus: "blocked_before_execution",
			resultCode: "APPROVAL_RESOURCE_CHANGED",
		});
	});
});
