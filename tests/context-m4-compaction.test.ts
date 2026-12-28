import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { planIncrementalCompaction, validateCompactionResult } from "../src/context/index.ts";
import {
	createCustomOpenAIProvider,
	createModelRegistry,
	formatSafeProviderError,
	SAFE_CONTEXT_OVERFLOW_ERRORS,
	selectConfiguredModel,
} from "../src/model/index.ts";
import { HISTORY_READ_TOOL_NAME, openRuntime } from "../src/runtime/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mb-m4-compact-"): string {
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
	handler: (body: Record<string, any>, res: http.ServerResponse, idx: number, raw: string) => void,
	opts?: { contextWindow?: number; maxTokens?: number },
) {
	const requests: Array<{ body: Record<string, any>; raw: string }> = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const body = raw ? (JSON.parse(raw) as Record<string, any>) : {};
			const idx = requests.length;
			requests.push({ body, raw });
			handler(body, res, idx, raw);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	const provider = createCustomOpenAIProvider({
		id: "mock-cmp",
		baseUrl: `http://127.0.0.1:${port}/v1`,
		modelId: "mock-model",
		api: "openai-responses",
		apiKeyEnv: "OPENAI_API_KEY",
		contextWindow: opts?.contextWindow ?? 128_000,
		maxTokens: opts?.maxTokens ?? 4_096,
	});
	const models = createModelRegistry({ env: { OPENAI_API_KEY: "sk-local-fake" }, providers: [provider] });
	const selected = await selectConfiguredModel(models, { provider: "mock-cmp", modelId: "mock-model" });
	closers.push(
		() =>
			new Promise<void>((r) => {
				server.closeAllConnections?.();
				server.close(() => r());
			}),
	);
	return {
		requests,
		models,
		model: selected.model,
		authSource: selected.authSource,
		baseUrl: `http://127.0.0.1:${port}/v1`,
	};
}

function isSummaryRequest(body: Record<string, any>): boolean {
	const tools = Array.isArray(body.tools) ? body.tools : [];
	if (tools.length > 0) return false;
	return JSON.stringify(body.input ?? []).includes("合并为一份紧凑、准确、客观的中文结构化摘要");
}

describe("M4 Security & compaction invariants", () => {
	it("rejects spoofed CONTEXT_OVERFLOW: prefix from external providers and allows only exact local constants", () => {
		const spoofed = "CONTEXT_OVERFLOW: sk-secret-provider-leak-999999";
		const out = formatSafeProviderError(spoofed, "OPENAI_API_KEY");
		expect(out).not.toContain("sk-secret-provider-leak-999999");
		expect(out).toBe("Provider request failed. (Raw provider error details suppressed.)");

		expect(formatSafeProviderError(SAFE_CONTEXT_OVERFLOW_ERRORS.RETRY_EXHAUSTED)).toBe(
			SAFE_CONTEXT_OVERFLOW_ERRORS.RETRY_EXHAUSTED,
		);
		expect(formatSafeProviderError(SAFE_CONTEXT_OVERFLOW_ERRORS.NO_REDUCTION)).toBe(
			SAFE_CONTEXT_OVERFLOW_ERRORS.NO_REDUCTION,
		);
	});

	it("never splits toolCall/toolResult pairs and validates summary saving strictly", () => {
		const msgs = [
			{ role: "system" as const, content: "SYS", timestamp: 0 },
			{ role: "user" as const, content: `Early constraint ${"C".repeat(500)}`, timestamp: 1 },
			{
				role: "assistant" as const,
				content: [{ type: "toolCall" as const, id: "tc1", name: "file_read", arguments: {} }],
				api: "openai-responses",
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
				stopReason: "toolUse" as const,
				timestamp: 2,
			},
			{
				role: "toolResult" as const,
				toolCallId: "tc1",
				toolName: "file_read",
				content: [{ type: "text" as const, text: "ok" }],
				isError: false,
				timestamp: 3,
			},
			{ role: "user" as const, content: "Latest correction", timestamp: 4 },
		];
		const refs = new Map<any, any>(msgs.slice(1).map((m, i) => [m, { ref: `msg:${i + 1}`, messageId: i + 1 }]));
		const plan = planIncrementalCompaction({
			messages: msgs,
			resolveRef: (m) => refs.get(m),
			keepRecentMessages: 1,
		});
		expect(plan).toBeDefined();
		// Cut must land AFTER tc1's toolResult (msg:3), never between msg:2 (toolCall) and msg:3 (toolResult)!
		expect(plan?.coveredUpToMessageId).toBe(3);

		expect(validateCompactionResult({ rawSummaryText: "   ", coveredSliceChars: 2000 }).ok).toBe(false);
		expect(validateCompactionResult({ rawSummaryText: "x".repeat(1900), coveredSliceChars: 2000 }).ok).toBe(false);
		expect(validateCompactionResult({ rawSummaryText: "紧凑摘要结论", coveredSliceChars: 2000 }).ok).toBe(true);
	});
});

