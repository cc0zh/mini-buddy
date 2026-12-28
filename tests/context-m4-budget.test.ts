import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createReadOnlyFoldStrategy, estimateRequestBudget } from "../src/context/index.ts";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { createSecretaryTools } from "../src/secretary/index.ts";
import { createFileWriteTool, createWebFetchTool } from "../src/tools/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mb-m4-budget-"): string {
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

function sendText(res: http.ServerResponse, text: string, respId: string) {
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
		response: { id: respId, status: "completed", usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } },
	});
	res.end();
}

function sendHttpError(res: http.ServerResponse, status: number, message: string) {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify({ error: { message, type: "invalid_request_error" } }));
}

async function startGateway(
	handler: (body: Record<string, any>, res: http.ServerResponse, idx: number) => void,
	opts?: { contextWindow?: number; maxTokens?: number },
) {
	const requests: Array<Record<string, any>> = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const body = raw ? (JSON.parse(raw) as Record<string, any>) : {};
			const idx = requests.length;
			requests.push(body);
			handler(body, res, idx);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	const provider = createCustomOpenAIProvider({
		id: "mock-budget",
		baseUrl: `http://127.0.0.1:${port}/v1`,
		modelId: "mock-model",
		api: "openai-responses",
		apiKeyEnv: "OPENAI_API_KEY",
		contextWindow: opts?.contextWindow ?? 128_000,
		maxTokens: opts?.maxTokens ?? 4_096,
	});
	const models = createModelRegistry({ env: { OPENAI_API_KEY: "sk-local-fake" }, providers: [provider] });
	const selected = await selectConfiguredModel(models, { provider: "mock-budget", modelId: "mock-model" });
	closers.push(
		() =>
			new Promise<void>((r) => {
				server.closeAllConnections?.();
				server.close(() => r());
			}),
	);
	return { requests, models, model: selected.model, authSource: selected.authSource };
}

function makeAssistant(calls: Array<{ id: string; name: string }>, usageInput = 0, ts = 1): AssistantMessage {
	return {
		role: "assistant",
		content: calls.map((c) => ({ type: "toolCall" as const, id: c.id, name: c.name, arguments: {} })),
		api: "openai-responses",
		provider: "p",
		model: "m",
		usage: {
			input: usageInput,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: usageInput,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: calls.length > 0 ? "toolUse" : "stop",
		timestamp: ts,
	};
}

function makeToolRes(id: string, name: string, text: string, ts = 2): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: ts,
	};
}

