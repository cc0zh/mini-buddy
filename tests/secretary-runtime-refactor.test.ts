import fs from "node:fs";
import path from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "../src/engine/index.ts";
import { openSecretaryHost } from "../src/host/secretary-host.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";
import { buildSecretarySchedulePromptBlock } from "../src/secretary/prompts.ts";
import { createFileWriteTool, describeFileWriteApproval } from "../src/tools/index.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { waitFor } from "./helpers/wait.ts";

function fakeModel(): Model<"openai-responses"> {
	return {
		id: "mock-model",
		name: "mock-model",
		api: "openai-responses",
		provider: "mock",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	};
}

function asst(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 50,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 60,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function streamMsg(msg: AssistantMessage): ReturnType<StreamFn> {
	const s = createAssistantMessageEventStream();
	queueMicrotask(() => {
		s.push({ type: "start", partial: msg });
		s.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
		s.end(msg);
	});
	return s;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0)) {
		await fn();
	}
});

describe("Secretary & Runtime bounded efficiency/correctness refactor", () => {
	it("#3 allows session_send(next_run, supersedes) to revoke an owned waiting_approval cleanly without touching wrong/question/irreversible requests", async () => {
		const dir = makeTempDir("mb-ref-sup-");
		const dbPath = path.join(dir, "rt.sqlite");
		const outDir = path.join(dir, "out");
		fs.mkdirSync(outDir, { recursive: true });

		let secStep = 0;
		let sendResultText = "";
		let ordinaryResultText = "";
		let wrongWorkerResultText = "";
		let targetWorkerId = "";
		let targetRunId = "";
		let otherWorkerId = "";
		let otherRunId = "";

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultAuthSource: "mock",
			streamFn: () => streamMsg(asst([{ type: "text", text: "ok" }])),
		});
		cleanups.push(() => runtime.close());

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
			createWorkerBinding: () => ({
				model: fakeModel(),
				authSource: "mock",
				tools: [
					{
						tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
						replay: "never",
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
				streamFn: (_m, ctx) => {
					const hasResult = ctx.messages.some((m) => m.role === "toolResult");
					if (hasResult) return streamMsg(asst([{ type: "text", text: "done" }]));
					const prompt = JSON.stringify(ctx.messages.at(-1));
					const fname = prompt.includes("v2") ? "v2.md" : "v1.md";
					return streamMsg(
						asst([
							{
								type: "toolCall",
								id: `fw_${fname}`,
								name: "file_write",
								arguments: { path: fname, content: fname },
							},
						]),
					);
				},
			}),
			secretaryBinding: {
				model: fakeModel(),
				authSource: "mock",
				streamFn: (_m, ctx) => {
					secStep++;
					if (secStep === 1) {
						// Ordinary append without supersedes MUST stay blocked_waiting.
						return streamMsg(
							asst([
								{
									type: "toolCall",
									id: "ss_ord",
									name: "session_send",
									arguments: { sessionId: targetWorkerId, message: "append without supersedes" },
								},
							]),
						);
					}
					if (secStep === 2) {
						ordinaryResultText = JSON.stringify(ctx.messages.at(-1));
						// Wrong runId in supersedes MUST fail closed and leave targetWorkerId approval pending.
						return streamMsg(
							asst([
								{
									type: "toolCall",
									id: "ss_wrong",
									name: "session_send",
									arguments: {
										sessionId: targetWorkerId,
										message: "wrong supersede",
										supersedes: [{ sessionId: otherWorkerId, runId: otherRunId }],
									},
								},
							]),
						);
					}
					if (secStep === 3) {
						wrongWorkerResultText = JSON.stringify(ctx.messages.at(-1));
						// Explicit valid supersedes pointing to the exact waiting_approval run MUST revoke old approval and start v2.
						return streamMsg(
							asst([
								{
									type: "toolCall",
									id: "ss_sup",
									name: "session_send",
									arguments: {
										sessionId: targetWorkerId,
										message: "revise to v2",
										supersedes: [{ sessionId: targetWorkerId, runId: targetRunId }],
									},
								},
							]),
						);
					}
					sendResultText = JSON.stringify(ctx.messages.at(-1));
					return streamMsg(asst([{ type: "text", text: "revised" }]));
				},
			},
		});

		const sec = coord.ensureSecretarySession({ id: "sec_sup" });
		const w1 = runtime.createSession({
			id: "w_sup_1",
			role: "worker",
			parentSessionId: sec.id,
			model: fakeModel(),
			authSource: "mock",
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never",
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
			streamFn: (_m, ctx) => {
				if (ctx.messages.some((m) => m.role === "toolResult")) {
					return streamMsg(asst([{ type: "text", text: "worker done" }]));
				}
				const prompt = JSON.stringify(ctx.messages.at(-1));
				const fname = prompt.includes("v2") ? "v2.md" : "v1.md";
				return streamMsg(
					asst([
						{
							type: "toolCall",
							id: `fw_${fname}`,
							name: "file_write",
							arguments: { path: fname, content: fname },
						},
					]),
				);
			},
		});
		const w2 = runtime.createSession({
			id: "w_sup_2",
			role: "worker",
			parentSessionId: sec.id,
			model: fakeModel(),
			authSource: "mock",
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never",
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
			streamFn: () =>
				streamMsg(
					asst([
						{
							type: "toolCall",
							id: "fw_other",
							name: "file_write",
							arguments: { path: "other.md", content: "other" },
						},
					]),
				),
		});
		targetWorkerId = w1.id;
		otherWorkerId = w2.id;
		const sub1 = runtime.submit(w1.id, "write v1");
		const sub2 = runtime.submit(w2.id, "write other");
		targetRunId = sub1.runId;
		otherRunId = sub2.runId;

		await waitFor(() => runtime.getPendingRequests(w1.id, false).length === 1, "w1 pending approval");
		await waitFor(() => runtime.getPendingRequests(w2.id, false).length === 1, "w2 pending approval");
		const oldAskW1 = runtime.getPendingRequests(w1.id, false)[0]!;
		const oldAskW2 = runtime.getPendingRequests(w2.id, false)[0]!;

		const secRun = coord.sendUserMessage(sec.id, "change w1 to v2");
		await runtime.waitForRun(sec.id, secRun.runId);

		expect(ordinaryResultText).toContain("blocked_waiting");
		expect(wrongWorkerResultText).toContain("blocked_waiting");
		expect(sendResultText).toContain('"ok":true');
		// w1's old approval MUST be revoked; w2's unrelated approval MUST stay pending!
		expect(runtime.getPendingRequests(w1.id, true).find((p) => p.id === oldAskW1.id)?.status).toBe("revoked");
		expect(runtime.getPendingRequests(w2.id, true).find((p) => p.id === oldAskW2.id)?.status).toBe("pending");
		expect(runtime.getRun(w1.id, targetRunId)?.status).toBe("failed");
		expect(fs.existsSync(path.join(outDir, "v1.md"))).toBe(false);
	});

	it("#1 terminates pure async dispatch in 1 LLM call when endTurn=true and keeps 2 calls on partial failure, mixed batch, or default", async () => {
		const dir = makeTempDir("mb-ref-disp-");
		const dbPath = path.join(dir, "rt.sqlite");

		let mode: "no_text" | "with_text" | "parallel_ok" | "parallel_one_fail" | "mixed" | "default_no_flag" = "no_text";
		let calls = 0;
		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultAuthSource: "mock",
			streamFn: () => streamMsg(asst([{ type: "text", text: "worker ok" }])),
		});
		cleanups.push(() => runtime.close());

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({
				model: fakeModel(),
				authSource: "mock",
				tools: [],
				streamFn: () => streamMsg(asst([{ type: "text", text: "worker done" }])),
			}),
			secretaryBinding: {
				model: fakeModel(),
				authSource: "mock",
				streamFn: () => {
					calls++;
					if (calls === 1) {
						if (mode === "no_text") {
							return streamMsg(
								asst([
									{
										type: "toolCall",
										id: "sc_1",
										name: "session_create",
										arguments: { task: "t1", endTurn: true },
									},
								]),
							);
						}
						if (mode === "with_text") {
							return streamMsg(
								asst([
									{ type: "text", text: "已派后台查证，完成后汇报。" },
									{
										type: "toolCall",
										id: "sc_2",
										name: "session_create",
										arguments: { task: "t2", endTurn: true },
									},
								]),
							);
						}
						if (mode === "parallel_ok") {
							return streamMsg(
								asst([
									{
										type: "toolCall",
										id: "sc_p1",
										name: "session_create",
										arguments: { task: "p1", endTurn: true },
									},
									{
										type: "toolCall",
										id: "sc_p2",
										name: "session_create",
										arguments: { task: "p2", endTurn: true },
									},
								]),
							);
						}
						if (mode === "parallel_one_fail") {
							return streamMsg(
								asst([
									{
										type: "toolCall",
										id: "sc_f1",
										name: "session_create",
										arguments: { task: "ok", endTurn: true },
									},
									{
										type: "toolCall",
										id: "sc_f2",
										name: "session_create",
										arguments: {
											task: "bad",
											dependsOn: [{ sessionId: "nonexistent", runId: "r0" }],
											endTurn: true,
										},
									},
								]),
							);
						}
						if (mode === "mixed") {
							return streamMsg(
								asst([
									{
										type: "toolCall",
										id: "sc_m1",
										name: "session_create",
										arguments: { task: "m1", endTurn: true },
									},
									{ type: "toolCall", id: "sl_m1", name: "session_list", arguments: {} },
								]),
							);
						}
						return streamMsg(
							asst([{ type: "toolCall", id: "sc_d1", name: "session_create", arguments: { task: "d1" } }]),
						);
					}
					return streamMsg(asst([{ type: "text", text: "second llm ack" }]));
				},
			},
		});

		const sec = coord.ensureSecretarySession({ id: "sec_disp" });
		const runCase = async (m: typeof mode) => {
			mode = m;
			calls = 0;
			const sub = coord.sendUserMessage(sec.id, `case ${m}`);
			await runtime.waitForRun(sec.id, sub.runId);
			const r = runtime.getRun(sec.id, sub.runId)!;
			return { calls, run: r };
		};

		const cNoText = await runCase("no_text");
		expect(cNoText.calls).toBe(1);
		expect(cNoText.run.status).toBe("completed");
		expect(cNoText.run.resultText).toContain("尚未交付");

		const cWithText = await runCase("with_text");
		expect(cWithText.calls).toBe(1);
		expect(cWithText.run.resultText).toBe("已派后台查证，完成后汇报。");

		const cParOk = await runCase("parallel_ok");
		expect(cParOk.calls).toBe(1);

		const cParFail = await runCase("parallel_one_fail");
		expect(cParFail.calls).toBe(2);

		const cMixed = await runCase("mixed");
		expect(cMixed.calls).toBe(2);

		const cDefault = await runCase("default_no_flag");
		expect(cDefault.calls).toBe(2);
	});

	it("#2 delivers waiting_approval directly to host consumer without waking Secretary and falls back safely when unhandled", async () => {
		const dir = makeTempDir("mb-ref-appr-");
		const dbPath = path.join(dir, "rt.sqlite");
		const outDir = path.join(dir, "out");
		fs.mkdirSync(outDir, { recursive: true });

		let allowDirect = true;
		const directReceived: Array<{ askId: string; childSessionId: string; toolName: string }> = [];
		let secWakeups = 0;

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultAuthSource: "mock",
			streamFn: () => streamMsg(asst([{ type: "text", text: "ok" }])),
		});
		cleanups.push(() => runtime.close());

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
			createWorkerBinding: () => ({ model: fakeModel(), authSource: "mock", tools: [] }),
			secretaryBinding: {
				model: fakeModel(),
				authSource: "mock",
				streamFn: () => {
					secWakeups++;
					return streamMsg(asst([{ type: "text", text: "secretary saw approval" }]));
				},
			},
			onDirectApproval: (ev) => {
				if (!allowDirect) return false;
				directReceived.push({ askId: ev.askId, childSessionId: ev.childSessionId, toolName: ev.toolName });
				return true;
			},
		});
		const sec = coord.ensureSecretarySession({ id: "sec_appr" });
		const w = runtime.createSession({
			id: "w_appr",
			role: "worker",
			parentSessionId: sec.id,
			model: fakeModel(),
			authSource: "mock",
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
					? streamMsg(asst([{ type: "text", text: "written" }]))
					: streamMsg(
							asst([
								{
									type: "toolCall",
									id: "fw_direct",
									name: "file_write",
									arguments: { path: "d.md", content: "direct" },
								},
							]),
						),
		});
		const sub = runtime.submit(w.id, "write d.md");
		await waitFor(() => runtime.getPendingRequests(w.id, false).length === 1, "pending approval");
		// 1. If host consumer returns false (fallback), Secretary MUST be woken up (and NOT marked direct-delivered).
		allowDirect = false;
		const dFallback = coord.deliverPending(sec.id);
		expect(dFallback.delivered).toHaveLength(1);
		expect(directReceived).toHaveLength(0);
		await runtime.waitForSessionIdle(sec.id);
		expect(secWakeups).toBe(1);
		runtime.decideApproval(w.id, runtime.getPendingRequests(w.id, false)[0]!.id, { approved: true });
		await runtime.waitForRun(w.id, sub.runId);
		expect(fs.readFileSync(path.join(outDir, "d.md"), "utf8")).toBe("direct");

		// 2. When host consumer returns true, skip Secretary wake-up and durably dedupe same askId.
		allowDirect = true;
		secWakeups = 0;
		const w2 = runtime.createSession({
			id: "w_appr_2",
			role: "worker",
			parentSessionId: sec.id,
			model: fakeModel(),
			authSource: "mock",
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
					? streamMsg(asst([{ type: "text", text: "written 2" }]))
					: streamMsg(
							asst([
								{
									type: "toolCall",
									id: "fw_direct_2",
									name: "file_write",
									arguments: { path: "d2.md", content: "direct2" },
								},
							]),
						),
		});
		const sub2 = runtime.submit(w2.id, "write d2.md");
		await waitFor(() => runtime.getPendingRequests(w2.id, false).length === 1, "pending approval 2");
		const d1 = coord.deliverPending(sec.id);
		expect(d1.delivered.filter((x) => x.eventType === "run.waiting_approval")).toHaveLength(0);
		expect(directReceived).toHaveLength(1);
		expect(secWakeups).toBe(0);
		const dDup = coord.deliverPending(sec.id);
		expect(dDup.directApprovals ?? []).toHaveLength(0);
		expect(directReceived).toHaveLength(1);
		runtime.decideApproval(w2.id, directReceived[0]!.askId, { approved: true });
		await runtime.waitForRun(w2.id, sub2.runId);
		expect(fs.readFileSync(path.join(outDir, "d2.md"), "utf8")).toBe("direct2");
	});

	it("keeps waiting_input questions intact under supersedes, blocks irreversible intent/unknown executions, and handles restart idempotently", async () => {
		const dir = makeTempDir("mb-ref-edges-");
		const dbPath = path.join(dir, "rt.sqlite");
		const outDir = path.join(dir, "out");
		fs.mkdirSync(outDir, { recursive: true });

		let secMode: "question" | "unknown_exec" = "question";
		let lastToolOut = "";
		let targetW = "";
		let targetR = "";

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultAuthSource: "mock",
			streamFn: () => streamMsg(asst([{ type: "text", text: "ok" }])),
		});

		let closed = false;
		const closeOnce = async () => {
			if (!closed) {
				closed = true;
				await runtime.close();
			}
		};
		cleanups.push(closeOnce);

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
			createWorkerBinding: () => ({ model: fakeModel(), authSource: "mock", tools: [] }),
			secretaryBinding: {
				model: fakeModel(),
				authSource: "mock",
				streamFn: (_m, ctx) => {
					if (ctx.messages.some((m) => m.role === "toolResult" && m.toolCallId === `ss_${secMode}`)) {
						lastToolOut = JSON.stringify(ctx.messages.at(-1));
						return streamMsg(asst([{ type: "text", text: "handled" }]));
					}
					return streamMsg(
						asst([
							{
								type: "toolCall",
								id: `ss_${secMode}`,
								name: "session_send",
								arguments: {
									sessionId: targetW,
									message: "try supersede",
									supersedes: [{ sessionId: targetW, runId: targetR }],
								},
							},
						]),
					);
				},
			},
		});
		const sec = coord.ensureSecretarySession({ id: "sec_edges" });

		// 1. waiting_input (business question) MUST stay blocked_waiting even with explicit supersedes.
		const wQ = runtime.createSession({
			id: "w_q",
			role: "worker",
			parentSessionId: sec.id,
			model: fakeModel(),
			authSource: "mock",
			tools: [],
			streamFn: () =>
				streamMsg(
					asst([{ type: "toolCall", id: "aq1", name: "ask_user", arguments: { question: "which format?" } }]),
				),
		});
		const rQ = runtime.submit(wQ.id, "ask question");
		await waitFor(() => runtime.getPendingRequests(wQ.id, false).length === 1, "question pending");
		targetW = wQ.id;
		targetR = rQ.runId;
		secMode = "question";
		const sq = coord.sendUserMessage(sec.id, "replace question run");
		await runtime.waitForRun(sec.id, sq.runId);
		expect(lastToolOut).toContain("blocked_waiting");
		expect(runtime.getPendingRequests(wQ.id, false)[0]?.kind).toBe("question");

		// 2. waiting_approval with already-recorded `unknown` execution MUST return blocked_irreversible (never revoke/replay).
		const wU = runtime.createSession({
			id: "w_unk",
			role: "worker",
			parentSessionId: sec.id,
			model: fakeModel(),
			authSource: "mock",
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never",
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
			streamFn: () =>
				streamMsg(
					asst([
						{
							type: "toolCall",
							id: "fw_unk",
							name: "file_write",
							arguments: { path: "u.md", content: "u" },
						},
					]),
				),
		});
		const rU = runtime.submit(wU.id, "write u.md");
		await waitFor(() => runtime.getPendingRequests(wU.id, false).length === 1, "approval pending");
		const askU = runtime.getPendingRequests(wU.id, false)[0]!;
		runtime
			.getDatabase()
			.prepare(
				"INSERT INTO tool_executions (id, session_id, run_id, tool_call_id, tool_name, args_hash, replay_policy, retry_allowed, status, is_error, attempt, created_at, updated_at) VALUES (?, ?, ?, ?, 'file_write', 'h1', 'never', 0, 'unknown', 0, 1, 1, 1)",
			)
			.run("tex_u", wU.id, rU.runId, askU.toolCallId);
		targetW = wU.id;
		targetR = rU.runId;
		secMode = "unknown_exec";
		lastToolOut = "";
		const su = coord.sendUserMessage(sec.id, "replace unknown run");
		await runtime.waitForRun(sec.id, su.runId);
		expect(lastToolOut).toContain("blocked_irreversible");
		expect(lastToolOut).toContain("APPROVAL_EXECUTION_STARTED");
		expect(runtime.getToolExecution(rU.runId, askU.toolCallId)?.status).toBe("unknown");
		expect(fs.existsSync(path.join(outDir, "u.md"))).toBe(false);

		// 3. Reopen: unknown stays unknown, pending approval re-notifies host direct consumer with 0 Secretary wake-ups.
		await closeOnce();
		const directAfterRestart: string[] = [];
		let secAfterRestart = 0;
		const reopened = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultAuthSource: "mock",
			streamFn: () => {
				secAfterRestart++;
				return streamMsg(asst([{ type: "text", text: "unexpected wakeup" }]));
			},
		});
		try {
			const coord2 = new SecretaryCoordinator({
				runtime: reopened.runtime,
				capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
				createWorkerBinding: () => ({ model: fakeModel(), authSource: "mock", tools: [] }),
				onDirectApproval: (ev) => {
					directAfterRestart.push(ev.askId);
					return true;
				},
			});
			const d = coord2.deliverPending(sec.id);
			expect(reopened.runtime.getToolExecution(rU.runId, askU.toolCallId)?.status).toBe("unknown");
			expect(d.delivered.filter((x) => x.eventType === "run.waiting_approval")).toHaveLength(0);
			expect(directAfterRestart).toContain(askU.id);
			expect(secAfterRestart).toBe(0);
		} finally {
			await reopened.runtime.close();
		}
	});

	it("isolates throwing onDirectApproval, dedupes confirmed direct approvals across rescan/restart, and blocks supersedes over unknown/intent even when pending is empty", async () => {
		const dir = makeTempDir("mb-ref-r3-");
		const dbPath = path.join(dir, "rt.sqlite");
		const outDir = path.join(dir, "out");
		fs.mkdirSync(outDir, { recursive: true });

		let shouldThrow = true;
		let directCalls = 0;
		let secCalls = 0;

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultAuthSource: "mock",
			streamFn: () => streamMsg(asst([{ type: "text", text: "ok" }])),
		});
		let closed = false;
		const closeOnce = async () => {
			if (!closed) {
				closed = true;
				await runtime.close();
			}
		};
		cleanups.push(closeOnce);

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
			createWorkerBinding: () => ({ model: fakeModel(), authSource: "mock", tools: [] }),
			secretaryBinding: {
				model: fakeModel(),
				authSource: "mock",
				streamFn: () => {
					secCalls++;
					return streamMsg(asst([{ type: "text", text: "sec fallback ok" }]));
				},
			},
			onDirectApproval: () => {
				directCalls++;
				if (shouldThrow) throw new Error("boom in direct approval UI");
				return true;
			},
		});
		const sec = coord.ensureSecretarySession({ id: "sec_r3" });

		// Worker A enters waiting_approval; Worker B completes normally.
		const wA = runtime.createSession({
			id: "w_r3_a",
			role: "worker",
			parentSessionId: sec.id,
			model: fakeModel(),
			authSource: "mock",
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never",
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
			streamFn: () =>
				streamMsg(
					asst([
						{
							type: "toolCall",
							id: "fw_r3_a",
							name: "file_write",
							arguments: { path: "a.md", content: "a" },
						},
					]),
				),
		});
		const wB = runtime.createSession({
			id: "w_r3_b",
			role: "worker",
			parentSessionId: sec.id,
			model: fakeModel(),
			authSource: "mock",
			tools: [],
			streamFn: () => streamMsg(asst([{ type: "text", text: "sibling done" }])),
		});
		runtime.submit(wA.id, "write a.md");
		const rB = runtime.submit(wB.id, "sibling task");
		await waitFor(() => runtime.getPendingRequests(wA.id, false).length === 1, "wA waiting_approval");
		await runtime.waitForRun(wB.id, rB.runId);

		// 1. Throwing onDirectApproval MUST NOT throw out of deliverPending; MUST fall back for wA AND deliver unrelated wB!
		const dThrow = coord.deliverPending(sec.id);
		expect(dThrow.delivered.some((d) => d.childSessionId === wA.id && d.eventType === "run.waiting_approval")).toBe(
			true,
		);
		expect(dThrow.delivered.some((d) => d.childSessionId === wB.id && d.eventType === "run.completed")).toBe(true);
		await runtime.waitForSessionIdle(sec.id);
		expect(secCalls).toBeGreaterThanOrEqual(1);

		// 2. Now succeed on a fresh pending approval -> rescan AND restart MUST NOT re-invoke onDirectApproval for same askId.
		const wC = runtime.createSession({
			id: "w_r3_c",
			role: "worker",
			parentSessionId: sec.id,
			model: fakeModel(),
			authSource: "mock",
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never",
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
			streamFn: () =>
				streamMsg(
					asst([
						{
							type: "toolCall",
							id: "fw_r3_c",
							name: "file_write",
							arguments: { path: "c.md", content: "c" },
						},
					]),
				),
		});
		runtime.submit(wC.id, "write c.md");
		await waitFor(() => runtime.getPendingRequests(wC.id, false).length === 1, "wC waiting_approval");
		const askC = runtime.getPendingRequests(wC.id, false)[0]!;
		shouldThrow = false;
		directCalls = 0;
		const dOk1 = coord.deliverPending(sec.id);
		expect(dOk1.directApprovals?.some((x) => x.askId === askC.id)).toBe(true);
		expect(directCalls).toBe(1);
		// Re-scan in same process -> must NOT re-invoke onDirectApproval.
		const dOk2 = coord.deliverPending(sec.id);
		expect(dOk2.directApprovals ?? []).toHaveLength(0);
		expect(directCalls).toBe(1);

		// Seed an `unknown` execution with ZERO pending requests (simulates post-crash consumed approval).
		const db = runtime.getDatabase();
		db.prepare(
			"INSERT INTO runs (id, session_id, epoch, status, prompt_text, turns_used, tool_calls_used, max_turns, max_tool_calls, cancel_requested, input_kind, created_at, updated_at) VALUES (?, ?, 1, 'interrupted', 'crashed write', 1, 1, 5, 10, 0, 'user', 1, 1)",
		).run("r_unk_nopend", wC.id);
		db.prepare(
			"INSERT INTO tool_executions (id, session_id, run_id, tool_call_id, tool_name, args_hash, replay_policy, retry_allowed, status, is_error, attempt, created_at, updated_at) VALUES (?, ?, ?, 'tc_unk_np', 'file_write', 'h2', 'never', 0, 'unknown', 0, 1, 1, 1)",
		).run("tex_unk_np", wC.id, "r_unk_nopend");

		await closeOnce();

		// Reopen: (a) askC MUST still be pending & queryable, yet NOT re-delivered to onDirectApproval;
		// (b) session_send(supersedes) AND session_create(supersedes) AND runtime.submit(supersedes) over r_unk_nopend MUST be blocked!
		let restartDirectCalls = 0;
		const reopened = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultAuthSource: "mock",
			streamFn: () => streamMsg(asst([{ type: "text", text: "ok" }])),
		});
		try {
			const coord2 = new SecretaryCoordinator({
				runtime: reopened.runtime,
				capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
				createWorkerBinding: () => ({ model: fakeModel(), authSource: "mock", tools: [] }),
				onDirectApproval: () => {
					restartDirectCalls++;
					return true;
				},
			});
			coord2.deliverPending(sec.id);
			expect(reopened.runtime.getPendingRequests(wC.id, false).some((p) => p.id === askC.id)).toBe(true);
			expect(restartDirectCalls).toBe(0);

			// Direct Runtime.submit(supersedes) over unknown execution with ZERO pending MUST reject!
			expect(() =>
				reopened.runtime.submit(wC.id, "mask unknown", {
					supersedes: [{ sessionId: wC.id, runId: "r_unk_nopend" }],
				}),
			).toThrow(/APPROVAL_EXECUTION_STARTED|unknown/);
			expect(reopened.runtime.getToolExecution("r_unk_nopend", "tc_unk_np")?.status).toBe("unknown");

			// Positive control: completed read/write run revised via supersedes MUST still succeed (preserving completed fact).
			const rDone = reopened.runtime.submit(wB.id, "done task v1");
			await reopened.runtime.waitForRun(wB.id, rDone.runId);
			const rRev = reopened.runtime.submit(wB.id, "revise to v2", {
				supersedes: [{ sessionId: wB.id, runId: rDone.runId }],
			});
			expect(rRev.runId).toBeTruthy();
		} finally {
			await reopened.runtime.close();
		}
	});

	it("shares opts.now between Runtime and Scheduler in openSecretaryHost and updates schedule prompt wording", async () => {
		const dir = makeTempDir("mb-host-clock-");
		const dbPath = path.join(dir, "host.sqlite");
		const fixedNow = Date.parse("2027-06-15T08:30:00.000Z");
		const block = buildSecretarySchedulePromptBlock();
		expect(block).toContain("[EVENT_TIME]");
		expect(block).toContain("schedule_list(includeSchedules=false)");
		expect(block).toContain("afterMs");
		expect(block).not.toContain("[CURRENT_TIME_VIEW");

		const handle = await openSecretaryHost({
			dbPath,
			sessionId: "sec_clock",
			modelBundle: {
				models: {} as any,
				model: fakeModel(),
				authSource: "mock",
			},
			allowDirs: [],
			allowWriteDirs: [],
			now: () => fixedNow,
		});
		try {
			expect(handle.scheduler.getNow()).toBe(fixedNow);
			const sub = handle.runtime.submit(handle.secretary.id, "hello clock");
			expect(handle.runtime.getRun(handle.secretary.id, sub.runId)?.createdAt).toBe(fixedNow);
		} finally {
			await handle.close();
		}
	});
});
