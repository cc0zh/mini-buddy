import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createCustomOpenAIProvider,
	createModelRegistry,
	SAFE_CONTEXT_OVERFLOW_ERRORS,
	selectConfiguredModel,
} from "../src/model/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";
import { createFileWriteTool, describeFileWriteApproval } from "../src/tools/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mb-m4-trunc-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function sse(res: http.ServerResponse, event: string, data: Record<string, unknown>): void {
	res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendCompletedText(res: http.ServerResponse, text: string, respId: string, inputTokens = 120) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	sse(res, "response.output_item.added", {
		type: "response.output_item.added",
		output_index: 0,
		item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] },
	});
	sse(res, "response.output_text.delta", {
		type: "response.output_text.delta",
		item_id: "msg_1",
		output_index: 0,
		content_index: 0,
		delta: text,
	});
	sse(res, "response.output_item.done", {
		type: "response.output_item.done",
		output_index: 0,
		item: {
			id: "msg_1",
			type: "message",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text, annotations: [] }],
		},
	});
	sse(res, "response.completed", {
		type: "response.completed",
		response: {
			id: respId,
			status: "completed",
			usage: { input_tokens: inputTokens, output_tokens: 40, total_tokens: inputTokens + 40 },
		},
	});
	res.end();
}

function sendIncompleteText(res: http.ServerResponse, text: string, respId: string, inputTokens = 120) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	sse(res, "response.output_item.added", {
		type: "response.output_item.added",
		output_index: 0,
		item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] },
	});
	if (text.length > 0) {
		sse(res, "response.output_text.delta", {
			type: "response.output_text.delta",
			item_id: "msg_1",
			output_index: 0,
			content_index: 0,
			delta: text,
		});
	}
	sse(res, "response.output_item.done", {
		type: "response.output_item.done",
		output_index: 0,
		item: {
			id: "msg_1",
			type: "message",
			role: "assistant",
			status: "incomplete",
			content: text.length > 0 ? [{ type: "output_text", text, annotations: [] }] : [],
		},
	});
	sse(res, "response.incomplete", {
		type: "response.incomplete",
		response: {
			id: respId,
			status: "incomplete",
			incomplete_details: { reason: "max_output_tokens" },
			usage: { input_tokens: inputTokens, output_tokens: 64, total_tokens: inputTokens + 64 },
		},
	});
	res.end();
}

function sendTruncatedToolCall(
	res: http.ServerResponse,
	call: { id: string; name: string; args: Record<string, unknown> },
	respId: string,
) {
	const raw = JSON.stringify(call.args);
	const itemId = `fc_${call.id}`;
	res.writeHead(200, { "content-type": "text/event-stream" });
	sse(res, "response.output_item.added", {
		type: "response.output_item.added",
		output_index: 0,
		item: {
			id: itemId,
			type: "function_call",
			call_id: call.id,
			name: call.name,
			arguments: "",
			status: "in_progress",
		},
	});
	sse(res, "response.function_call_arguments.delta", {
		type: "response.function_call_arguments.delta",
		item_id: itemId,
		output_index: 0,
		delta: raw,
	});
	sse(res, "response.output_item.done", {
		type: "response.output_item.done",
		output_index: 0,
		item: {
			id: itemId,
			type: "function_call",
			call_id: call.id,
			name: call.name,
			arguments: raw,
			status: "completed",
		},
	});
	sse(res, "response.incomplete", {
		type: "response.incomplete",
		response: {
			id: respId,
			status: "incomplete",
			incomplete_details: { reason: "max_output_tokens" },
			usage: { input_tokens: 100, output_tokens: 64, total_tokens: 164 },
		},
	});
	res.end();
}

function sendCalls(
	res: http.ServerResponse,
	calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
	respId: string,
) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	calls.forEach((c, idx) => {
		const raw = JSON.stringify(c.args);
		const itemId = `fc_${c.id}`;
		sse(res, "response.output_item.added", {
			type: "response.output_item.added",
			output_index: idx,
			item: { id: itemId, type: "function_call", call_id: c.id, name: c.name, arguments: "", status: "in_progress" },
		});
		sse(res, "response.function_call_arguments.delta", {
			type: "response.function_call_arguments.delta",
			item_id: itemId,
			output_index: idx,
			delta: raw,
		});
		sse(res, "response.output_item.done", {
			type: "response.output_item.done",
			output_index: idx,
			item: { id: itemId, type: "function_call", call_id: c.id, name: c.name, arguments: raw, status: "completed" },
		});
	});
	sse(res, "response.completed", {
		type: "response.completed",
		response: { id: respId, status: "completed", usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } },
	});
	res.end();
}