describe("M4 Recall reachability, pairing isolation, and JSON-escape safety", () => {
	it("omits unreachable msg refs from folded Secretary session_read/session_list snapshots", () => {
		const bigSr = JSON.stringify({
			ok: true,
			mode: "overview",
			sessionId: "wrk_123",
			latestRunId: "run_1",
			runs: [],
			toolExecutions: [{ pad: "x".repeat(2_000) }],
		});
		const bigSl = JSON.stringify({ ok: true, workers: [{ pad: "y".repeat(2_000) }] });
		const a1 = makeAssistant([
			{ id: "sr1", name: "session_read" },
			{ id: "sl1", name: "session_list" },
		]);
		const r1 = makeToolRes("sr1", "session_read", bigSr);
		const r2 = makeToolRes("sl1", "session_list", bigSl);
		const tail = [
			makeAssistant([{ id: "t1", name: "session_list" }]),
			makeToolRes("t1", "session_list", "ok"),
			makeAssistant([{ id: "t2", name: "session_list" }]),
			makeToolRes("t2", "session_list", "ok"),
		];
		const refs = new Map<any, any>([
			[r1, { ref: "msg:10", messageId: 10, runId: "r1", toolCallId: "sr1" }],
			[r2, { ref: "msg:11", messageId: 11, runId: "r1", toolCallId: "sl1" }],
		]);
		const strat = createReadOnlyFoldStrategy({ keepRecentToolTurns: 2, foldThresholdChars: 500 });
		const out = strat.transform({
			sessionId: "sec_1",
			role: "secretary",
			messages: [a1, r1, r2, ...tail],
			canRecall: true,
			resolveToolResultRef: (m) => refs.get(m),
		});
		const t1 = ((out.messages[1] as ToolResultMessage).content[0] as any).text as string;
		const t2 = ((out.messages[2] as ToolResultMessage).content[0] as any).text as string;
		expect(t1).not.toContain('ref="msg:10"');
		expect(t1).toContain('session_read(sessionId="wrk_123")');
		expect(t2).not.toContain('ref="msg:11"');
		expect(t2).toContain("session_list()");
	});

	it("does not falsely pair an orphaned toolResult in Run 2 with a same-named toolCall from Run 1", () => {
		const big = `Payload ${"A".repeat(2_000)}`;
		const r1Call = makeAssistant([{ id: "dup", name: "web_fetch" }], 0, 1);
		const r1Res = makeToolRes("dup", "web_fetch", "run1", 2);
		const u2 = { role: "user" as const, content: "next run", timestamp: 3 };
		const orphanRes = makeToolRes("dup", "web_fetch", big, 4); // NO matching assistant call after u2!
		const tail = [
			makeAssistant([{ id: "t1", name: "file_read" }], 0, 5),
			makeToolRes("t1", "file_read", "x", 6),
			makeAssistant([{ id: "t2", name: "file_read" }], 0, 7),
			makeToolRes("t2", "file_read", "y", 8),
		];
		const refs = new Map<any, any>([[orphanRes, { ref: "msg:99", messageId: 99, runId: "r2", toolCallId: "dup" }]]);
		const strat = createReadOnlyFoldStrategy({ keepRecentToolTurns: 2, foldThresholdChars: 500 });
		const out = strat.transform({
			sessionId: "w",
			role: "worker",
			messages: [r1Call, r1Res, u2, orphanRes, ...tail],
			canRecall: true,
			resolveToolResultRef: (m) => refs.get(m),
		});
		expect(((out.messages[3] as ToolResultMessage).content[0] as any).text).toBe(big);
		expect(out.stats.foldedCount).toBe(0);
	});

	it("keeps session_read recall JSON strictly bounded under heavy control-char escaping", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "esc.sqlite");
		const gw = await startGateway((_b, res) => sendText(res, "ok", "r"));
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		closers.push(() => runtime.close());
		const sec = runtime.createSession({ id: "sec_e", role: "secretary" });
		const wrk = runtime.createSession({ id: "wrk_e", role: "worker", parentSessionId: sec.id });
		const rawDb = new DatabaseSync(dbPath);
		rawDb
			.prepare(
				"INSERT INTO runs (id, session_id, epoch, status, prompt_text, max_turns, max_tool_calls, input_kind, created_at, updated_at) VALUES ('run_e', ?, 1, 'completed', 'p', 8, 16, 'user', 1, 1)",
			)
			.run(wrk.id);
		rawDb.close();

		// 12,000 NUL chars expand to 72,000 chars in JSON if not structurally shrunk!
		const nasty = "\u0000".repeat(12_000);
		const stored = (runtime as any).store.appendMessage(wrk.id, makeToolRes("tc_n", "file_read", nasty), "run_e");
		const secTools = createSecretaryTools({
			runtime,
			secretarySessionId: sec.id,
			workerSystemPrompt: "w",
			createWorkerBinding: () => ({ tools: [] }),
		});
		const sr = secTools.find((t) => t.tool.name === "session_read")!;
		const res = await sr.tool.execute("sr_esc", {
			sessionId: wrk.id,
			resultRef: `msg:${stored.id}`,
			offset: 0,
			maxChars: 12_000,
		});
		const rawJson = (res.content[0] as any).text as string;
		expect(rawJson.length).toBeLessThanOrEqual(32_000);
		const parsed = JSON.parse(rawJson);
		expect(parsed.ok).toBe(true);
		expect(parsed.hasMore).toBe(true);
		expect(parsed.returnedChars).toBeLessThan(12_000);
		expect(parsed.nextOffset).toBe(parsed.returnedChars);
	});
});