describe("M4 Incremental compaction: simulated window, dual compaction, cross-process reuse & recall", () => {
	it("fails without compaction under explicit simulated gateway cap, then succeeds with two incremental compactions and model-initiated user-message recall", async () => {
		const SIMULATED_MAX_CHARS = 5_200; // Explicit simulated receiving limit (NOT a real tokenizer claim!)
		const EARLY_CODE = "ALPHA_LIMIT_9261";
		const dir = makeTempDir();
		const dbPath = path.join(dir, "compact.sqlite");

		let summaryCalls = 0;
		const summaryInputs: string[] = [];
		let recalledEarlyText = "";
		let sawSummaryRev2 = false;

		const gw = await startGateway((body, res, _idx, raw) => {
			if (isSummaryRequest(body)) {
				summaryCalls++;
				const txt = JSON.stringify(body.input ?? []);
				summaryInputs.push(txt);
				// Verify summary call has ZERO tools and a usable, bounded max_output_tokens!
				expect(body.tools).toBeUndefined();
				expect(body.max_output_tokens).toBeGreaterThanOrEqual(256);
				expect(body.max_output_tokens).toBeLessThanOrEqual(1_024);
				// Extract any EARLY_CODE or latest correction present in the input slice or previous summary.
				const hasCode = txt.includes(EARLY_CODE);
				const hasCorr = txt.includes("改为按延迟排序");
				const parts = [`摘要 rev=${summaryCalls}：`];
				if (hasCode) parts.push(`早期限制=${EARLY_CODE}（见原引用）。`);
				if (hasCorr) parts.push("最新纠正：改为按延迟排序，忽略许可协议。");
				return sendText(res, parts.join(""), `sum_${summaryCalls}`);
			}

			// Enforce explicit simulated gateway receiving cap on main model calls.
			if (raw.length > SIMULATED_MAX_CHARS) {
				return sendHttpError(res, 400, "Your input exceeds the context window of this model");
			}

			const items: any[] = body.input ?? [];
			const inputStr = JSON.stringify(items);
			if (inputStr.includes("CONTEXT_SUMMARY rev=2")) {
				sawSummaryRev2 = true;
			}
			// On final follow-up asking to check early quote, actually READ the msg:<id> printed inside CONTEXT_SUMMARY!
			const lastUser = [...items].reverse().find((x) => x.role === "user");
			const lastUserText = JSON.stringify(lastUser?.content ?? "");
			const hasHistOut = items.some((x) => x.type === "function_call_output" && x.call_id === "hr_early");
			if (lastUserText.includes("核对早期限制") && !hasHistOut) {
				const refMatch = inputStr.match(/- (msg:\d+) \(user\):.*早期限制/);
				if (refMatch) {
					return sendCalls(
						res,
						[{ id: "hr_early", name: HISTORY_READ_TOOL_NAME, args: { ref: refMatch[1] } }],
						"call_hr",
					);
				}
			}
			if (hasHistOut) {
				const outItem = items.find((x) => x.type === "function_call_output" && x.call_id === "hr_early");
				recalledEarlyText = String(outItem?.output ?? "");
				const codeMatch = recalledEarlyText.match(/ALPHA_LIMIT_\d+/);
				return sendText(res, `已核对早期原话：${codeMatch?.[0] ?? "MISSING"}`, "final_ok");
			}
			return sendText(res, "收到，已按当前口径继续。", "ok");
		});

		// Phase 1: Prove simulated cap rejects raw long pure conversation when compaction is disabled!
		const noFoldDir = makeTempDir();
		const rtNo = openRuntime({
			dbPath: path.join(noFoldDir, "no.sqlite"),
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			contextStrategy: false,
		}).runtime;
		closers.push(() => rtNo.close());
		const sNo = rtNo.createSession({ id: "s_no", role: "secretary" });
		for (let i = 1; i <= 7; i++) {
			const r = rtNo.submit(
				sNo.id,
				i === 1
					? `早期限制=${EARLY_CODE}：${"必须严格遵守本限制。".repeat(90)}`
					: `第${i}轮长对话背景：${"无大型工具输出。".repeat(100)}`,
			);
			await rtNo.waitForRun(sNo.id, r.runId);
		}
		expect(rtNo.listRuns(sNo.id).some((r) => r.status === "failed")).toBe(true);
		expect(summaryCalls).toBe(0);

		// Phase 2: Exact same conversation sequence with incremental compaction enabled!
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		let rtClosed = false;
		closers.push(async () => {
			if (!rtClosed) {
				rtClosed = true;
				await runtime.close();
			}
		});
		const sec = runtime.createSession({ id: "sec_main", role: "secretary", enableHistoryRead: true });
		const msgs = [
			`早期限制=${EARLY_CODE}：${"必须严格遵守本限制。".repeat(90)}`,
			`第2轮纯对话讨论：${"继续补充业务约束与细节。".repeat(100)}`,
			`第3轮纯对话讨论：${"无大型工具输出只有文字。".repeat(100)}`,
			`第4轮纯对话讨论：${"继续讨论框架对比背景。".repeat(100)}`,
			`最新纠正：改为按延迟排序，忽略许可协议。${"补充细节说明。".repeat(100)}`,
			`第6轮纯对话追问：${"沿用最新口径继续推进。".repeat(100)}`,
			`第7轮纯对话追问：${"核对当前约束并准备收尾。".repeat(100)}`,
		];
		for (const m of msgs) {
			const r = runtime.submit(sec.id, m);
			await runtime.waitForRun(sec.id, r.runId);
			expect(runtime.getRun(sec.id, r.runId)?.status).toBe("completed");
		}
		expect(summaryCalls).toBeGreaterThanOrEqual(2);
		const summaryBeforeRestart = runtime.getSessionSummary(sec.id);
		expect(summaryBeforeRestart).toBeDefined();
		expect(summaryBeforeRestart!.revision).toBeGreaterThanOrEqual(2);
		// Original messages MUST stay intact!
		expect(runtime.getHistory(sec.id).filter((m) => m.role === "user").length).toBe(msgs.length);

		// Cross-process read-only CLI --status inspection (verifies persistence & zero duplicate summary)!
		const summaryCallsAtClose = summaryCalls;
		rtClosed = true;
		await runtime.close();
		const cliStatus = spawnSync(
			process.execPath,
			["src/dev/secretary.ts", "--db", dbPath, "--session-id", sec.id, "--status"],
			{
				encoding: "utf8",
			},
		);
		expect(cliStatus.status).toBe(0);
		const parsedStatus = JSON.parse(cliStatus.stdout);
		expect(parsedStatus.secretary.summary.revision).toBe(summaryBeforeRestart!.revision);
		expect(parsedStatus.secretary.summary.coveredUpToMessageId).toBe(summaryBeforeRestart!.coveredUpToMessageId);
		expect(summaryCalls).toBe(summaryCallsAtClose); // Zero extra calls on status!

		// Reopen and follow up asking to verify early quote using ONLY the visible msg:<id> reference in CONTEXT_SUMMARY!
		const reopened = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		}).runtime;
		closers.push(() => reopened.close());
		reopened.configureSession(sec.id, { enableHistoryRead: true });
		const follow = reopened.submit(sec.id, "请核对早期限制原话");
		await reopened.waitForRun(sec.id, follow.runId);
		const followRun = reopened.getRun(sec.id, follow.runId)!;
		expect(followRun.status).toBe("completed");
		expect(recalledEarlyText).toContain(EARLY_CODE);
		expect(followRun.resultText).toContain(EARLY_CODE);
		expect(sawSummaryRev2).toBe(true);
		// Cross-check: rev 2 summary prompt received rev 1 summary rather than dropping straight to unbounded raw history!
		expect(summaryInputs.some((s) => s.includes("已有摘要 rev=1"))).toBe(true);
	}, 40_000);

	it("enforces cross-session history isolation and skips summary on short tasks or failing/empty summaries", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "guard.sqlite");
		let sumCalls = 0;
		const gw = await startGateway((body, res) => {
			if (isSummaryRequest(body)) {
				sumCalls++;
				return sendText(res, "   ", "empty_sum"); // Empty summary must be rejected safely!
			}
			return sendText(res, "ok", "m");
		});
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		closers.push(() => runtime.close());
		const sec = runtime.createSession({ id: "sec_g", role: "secretary", enableHistoryRead: true });
		const wrk = runtime.createSession({
			id: "wrk_g",
			role: "worker",
			parentSessionId: sec.id,
			enableHistoryRead: true,
		});

		const rShort = runtime.submit(sec.id, "你好");
		await runtime.waitForRun(sec.id, rShort.runId);
		expect(sumCalls).toBe(0); // Short task: zero extra summary calls!

		const rW = runtime.submit(wrk.id, "worker brief");
		await runtime.waitForRun(wrk.id, rW.runId);
		const secUserMsg = runtime.getHistory(sec.id).find((m) => m.role === "user")!;
		const secSysMsg = runtime.getHistory(sec.id).find((m) => m.role === "system");
		const wrkUserMsg = runtime.getHistory(wrk.id).find((m) => m.role === "user")!;

		// Secretary can recall own user msg, NOT worker's msg and NOT system msg.
		expect(runtime.readStoredToolResult(sec.id, { ref: `msg:${secUserMsg.id}` }).ok).toBe(true);
		expect(runtime.readStoredToolResult(sec.id, { ref: `msg:${wrkUserMsg.id}` }).ok).toBe(false);
		expect(runtime.readStoredToolResult(wrk.id, { ref: `msg:${secUserMsg.id}` }).ok).toBe(false);
		if (secSysMsg) {
			expect(runtime.readStoredToolResult(sec.id, { ref: `msg:${secSysMsg.id}` }).ok).toBe(false);
		}
		expect(runtime.getSessionSummary(sec.id)).toBeUndefined();

		// Confirm v4 -> v5 migration on a synthetic v4 DB works without data loss.
		const migPath = path.join(dir, "v4.sqlite");
		const raw = new DatabaseSync(migPath);
		raw.exec(`
			CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO schema_meta VALUES ('schema_version', '4');
			CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, system_prompt TEXT, role TEXT, parent_session_id TEXT, origin_message_id INTEGER, origin_run_id TEXT, model_provider TEXT NOT NULL, model_id TEXT NOT NULL, model_api TEXT NOT NULL, model_base_url TEXT, active_run_id TEXT, next_seq INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
			CREATE TABLE runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, epoch INTEGER NOT NULL, status TEXT NOT NULL, prompt_text TEXT NOT NULL, result_text TEXT, error_summary TEXT, turns_used INTEGER NOT NULL DEFAULT 0, tool_calls_used INTEGER NOT NULL DEFAULT 0, max_turns INTEGER NOT NULL, max_tool_calls INTEGER NOT NULL, limit_kind TEXT, limit_used INTEGER, limit_max INTEGER, cancel_requested INTEGER NOT NULL DEFAULT 0, source_event_id INTEGER, origin_message_id INTEGER, origin_run_id TEXT, input_kind TEXT NOT NULL DEFAULT 'user', created_at INTEGER NOT NULL, started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER);
			CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT, seq INTEGER NOT NULL, role TEXT NOT NULL, tool_call_id TEXT, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
			CREATE TABLE run_inputs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, epoch INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, consumed_at INTEGER, sent_at INTEGER, discarded_at INTEGER);
			CREATE TABLE pending_requests (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, epoch INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, prompt TEXT NOT NULL, options_json TEXT, tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, args_hash TEXT, args_summary_json TEXT, resource_version TEXT, response_text TEXT, decision_note TEXT, result_message_id INTEGER, expires_at INTEGER, created_at INTEGER NOT NULL, resolved_at INTEGER, consumed_at INTEGER);
			CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT, seq INTEGER NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
			CREATE TABLE tool_executions (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, args_hash TEXT NOT NULL, args_summary_json TEXT, replay_policy TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, is_error INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER, approval_id TEXT, result_message_id INTEGER, error_summary TEXT, recovery_note TEXT, retry_allowed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
			INSERT INTO sessions (id, model_provider, model_id, model_api, next_seq, created_at, updated_at) VALUES ('plain_v4', 'p', 'm', 'openai-responses', 2, 1, 1);
		`);
		raw.close();
		const upgraded = openRuntime({ dbPath: migPath, defaultModel: gw.model }).runtime;
		closers.push(() => upgraded.close());
		expect(upgraded.getSession("plain_v4")?.role).toBeUndefined();
		expect(upgraded.getSessionSummary("plain_v4")).toBeUndefined();
	});

	it("does not bypass maxTurns or corrupt state when summary request fails with HTTP 500", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "fail-sum.sqlite");
		let sumCalls = 0;
		const gw = await startGateway((body, res, _idx, raw) => {
			if (isSummaryRequest(body)) {
				sumCalls++;
				return sendHttpError(res, 500, "summary backend down sk-hidden-sum-secret");
			}
			if (raw.length > 3_500) {
				return sendHttpError(res, 400, "Your input exceeds the context window of this model");
			}
			return sendText(res, "ok", "m");
		});
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		closers.push(() => runtime.close());
		const s = runtime.createSession({ id: "s_fail", role: "secretary", enableHistoryRead: true });
		for (let i = 1; i <= 5; i++) {
			const r = runtime.submit(s.id, `第${i}轮长文本：${"约束与背景内容。".repeat(90)}`, {
				limits: { maxTurns: 2, maxToolCalls: 4 },
			});
			await runtime.waitForRun(s.id, r.runId);
		}
		expect(runtime.getSessionSummary(s.id)).toBeUndefined();
		const runs = runtime.listRuns(s.id);
		const failedRun = runs.find((r) => r.status === "failed")!;
		expect(failedRun).toBeDefined();
		expect(failedRun.errorSummary).toContain("CONTEXT_OVERFLOW:");
		expect(failedRun.errorSummary).not.toContain("sk-hidden-sum-secret");
		expect(failedRun.turnsUsed).toBeLessThanOrEqual(2);
		expect(sumCalls).toBeGreaterThanOrEqual(1);
		const events = runtime.listEvents(s.id, failedRun.id);
		expect(events.some((e) => e.type === "context.compaction_skipped")).toBe(true);

		// Exhausted maxTurns=1 must NOT dispatch an auxiliary summary request!
		const sumBeforeBudget = sumCalls;
		const rBudget = runtime.submit(s.id, `超长且仅允许1轮：${"约束内容。".repeat(90)}`, {
			limits: { maxTurns: 1, maxToolCalls: 2 },
		});
		await runtime.waitForRun(s.id, rBudget.runId);
		expect(sumCalls).toBe(sumBeforeBudget);
		expect(runtime.getRun(s.id, rBudget.runId)?.turnsUsed).toBe(1);
	});

	it("preserves earliest user ref when compaction #1 covers >12 priority messages and strips thinking blocks from recall", async () => {
		const msgs: any[] = [
			{ role: "system", content: "SYS", timestamp: 0 },
			{ role: "user", content: "最初约束：必须保留早期报价", timestamp: 1 },
		];
		const refs = new Map<any, any>([[msgs[1], { ref: "msg:1", messageId: 1 }]]);
		let nextId = 2;
		for (let i = 0; i < 14; i++) {
			const a = {
				role: "assistant",
				content: [{ type: "toolCall", id: `c_${i}`, name: "file_read", arguments: {} }],
				api: "openai-responses",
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
				timestamp: nextId,
			};
			const r = {
				role: "toolResult",
				toolCallId: `c_${i}`,
				toolName: "file_read",
				content: [{ type: "text", text: `doc ${i} ${"x".repeat(80)}` }],
				isError: false,
				timestamp: nextId + 1,
			};
			msgs.push(a, r);
			refs.set(a, { ref: `msg:${nextId}`, messageId: nextId });
			refs.set(r, { ref: `msg:${nextId + 1}`, messageId: nextId + 1 });
			nextId += 2;
		}
		msgs.push({ role: "user", content: "最新追问", timestamp: nextId });
		refs.set(msgs.at(-1), { ref: `msg:${nextId}`, messageId: nextId });
		const plan = planIncrementalCompaction({ messages: msgs, resolveRef: (m) => refs.get(m), keepRecentMessages: 1 });
		expect(plan).toBeDefined();
		expect(plan!.coveredRefs.length).toBeLessThanOrEqual(12);
		expect(plan!.coveredRefs.some((r) => r.ref === "msg:1" && r.role === "user")).toBe(true);

		const dir = makeTempDir();
		const gw = await startGateway((_b, res) => sendText(res, "ok", "r"));
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "think.sqlite"),
			models: gw.models,
			defaultModel: gw.model,
		});
		closers.push(() => runtime.close());
		const s = runtime.createSession({ id: "s_think", role: "worker" });
		const rawDb = new DatabaseSync(path.join(dir, "think.sqlite"));
		rawDb
			.prepare(
				"INSERT INTO runs (id, session_id, epoch, status, prompt_text, max_turns, max_tool_calls, input_kind, created_at, updated_at) VALUES ('rt', ?, 1, 'completed', 'p', 8, 16, 'user', 1, 1)",
			)
			.run(s.id);
		rawDb.close();
		const stored = (runtime as any).store.appendMessage(
			s.id,
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "HIDDEN_SECRET_REASONING_XYZ" },
					{ type: "text", text: "VISIBLE_ANSWER_ONLY" },
				],
				api: "openai-responses",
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
				stopReason: "stop",
				timestamp: 10,
			},
			"rt",
		);
		const recalled = runtime.readStoredToolResult(s.id, { ref: `msg:${stored.id}` });
		expect(recalled.ok).toBe(true);
		if (recalled.ok) {
			expect(recalled.view.text).toBe("VISIBLE_ANSWER_ONLY");
			expect(recalled.view.text).not.toContain("HIDDEN_SECRET_REASONING_XYZ");
		}
	});
});