async function startMock(
	handler: (body: any, res: http.ServerResponse) => void,
	opts: { contextWindow?: number; maxTokens?: number } = {},
) {
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			handler(body, res);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as { port: number }).port;
	const keyEnv = "__TRUNC_MOCK_KEY__";
	const env = { [keyEnv]: "mock-key" };
	const provider = createCustomOpenAIProvider({
		id: "mock",
		baseUrl: `http://127.0.0.1:${port}/v1`,
		modelId: "mock-model",
		api: "openai-responses",
		apiKeyEnv: keyEnv,
		contextWindow: opts.contextWindow ?? 9_600,
		maxTokens: opts.maxTokens ?? 1_024,
	});
	const models = createModelRegistry({ env, providers: [provider] });
	const selected = await selectConfiguredModel(models, { provider: "mock", modelId: "mock-model" });
	const closer = () => new Promise<void>((r) => server.close(() => r()));
	closers.push(closer);
	return { models, model: selected.model, authSource: selected.authSource, close: closer };
}

function isSummaryRequest(body: any): boolean {
	const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
	const raw = JSON.stringify(body?.input ?? []);
	return !hasTools && (raw.includes("摘要") || raw.includes("压缩"));
}

async function waitForSettled(runtime: any, coord: any, secretaryId: string, timeoutMs = 10_000) {
	const start = Date.now();
	let idleTicks = 0;
	while (Date.now() - start < timeoutMs) {
		coord.deliverPending(secretaryId);
		const secRuns = runtime.listRuns(secretaryId);
		const workers = runtime.listSessions({ parentSessionId: secretaryId, role: "worker" });
		const allRuns = [...secRuns, ...workers.flatMap((w: any) => runtime.listRuns(w.id))];
		const busy = allRuns.some(
			(r: any) =>
				r.status === "queued" ||
				r.status === "running" ||
				r.status === "waiting_approval" ||
				r.status === "waiting_input",
		);
		const hasPendingNotice =
			workers.some((w: any) => runtime.getPendingRequests(w.id, false).length > 0) ||
			runtime.getPendingRequests(secretaryId, false).length > 0;
		if (!busy && !hasPendingNotice) {
			idleTicks++;
			if (idleTicks >= 3) return;
		} else {
			idleTicks = 0;
		}
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error("Timed out waiting for coordinator settle");
}

describe("M4 truncation safety: summary stopReason & plain reply output truncation", () => {
	it("rejects non-empty shorter stopReason=length and abnormal toolUse summaries without advancing rev=0 or overwriting valid rev=1 (correction outside tag preview)", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "sum-trunc.sqlite");
		const longPad = "项目背景补充：桌面端启动耗时、内存常驻控制、离线部署稳定性、日志脱敏与版本冲突恢复。".repeat(
			120,
		);
		// Put the critical correction well AFTER char 120 so it is guaranteed OUTSIDE coveredRefs tag preview (~30 chars)!
		const hiddenCorrection = "最终核准预算上限=17900元（严禁使用旧数字25400元）";

		// Case A: rev=0, non-empty shorter stopReason=length summary
		{
			const seenMain: Array<{ raw: string }> = [];
			const seenSummaryMaxTokens: number[] = [];
			let sumCalls = 0;
			const gw = await startMock((body, res) => {
				const raw = JSON.stringify(body?.input ?? []);
				const estIn = Math.ceil(raw.length / 2);
				if (isSummaryRequest(body)) {
					sumCalls++;
					seenSummaryMaxTokens.push(Number(body.max_output_tokens ?? 0));
					return sendIncompleteText(
						res,
						"- 项目「青岚三号」，最初预算 25400 元。[msg:2]\n- 最新调整为",
						`s_a_${sumCalls}`,
						estIn,
					);
				}
				seenMain.push({ raw });
				return sendCompletedText(res, "OK", `m_a_${seenMain.length}`, estIn);
			});
			const { runtime } = openRuntime({
				dbPath: path.join(dir, "rev0.sqlite"),
				models: gw.models,
				defaultModel: gw.model,
				defaultAuthSource: gw.authSource,
			});
			closers.push(() => runtime.close());
			runtime.createSession({
				id: "s0",
				role: "secretary",
				tools: [],
				model: gw.model,
				authSource: gw.authSource,
				enableHistoryRead: true,
			});
			const prompts = [
				`初始需求：项目代号「青岚三号」，最初预算 25400 元。${longPad}`,
				`补充说明第2轮：${longPad}${hiddenCorrection}`,
				`补充说明第3轮：${longPad}`,
				`补充说明第4轮：${longPad}`,
				"请确认当前核准预算上限",
			];
			for (const p of prompts) {
				const sub = runtime.submit("s0", p);
				await runtime.waitForRun("s0", sub.runId);
			}
			const ctxEvents = runtime.listEvents("s0").filter((e) => e.type.startsWith("context."));
			expect(
				sumCalls,
				JSON.stringify({ seenMainLen: seenMain.map((x) => x.raw.length), ctxEvents }),
			).toBeGreaterThan(0);
			expect(seenSummaryMaxTokens.every((n) => n >= 256 && n <= 1_024)).toBe(true);
			expect(runtime.getSessionSummary("s0")).toBeUndefined();
			expect(ctxEvents.some((e) => e.type === "context.compacted")).toBe(false);
			expect(
				ctxEvents.every((e) => e.type === "context.compaction_skipped" && e.payload.reason === "summary_truncated"),
			).toBe(true);
			expect(seenMain.at(-1)!.raw).not.toContain("最新调整为");
			expect(seenMain.at(-1)!.raw).toContain("17900元");
		}

		// Case B: valid rev=1 -> length-truncated #2 (drops tail correction outside tag preview) -> abnormal toolUse #3 -> reopen -> complete #4 succeeds!
		{
			let sumCalls = 0;
			const seenSummaryMaxTokensB: number[] = [];
			let mode: "ok1" | "trunc" | "tooluse" | "ok2" = "ok1";
			const seenMain: Array<{ raw: string }> = [];
			const gw = await startMock((body, res) => {
				const raw = JSON.stringify(body?.input ?? []);
				const estIn = Math.ceil(raw.length / 2);
				if (isSummaryRequest(body)) {
					sumCalls++;
					seenSummaryMaxTokensB.push(Number(body.max_output_tokens ?? 0));
					if (mode === "ok1") {
						return sendCompletedText(
							res,
							"- 项目「青岚三号」，最初预算 25400 元。[msg:2]",
							`s_b_${sumCalls}`,
							estIn,
						);
					}
					if (mode === "trunc") {
						return sendIncompleteText(
							res,
							"- 项目「青岚三号」，最初预算 25400 元。[msg:2]\n- 第2轮核准预算已改为",
							`s_b_${sumCalls}`,
							estIn,
						);
					}
					if (mode === "tooluse") {
						return sendCalls(
							res,
							[{ id: "bad_tc", name: "history_read", args: { ref: "msg:2" } }],
							`s_b_${sumCalls}`,
						);
					}
					return sendCompletedText(
						res,
						"- 项目「青岚三号」，最初 25400 元，最终核准预算上限=17900元。[msg:2][msg:6]",
						`s_b_${sumCalls}`,
						estIn,
					);
				}
				seenMain.push({ raw });
				return sendCompletedText(res, "OK", `m_b_${seenMain.length}`, estIn);
			});

			let app = openRuntime({
				dbPath,
				models: gw.models,
				defaultModel: gw.model,
				defaultAuthSource: gw.authSource,
			});
			let activeApp = app;
			closers.push(async () => {
				await activeApp.runtime.close();
			});
			app.runtime.createSession({
				id: "sb",
				role: "secretary",
				tools: [],
				model: gw.model,
				authSource: gw.authSource,
				enableHistoryRead: true,
			});

			// Build rev=1 cleanly
			for (const p of [
				`初始需求：项目代号「青岚三号」，最初预算 25400 元。${longPad}`,
				`补充第2轮：${longPad}`,
				`补充第3轮（后置更正）：${longPad}${hiddenCorrection}`,
				`补充第4轮：${longPad}`,
			]) {
				const sub = app.runtime.submit("sb", p);
				await app.runtime.waitForRun("sb", sub.runId);
			}
			const rev1 = app.runtime.getSessionSummary("sb");
			expect(rev1?.revision).toBeGreaterThanOrEqual(1);
			const baseRev = rev1!.revision;
			const rev1Covered = rev1!.coveredUpToMessageId;
			const rev1Text = rev1!.summaryText;

			// Attempt truncated compaction #2 -> MUST NOT replace rev=1 or advance boundary!
			mode = "trunc";
			for (const p of [`补充第5轮：${longPad}`, `补充第5b轮：${longPad}`]) {
				const subTrunc = app.runtime.submit("sb", p);
				await app.runtime.waitForRun("sb", subTrunc.runId);
			}
			expect(app.runtime.getSessionSummary("sb")?.revision).toBe(baseRev);
			expect(app.runtime.getSessionSummary("sb")?.coveredUpToMessageId).toBe(rev1Covered);
			expect(app.runtime.getSessionSummary("sb")?.summaryText).toBe(rev1Text);
			expect(seenMain.at(-1)!.raw).not.toContain("第2轮核准预算已改为");
			expect(seenMain.at(-1)!.raw).toContain("17900元");
			const truncEv = app.runtime
				.listEvents("sb")
				.filter((e) => e.type === "context.compaction_skipped" && e.payload.reason === "summary_truncated");
			expect(truncEv.length).toBeGreaterThanOrEqual(1);

			// Attempt abnormal toolUse stopReason on compaction #3 -> MUST NOT advance boundary!
			mode = "tooluse";
			const subToolUse = app.runtime.submit("sb", `补充第6轮：${longPad}`);
			await app.runtime.waitForRun("sb", subToolUse.runId);
			expect(app.runtime.getSessionSummary("sb")?.revision).toBe(baseRev);
			expect(app.runtime.getSessionSummary("sb")?.coveredUpToMessageId).toBe(rev1Covered);
			const incompleteEv = app.runtime
				.listEvents("sb")
				.filter((e) => e.type === "context.compaction_skipped" && e.payload.reason === "summary_incomplete_stop");
			expect(incompleteEv.length).toBeGreaterThanOrEqual(1);

			// Reopen SQLite and verify prior valid summary persisted intact, then complete summary #4 succeeds!
			await app.runtime.close();
			app = openRuntime({
				dbPath,
				models: gw.models,
				defaultModel: gw.model,
				defaultAuthSource: gw.authSource,
			});
			activeApp = app;
			app.runtime.configureSession("sb", {
				model: gw.model,
				authSource: gw.authSource,
				tools: [],
				enableHistoryRead: true,
			});
			expect(app.runtime.getSessionSummary("sb")?.revision).toBe(baseRev);
			expect(app.runtime.getSessionSummary("sb")?.summaryText).toBe(rev1Text);

			mode = "ok2";
			const subOk = app.runtime.submit("sb", `补充第7轮：请汇总最新结论。${longPad}`);
			await app.runtime.waitForRun("sb", subOk.runId);
			const rev2 = app.runtime.getSessionSummary("sb");
			expect(rev2?.revision).toBe(baseRev + 1);
			expect(rev2!.coveredUpToMessageId).toBeGreaterThan(rev1Covered);
			expect(rev2?.summaryText).toContain("17900元");
			expect(seenSummaryMaxTokensB.every((n) => n >= 256 && n <= 1_024)).toBe(true);
		}
	});

	it("marks non-empty and empty stopReason=length replies as failed with OUTPUT_TRUNCATED (distinct from overflow), preserves fragment, allows follow-up & keeps complete/cancel intact", async () => {
		const dir = makeTempDir();
		let step = 0;
		const gw = await startMock(
			(_body, res) => {
				step++;
				if (step === 1) return sendIncompleteText(res, "1）项目代号「青岚三号」；当前预算上限为", "r_1");
				if (step === 2) return sendIncompleteText(res, "", "r_2");
				return sendCompletedText(res, "完整答复：青岚三号最终预算 17900 元。", "r_3");
			},
			{ contextWindow: 64_000, maxTokens: 512 },
		);
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "plain-trunc.sqlite"),
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		closers.push(() => runtime.close());
		runtime.createSession({ id: "sp", role: "secretary", tools: [], model: gw.model, authSource: gw.authSource });

		// 1. Non-empty truncated reply -> failed, NOT completed, NO retry
		const s1 = runtime.submit("sp", "请回答最终预算");
		const r1 = await runtime.waitForRun("sp", s1.runId);
		expect(r1?.status).toBe("failed");
		expect(r1?.errorSummary).toMatch(/^OUTPUT_TRUNCATED:/);
		expect(Object.values(SAFE_CONTEXT_OVERFLOW_ERRORS)).not.toContain(r1?.errorSummary);
		expect(r1?.resultText).toBe("1）项目代号「青岚三号」；当前预算上限为");
		expect(step).toBe(1);
		const e1 = runtime.listEvents("sp", s1.runId);
		expect(e1.some((e) => e.type === "run.completed")).toBe(false);
		expect(
			e1.some((e) => e.type === "run.failed" && e.payload.truncated === true && e.payload.stopReason === "length"),
		).toBe(true);

		// 2. Empty truncated reply -> failed with OUTPUT_TRUNCATED, no stale text leaked
		const s2 = runtime.submit("sp", "再试一次");
		const r2 = await runtime.waitForRun("sp", s2.runId);
		expect(r2?.status).toBe("failed");
		expect(r2?.errorSummary).toMatch(/^OUTPUT_TRUNCATED:/);
		expect(r2?.resultText ?? "").toBe("");
		expect(step).toBe(2);

		// 3. Follow-up in same session succeeds cleanly!
		const s3 = runtime.submit("sp", "请用一句话完整回答");
		const r3 = await runtime.waitForRun("sp", s3.runId);
		expect(r3?.status).toBe("completed");
		expect(r3?.resultText).toBe("完整答复：青岚三号最终预算 17900 元。");
		expect(r3?.errorSummary).toBeUndefined();

		// 4. Active cancellation still reports cancelled (not failed / OUTPUT_TRUNCATED)
		const s4 = runtime.submit("sp", "取消我");
		const stopped = runtime.stopRun("sp", s4.runId);
		const r4 = await runtime.waitForRun("sp", s4.runId);
		expect(stopped.cancelled).toBe(true);
		expect(r4?.status).toBe("cancelled");
	});

	it("does not replay side-effecting writes or execute truncated tool calls on length stop, and reports Worker failure (not run.completed) to Secretary and session_read", async () => {
		const dir = makeTempDir();
		const outDir = path.join(dir, "out");
		fs.mkdirSync(outDir, { recursive: true });
		let writeCount = 0;
		let wrkStep = 0;
		let secStep = 0;
		const gw = await startMock(
			(body, res) => {
				const raw = JSON.stringify(body?.input ?? []);
				const isSec = (body?.tools ?? []).some((t: any) => t.name === "session_create");
				if (isSec) {
					secStep++;
					if (secStep === 1) {
						return sendCalls(
							res,
							[{ id: "sw_1", name: "session_create", args: { task: "写入 report.md 后汇报" } }],
							"sec_1",
						);
					}
					if (secStep === 2) {
						return sendCompletedText(res, "已派发 Worker。", "sec_2");
					}
					if (secStep === 3) {
						const workerMatch = raw.match(/wrk_[a-f0-9]+/);
						const workerId = workerMatch ? workerMatch[0] : "";
						return sendCalls(res, [{ id: "sr_1", name: "session_read", args: { sessionId: workerId } }], "sec_3");
					}
					if (secStep === 4) {
						const hasTruncStatus = raw.includes("OUTPUT_TRUNCATED:") && raw.includes('\\"status\\":\\"failed\\"');
						const hasPartial = raw.includes("报告已写入一半，后续结论待");
						return sendCompletedText(res, `SESSION_READ_OK=${hasTruncStatus && hasPartial}`, "sec_4");
					}
					return sendCompletedText(res, `已如实获悉 Worker 输出被截断未完成。`, `sec_${secStep}`);
				}
				wrkStep++;
				if (wrkStep === 1) {
					writeCount++;
					return sendCalls(
						res,
						[{ id: "fw_1", name: "file_write", args: { path: "report.md", content: "BLUEPRINT_V1\n" } }],
						"w_1",
					);
				}
				if (wrkStep === 2) {
					// Truncated tool call MUST NOT execute (whole-batch protection)!
					return sendTruncatedToolCall(
						res,
						{ id: "fw_trunc", name: "file_write", args: { path: "should_not_exist.md", content: "BAD" } },
						"w_2",
					);
				}
				if (wrkStep === 3) {
					// Then final reply itself is truncated -> Worker run MUST fail with OUTPUT_TRUNCATED, NOT run.completed!
					return sendIncompleteText(res, "报告已写入一半，后续结论待", "w_3");
				}
				return sendCompletedText(res, "正常收尾完成。", `w_${wrkStep}`);
			},
			{ contextWindow: 64_000, maxTokens: 512 },
		);

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "coord-trunc.sqlite"),
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		closers.push(() => runtime.close());
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: {
				hasFileRead: false,
				hasCalculate: false,
				hasFileWrite: true,
				writableRootLabels: ["out"],
			},
			createWorkerBinding: () => ({
				tools: [
					{
						tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
						replay: "never" as const,
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
				model: gw.model,
				authSource: gw.authSource,
				limits: { maxTurns: 8, maxToolCalls: 8 },
			}),
			secretaryBinding: { model: gw.model, authSource: gw.authSource, limits: { maxTurns: 8, maxToolCalls: 8 } },
		});
		const sec = coord.ensureSecretarySession({ id: "sec_trunc" });
		coord.start();
		const unsub = runtime.subscribe((ev) => {
			if (ev.type === "run.waiting_approval") {
				runtime.decideApproval(ev.sessionId, String(ev.payload.askId), { approved: true });
			}
		});
		closers.push(unsub);
		closers.push(() => coord.stop());

		coord.sendUserMessage(sec.id, "请让 Worker 写入报告并总结");
		await waitForSettled(runtime, coord, sec.id);

		expect(writeCount).toBe(1);
		const [worker] = runtime.listSessions({ parentSessionId: sec.id, role: "worker" });
		const [wRun] = runtime.listRuns(worker.id);
		const wExecs = runtime.getToolExecutions(worker.id, wRun.id);
		expect(wExecs.length).toBeGreaterThanOrEqual(1);
		expect(fs.existsSync(path.join(outDir, "report.md")), JSON.stringify(wExecs)).toBe(true);
		expect(fs.existsSync(path.join(outDir, "should_not_exist.md"))).toBe(false);

		expect(wRun.status).toBe("failed");
		expect(wRun.errorSummary).toMatch(/^OUTPUT_TRUNCATED:/);
		expect(wRun.resultText).toBe("报告已写入一半，后续结论待");
		const wEvents = runtime.listEvents(worker.id, wRun.id);
		expect(wEvents.some((e) => e.type === "run.completed")).toBe(false);
		expect(wEvents.some((e) => e.type === "run.failed")).toBe(true);

		// Verify Secretary received run.failed notice (not run.completed) and session_read exposes failed + errorSummary!
		const secMsgs = (runtime as any).store.listMessages(sec.id).map((m: any) => JSON.stringify(m.message));
		expect(secMsgs.some((s: string) => s.includes("run.failed") && s.includes("OUTPUT_TRUNCATED:"))).toBe(true);
		expect(secMsgs.some((s: string) => s.includes("CHILD_SESSION_UPDATE") && s.includes("run.completed"))).toBe(
			false,
		);
		expect(secMsgs.some((s: string) => s.includes("SESSION_READ_OK=true"))).toBe(true);
		// Verify truncated tool call pairing is complete (error toolResult paired with fw_trunc).
		const wMsgs = (runtime as any).store.listMessages(worker.id).map((m: any) => m.message);
		const truncRes = wMsgs.find(
			(m: any) => m.role === "toolResult" && typeof m.toolCallId === "string" && m.toolCallId.startsWith("fw_trunc"),
		);
		expect(truncRes?.isError).toBe(true);
		// Verify follow-up on the same Worker session is still allowed and completes normally.
		const follow = runtime.submit(worker.id, "请正常收尾");
		const fRun = await runtime.waitForRun(worker.id, follow.runId);
		expect(fRun?.status).toBe("completed");
	});

	it("CLI one-shot entry exits non-zero and labels truncated fragment clearly instead of reporting delivered", async () => {
		const dir = makeTempDir();
		const server = http.createServer((_req, res) => {
			sendIncompleteText(res, "青岚三号最终结", "cli_trunc_1");
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		const port = (server.address() as { port: number }).port;
		closers.push(() => new Promise<void>((r) => server.close(() => r())));

		const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
			const child = spawn(
				process.execPath,
				[
					"src/dev/secretary.ts",
					"--db",
					path.join(dir, "cli.sqlite"),
					"--base-url",
					`http://127.0.0.1:${port}/v1`,
					"--model",
					"mock-model",
					"--api",
					"openai-responses",
					"--no-api-key",
					"--prompt",
					"请给最终结论",
				],
				{ cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (c) => {
				stdout += String(c);
			});
			child.stderr.on("data", (c) => {
				stderr += String(c);
			});
			child.on("error", reject);
			child.on("close", (status) => resolve({ status, stdout, stderr }));
		});
		expect(res.status).toBe(1);
		expect(res.stderr).toContain("[secretary:failed]");
		expect(res.stderr).toContain("OUTPUT_TRUNCATED:");
		expect(res.stderr).toContain("[secretary:truncated_partial] 青岚三号最终结");
		expect(res.stdout).not.toContain("[secretary] 青岚三号最终结");
	});

	it("skips compaction before network/turn charge when tiny window (1800) leaves <256 summary output tokens, and labels recalled user messages accurately", async () => {
		const dir = makeTempDir();
		let summaryCalls = 0;
		const gw = await startMock(
			(body, res) => {
				if (isSummaryRequest(body)) {
					summaryCalls++;
					return sendCompletedText(res, "SHOULD_NOT_BE_CALLED", "bad_sum");
				}
				return sendCompletedText(res, "OK", "m_tiny", 2_000);
			},
			{ contextWindow: 1_800, maxTokens: 512 },
		);
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "tiny-win.sqlite"),
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		closers.push(() => runtime.close());
		runtime.createSession({
			id: "s_tiny",
			role: "secretary",
			tools: [],
			model: gw.model,
			authSource: gw.authSource,
			enableHistoryRead: true,
		});
		const pad = "背景细节：启动速度、常驻内存、离线可用与日志脱敏。".repeat(30);
		for (let i = 1; i <= 4; i++) {
			const sub = runtime.submit("s_tiny", `第${i}轮：${pad}`);
			const run = await runtime.waitForRun("s_tiny", sub.runId);
			expect(run?.turnsUsed).toBe(1);
		}
		expect(summaryCalls).toBe(0);
		expect(runtime.getSessionSummary("s_tiny")).toBeUndefined();
		const skips = runtime
			.listEvents("s_tiny")
			.filter((e) => e.type === "context.compaction_skipped" && e.payload.reason === "summary_budget_insufficient");
		expect(skips.length).toBeGreaterThanOrEqual(1);
		expect(Number(skips[0]!.payload.effectiveOutputTokens)).toBeLessThan(256);

		// Verify history_read labels recalled user messages accurately via Secretary's own tool closure.
		const { createHistoryReadTool } = await import("../src/runtime/index.ts");
		const hr = createHistoryReadTool({
			sessionId: "s_tiny",
			readToolResult: (sid, q, p) => runtime.readStoredToolResult(sid, q, p),
		});
		const userRow = (runtime as any).store.listMessages("s_tiny").find((m: any) => m.message.role === "user");
		const recallRes = await hr.tool.execute("tc_hr", { ref: `msg:${userRow.id}`, maxChars: 200 });
		const text = recallRes.content[0].type === "text" ? recallRes.content[0].text : "";
		expect(text).toContain("历史消息片段（role=user）");
		expect(text).not.toContain("历史工具输出片段");
	});
});