describe("M4 Request total budget & progressive pressure folding", () => {
	it("distinguishes model vs fallback window and usage_anchored vs local_estimate", () => {
		const u1 = { role: "user" as const, content: "hello", timestamp: 1 };
		const a1 = makeAssistant([], 500, 2);
		const u2 = { role: "user" as const, content: "world", timestamp: 3 };
		const b1 = estimateRequestBudget(
			[u1, a1, u2],
			{ contextWindow: 16_000, maxTokens: 2_000 },
			{ foldedCount: 0, nonFoldableToolResults: 0, level: "normal" },
		);
		expect(b1.windowSource).toBe("model");
		expect(b1.estimateSource).toBe("usage_anchored");
		expect(b1.anchoredUsageTokens).toBe(500);
		expect(b1.outputReserveTokens).toBe(2_000);
		expect(b1.safetyMarginTokens).toBe(1_600);
		expect(b1.maxInputTokens).toBe(12_400);

		const bFolded = estimateRequestBudget([u1, a1, u2], undefined, {
			foldedCount: 1,
			nonFoldableToolResults: 0,
			level: "normal",
		});
		expect(bFolded.windowSource).toBe("fallback");
		expect(bFolded.estimateSource).toBe("local_estimate");
		expect(bFolded.anchoredUsageTokens).toBeUndefined();
	});

	it("escalates to pressure/tight under tight window and flags over_budget_irreducible without dropping user corrections", () => {
		const longUser1 = { role: "user" as const, content: `约束A:${"请保留此约束".repeat(400)}`, timestamp: 1 };
		const longUser2 = { role: "user" as const, content: `纠正B:${"最新口径必须生效".repeat(400)}`, timestamp: 2 };
		const strat = createReadOnlyFoldStrategy({ keepRecentToolTurns: 2, foldThresholdChars: 1_200 });
		const out = strat.transform({
			sessionId: "s",
			role: "worker",
			messages: [longUser1, longUser2],
			model: { contextWindow: 2_000, maxTokens: 500 },
			canRecall: true,
			resolveToolResultRef: () => undefined,
		});
		expect(out.budget?.level).toBe("over_budget_irreducible");
		expect(out.budget?.overBudget).toBe(true);
		expect(out.messages).toHaveLength(2);
		expect((out.messages[0] as any).content).toBe(longUser1.content);
		expect((out.messages[1] as any).content).toBe(longUser2.content);
	});
});

describe("M4 Pre-redaction overflow detection & single controlled retry", () => {
	it("retries once on real HTTP 400 overflow after prior file_write without re-executing side effects or leaking raw error", async () => {
		const dir = makeTempDir();
		const outDir = path.join(dir, "out");
		const dbPath = path.join(dir, "ov-ok.sqlite");
		fs.mkdirSync(outDir, { recursive: true });
		const target = path.join(outDir, "once.md");
		let writeCount = 0;
		const secretLeak = "sk-provider-raw-leak-778899";

		let step = 0;
		const gw = await startGateway((body, res) => {
			step++;
			if (step === 1) {
				return sendCalls(
					res,
					[
						{ id: "tc_w", name: "file_write", args: { path: "once.md", content: "# written once\n" } },
						{ id: "tc_f", name: "web_fetch", args: { url: "https://example.org/big" } },
					],
					"r1",
				);
			}
			if (step === 2) {
				// Simulate real provider context overflow carrying a sensitive raw token.
				return sendHttpError(res, 400, `Your input exceeds the context window of this model (${secretLeak})`);
			}
			// Retry attempt: verify the large web_fetch result was actually folded!
			const outs = (body.input ?? [])
				.filter((x: any) => x.type === "function_call_output")
				.map((x: any) => String(x.output));
			const folded = outs.some((s: string) => s.includes("[folded_tool_result") && s.includes("example.org/big"));
			expect(folded).toBe(true);
			return sendText(res, "recovered after single retry", "r2");
		});

		const rawWriteTool = createFileWriteTool({ allowedWriteRoots: [outDir] });
		const countedWrite = {
			...rawWriteTool,
			async execute(id: string, params: any, sig: any, upd: any) {
				writeCount++;
				return rawWriteTool.execute(id, params, sig, upd);
			},
		};
		const fetchTool = createWebFetchTool({
			enabled: true,
			allowedDomains: ["example.org"],
			fetch: async () =>
				new Response(`<html><body>${"big page text ".repeat(1_100)}</body></html>`, {
					status: 200,
					headers: { "content-type": "text/html" },
				}),
			resolveHost: async () => ["93.184.216.34"],
		});

		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		closers.push(() => runtime.close());
		const s = runtime.createSession({
			id: "w_ov",
			role: "worker",
			tools: [{ tool: countedWrite, replay: "never" }, fetchTool],
			limits: { maxTurns: 8, maxToolCalls: 8 },
		});
		const run = runtime.submit(s.id, "write once and fetch big");
		await runtime.waitForRun(s.id, run.runId);

		const finalRun = runtime.getRun(s.id, run.runId)!;
		expect(finalRun.status).toBe("completed");
		expect(finalRun.resultText).toBe("recovered after single retry");
		expect(writeCount).toBe(1);
		expect(fs.readFileSync(target, "utf8")).toBe("# written once\n");
		expect(gw.requests).toHaveLength(3); // 1 tool-call + 1 overflow + 1 retry
		expect(finalRun.turnsUsed).toBe(2); // Retry did NOT double-charge turnsUsed!
		const events = runtime.listEvents(s.id, run.runId);
		expect(events.filter((e) => e.type === "context.overflow_retry")).toHaveLength(1);
		const dbText = JSON.stringify(runtime.getHistory(s.id)) + JSON.stringify(events);
		expect(dbText).not.toContain(secretLeak);
	});

	it("stops after at most 1 retry when retry also overflows, never leaks raw error", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "ov-twice.sqlite");
		const secretLeak = "sk-twice-leak-112233";
		let step = 0;
		const gw = await startGateway((_b, res) => {
			step++;
			if (step === 1) {
				return sendCalls(res, [{ id: "tc_f", name: "web_fetch", args: { url: "https://example.org/big" } }], "r1");
			}
			return sendHttpError(res, 413, `Request exceeds the maximum size ${secretLeak}`);
		});
		const fetchTool = createWebFetchTool({
			enabled: true,
			allowedDomains: ["example.org"],
			fetch: async () =>
				new Response(`<html><body>${"data ".repeat(3_000)}</body></html>`, {
					status: 200,
					headers: { "content-type": "text/html" },
				}),
			resolveHost: async () => ["93.184.216.34"],
		});
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		closers.push(() => runtime.close());
		const s = runtime.createSession({ id: "w_ov2", role: "worker", tools: [fetchTool] });
		const run = runtime.submit(s.id, "fetch");
		await runtime.waitForRun(s.id, run.runId);

		const finalRun = runtime.getRun(s.id, run.runId)!;
		expect(finalRun.status).toBe("failed");
		expect(finalRun.errorSummary).toContain("CONTEXT_OVERFLOW:");
		expect(finalRun.errorSummary).not.toContain(secretLeak);
		expect(gw.requests).toHaveLength(3); // 1 call + 1 overflow + 1 retry (STOP!)
		expect(
			runtime.listEvents(s.id, run.runId).filter((e) => e.type === "context.overflow_unrecoverable"),
		).toHaveLength(1);
	});

	it("does NOT retry irreducible overflow, 429 rate limits, or aborted runs", async () => {
		// Case A: irreducible (no foldable tool outputs)
		const dirA = makeTempDir();
		const gwA = await startGateway((_b, res) =>
			sendHttpError(res, 400, "Your input exceeds the context window of this model"),
		);
		const rtA = openRuntime({
			dbPath: path.join(dirA, "a.sqlite"),
			models: gwA.models,
			defaultModel: gwA.model,
			defaultAuthSource: gwA.authSource,
		}).runtime;
		closers.push(() => rtA.close());
		const sA = rtA.createSession({ id: "s_a", role: "worker" });
		const rA = rtA.submit(sA.id, "no tools here");
		await rtA.waitForRun(sA.id, rA.runId);
		expect(gwA.requests).toHaveLength(1);
		expect(rtA.getRun(sA.id, rA.runId)?.errorSummary).toContain("CONTEXT_OVERFLOW:");
		expect(rtA.listEvents(sA.id, rA.runId).some((e) => e.type === "context.overflow_unrecoverable")).toBe(true);

		// Case B: 429 rate limit must NOT trigger context overflow retry
		const dirB = makeTempDir();
		let stepB = 0;
		const gwB = await startGateway((_b, res) => {
			stepB++;
			if (stepB === 1)
				return sendCalls(res, [{ id: "tc_f", name: "web_fetch", args: { url: "https://example.org/big" } }], "r1");
			return sendHttpError(res, 429, "Rate limit exceeded, too many requests");
		});
		const fetchTool = createWebFetchTool({
			enabled: true,
			allowedDomains: ["example.org"],
			fetch: async () =>
				new Response(`<html><body>${"data ".repeat(3_000)}</body></html>`, {
					status: 200,
					headers: { "content-type": "text/html" },
				}),
			resolveHost: async () => ["93.184.216.34"],
		});
		const rtB = openRuntime({
			dbPath: path.join(dirB, "b.sqlite"),
			models: gwB.models,
			defaultModel: gwB.model,
			defaultAuthSource: gwB.authSource,
		}).runtime;
		closers.push(() => rtB.close());
		const sB = rtB.createSession({ id: "s_b", role: "worker", tools: [fetchTool] });
		const rB = rtB.submit(sB.id, "fetch");
		await rtB.waitForRun(sB.id, rB.runId);
		expect(rtB.getRun(sB.id, rB.runId)?.status).toBe("failed");
		expect(rtB.listEvents(sB.id, rB.runId).some((e) => e.type === "context.overflow_retry")).toBe(false);
		expect(rtB.listEvents(sB.id, rB.runId).some((e) => e.type === "context.overflow_unrecoverable")).toBe(false);
		expect(rtB.getRun(sB.id, rB.runId)?.errorSummary).not.toContain("CONTEXT_OVERFLOW:");

		// Case C: aborted/cancelled run must NOT trigger overflow retry
		const dirC = makeTempDir();
		let stepC = 0;
		const gwC = await startGateway((_b, res) => {
			stepC++;
			if (stepC === 1)
				return sendCalls(res, [{ id: "tc_f", name: "web_fetch", args: { url: "https://example.org/big" } }], "r1");
			// Delay slightly so abort fires before response completes.
			setTimeout(() => {
				if (!res.writableEnded) sendHttpError(res, 400, "Your input exceeds the context window of this model");
			}, 150);
		});
		const rtC = openRuntime({
			dbPath: path.join(dirC, "c.sqlite"),
			models: gwC.models,
			defaultModel: gwC.model,
			defaultAuthSource: gwC.authSource,
		}).runtime;
		closers.push(() => rtC.close());
		const sC = rtC.createSession({ id: "s_c", role: "worker", tools: [fetchTool] });
		const rC = rtC.submit(sC.id, "fetch then cancel");
		const stopOnSecondReq = new Promise<void>((resolve) => {
			const unsub = rtC.subscribe((ev) => {
				if (ev.type === "tool.completed") {
					unsub();
					setTimeout(() => {
						rtC.stopRun(sC.id, rC.runId);
						resolve();
					}, 20);
				}
			});
		});
		await stopOnSecondReq;
		await rtC.waitForRun(sC.id, rC.runId);
		expect(rtC.getRun(sC.id, rC.runId)?.status).toBe("cancelled");
		expect(rtC.listEvents(sC.id, rC.runId).some((e) => e.type === "context.overflow_retry")).toBe(false);
	});
});
