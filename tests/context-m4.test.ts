import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	createReadOnlyFoldStrategy,
	extractToolResultMeta,
	formatToolResultRef,
	measureTextMetrics,
	parseToolResultRef,
	sliceTextByCodePoints,
} from "../src/context/index.ts";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { HISTORY_READ_TOOL_NAME, openRuntime } from "../src/runtime/index.ts";
import { createSecretaryTools, SecretaryCoordinator } from "../src/secretary/index.ts";
import {
	createCalculateTool,
	createFileListTool,
	createFilePatchApprovalDescriber,
	createFilePatchTool,
	createFilePatchVersionGetter,
	createFileReadTool,
	createFileWriteTool,
	createWebFetchTool,
	describeFileWriteApproval,
} from "../src/tools/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-m4-"): string {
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
		response: { id: respId, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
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
		response: { id: respId, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
	});
	res.end();
}

async function startGateway(handler: (body: Record<string, any>, res: http.ServerResponse, idx: number) => void) {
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
	const baseUrl = `http://127.0.0.1:${port}/v1`;
	const provider = createCustomOpenAIProvider({
		id: "mock-m4",
		baseUrl,
		modelId: "mock-model",
		api: "openai-responses",
		apiKeyEnv: "OPENAI_API_KEY",
		contextWindow: 128_000,
		maxTokens: 4096,
	});
	const models = createModelRegistry({ env: { OPENAI_API_KEY: "sk-local-synthetic-only" }, providers: [provider] });
	const selected = await selectConfiguredModel(models, { provider: "mock-m4", modelId: "mock-model" });
	closers.push(
		() =>
			new Promise<void>((r) => {
				server.closeAllConnections?.();
				server.close(() => r());
			}),
	);
	return { requests, models, model: selected.model, authSource: selected.authSource, baseUrl };
}

function makeLargePage(idx: number, earlyToken?: string): string {
	const parts = [`<html><head><title>Doc ${idx}</title></head><body><h1>Synthetic Doc ${idx}</h1>`];
	const para = `第${idx}份合成资料：延迟 P99=42ms，内存 RSS=210MB，streaming backpressure benchmark notes. `;
	let len = 0;
	let p = 0;
	while (len < 17_200) {
		if (earlyToken && len >= 7_800 && len < 8_100) {
			parts.push(`<p>独有早期实测数值：LATENCY_MS=${earlyToken}（仅出现在第1份资料中段）。</p>`);
			len += 100;
			continue;
		}
		parts.push(`<p>[P${p++}] ${para}</p>`);
		len += para.length + 12;
	}
	parts.push("</body></html>");
	return parts.join("\n");
}

function dummyAssistant(calls: Array<{ id: string; name: string; args?: Record<string, any> }>): AssistantMessage {
	return {
		role: "assistant",
		content: calls.map((c) => ({ type: "toolCall" as const, id: c.id, name: c.name, arguments: c.args ?? {} })),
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
		timestamp: 1,
	};
}

function dummyToolResult(
	toolCallId: string,
	toolName: string,
	text: string,
	opts?: { isError?: boolean; details?: any },
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		details: opts?.details,
		isError: opts?.isError ?? false,
		timestamp: 2,
	};
}

async function waitForSettled(runtime: any, coordinator: any, secId: string) {
	for (let i = 0; i < 80; i++) {
		coordinator.deliverPending(secId);
		await runtime.waitForSessionIdle(secId);
		const workers = runtime.listSessions({ parentSessionId: secId, role: "worker" });
		let busy = false;
		for (const w of workers) {
			const lr = runtime.getLatestRun(w.id);
			if (lr && (lr.status === "queued" || lr.status === "running" || lr.status === "ready")) {
				await runtime.waitForSessionIdle(w.id);
				busy = true;
			}
		}
		if (!busy) {
			const d = coordinator.deliverPending(secId);
			if (d.delivered.length === 0) {
				await runtime.waitForSessionIdle(secId);
				break;
			}
		}
	}
}

describe("M4 Context utilities & recall safety", () => {
	it("slices Unicode/emoji safely without splitting surrogate pairs and separates sizing units", () => {
		const mixed = "你好🚀世界👨‍👩‍👧‍👦end";
		const p1 = sliceTextByCodePoints(mixed, 0, 3);
		expect(p1.text).toBe("你好🚀");
		expect(p1.hasMore).toBe(true);
		expect(p1.nextOffset).toBe(3);
		const p2 = sliceTextByCodePoints(mixed, p1.nextOffset, 4);
		expect(p2.text).toBe("世界👨\u200d");
		// No lone UTF-16 surrogates across pages.
		const fullReassembled = [
			sliceTextByCodePoints(mixed, 0, 3).text,
			sliceTextByCodePoints(mixed, 3, 5).text,
			sliceTextByCodePoints(mixed, 8, 20).text,
		].join("");
		expect(fullReassembled).toBe(mixed);
		expect(parseToolResultRef("msg:42")).toBe(42);
		expect(parseToolResultRef("msg:0")).toBeUndefined();
		expect(parseToolResultRef("tc_1")).toBeUndefined();
		expect(parseToolResultRef("msg:42x")).toBeUndefined();
		expect(formatToolResultRef(42)).toBe("msg:42");

		const m = measureTextMetrics("中文abc🚀");
		expect(m.chars).toBe(7); // 2 + 3 + 2 UTF-16 code units
		expect(m.utf8Bytes).toBe(13); // 6 + 3 + 4 UTF-8 bytes
		expect(m.piAiEstTokens).toBe(2); // ceil(7 / 3.5)
	});

	it("folds only old, large, recallable read-only tool results and keeps pairing, prefix, corrections, errors, writes, and recent history_read", () => {
		const big = `[web_fetch] status=200 finalUrl=https://example.org/a fetchedAt=2026-01-01T00:00:00Z contentType=text/html truncated=true trust=untrusted_external_web title="Alpha"\n${"A".repeat(2_000)}`;
		const bigHist = `[history_read] ref="msg:10" tool=web_fetch offset=0 returned=2000/16000 hasMore=true trust=untrusted_external_web\n${"H".repeat(2_000)}`;
		const errBig = `Error (HTTP_503): ${"E".repeat(2_000)}`;
		const writeBig = `Wrote report.md (${"W".repeat(2_000)})`;
		const sysMsg = { role: "system" as const, content: "SYS_PREFIX", timestamp: 0 };
		const u1 = { role: "user" as const, content: "最初任务", timestamp: 1 };
		const a1 = dummyAssistant([
			{ id: "c_ok", name: "web_fetch" },
			{ id: "c_err", name: "web_fetch" },
			{ id: "c_wr", name: "file_write" },
		]);
		const rOk = dummyToolResult("c_ok", "web_fetch", big, {
			details: {
				finalUrl: "https://example.org/a",
				statusCode: 200,
				truncated: true,
				contentTrust: "untrusted_external_web",
			},
		});
		const rErr = dummyToolResult("c_err", "web_fetch", errBig, { isError: true });
		const rWr = dummyToolResult("c_wr", "file_write", writeBig);
		const rMissingRef = dummyToolResult("c_noref", "web_fetch", big);
		const aMissingRef = dummyAssistant([{ id: "c_noref", name: "web_fetch" }]);
		const u2 = { role: "user" as const, content: "中途纠正：保留备注", timestamp: 3 };
		const aHist = dummyAssistant([{ id: "c_hist", name: "history_read" }]);
		const rHist = dummyToolResult("c_hist", "history_read", bigHist, {
			details: {
				ref: "msg:10",
				toolName: "web_fetch",
				offset: 0,
				returnedChars: 2000,
				totalChars: 16000,
				hasMore: true,
			},
		});
		// Add 3 newer turns so c_hist leaves keepRecentToolTurns=2, testing keepRecentHistoryReads!
		const a2 = dummyAssistant([{ id: "c_t2", name: "file_read" }]);
		const r2 = dummyToolResult("c_t2", "file_read", "short");
		const a3 = dummyAssistant([{ id: "c_t3", name: "file_read" }]);
		const r3 = dummyToolResult("c_t3", "file_read", "short");
		const a4 = dummyAssistant([{ id: "c_t4", name: "file_read" }]);
		const r4 = dummyToolResult("c_t4", "file_read", "short");

		const input = [
			sysMsg,
			u1,
			a1,
			rOk,
			rErr,
			rWr,
			aMissingRef,
			rMissingRef,
			u2,
			aHist,
			rHist,
			a2,
			r2,
			a3,
			r3,
			a4,
			r4,
		];
		const refMap = new Map<any, any>([
			[rOk, { ref: "msg:10", messageId: 10, runId: "r1", toolCallId: "c_ok" }],
			[rErr, { ref: "msg:11", messageId: 11, runId: "r1", toolCallId: "c_err" }],
			[rWr, { ref: "msg:12", messageId: 12, runId: "r1", toolCallId: "c_wr" }],
			[rHist, { ref: "msg:15", messageId: 15, runId: "r1", toolCallId: "c_hist" }],
		]);
		const strategy = createReadOnlyFoldStrategy({
			keepRecentToolTurns: 2,
			keepRecentHistoryReads: 1,
			foldThresholdChars: 1_200,
		});
		const out1 = strategy.transform({
			sessionId: "w1",
			role: "worker",
			messages: input,
			canRecall: true,
			resolveToolResultRef: (m) => refMap.get(m),
		});
		const out2 = strategy.transform({
			sessionId: "w1",
			role: "worker",
			messages: input,
			canRecall: true,
			resolveToolResultRef: (m) => refMap.get(m),
		});

		// Never mutates input & deterministic across turns.
		expect((rOk.content[0] as any).text).toBe(big);
		expect(out1.messages).toEqual(out2.messages);
		expect(out1.stats.foldedCount).toBe(1);
		expect(out1.stats.missingRefCount).toBe(1);

		const foldedText = (out1.messages[3] as any).content[0].text as string;
		expect(foldedText).toContain('ref="msg:10"');
		expect(foldedText).toContain("https://example.org/a");
		expect(foldedText).toContain("originalTruncated=true");
		expect(foldedText).toContain("history_read");

		// Protected items stay verbatim.
		expect(out1.messages[0]).toBe(sysMsg);
		expect(out1.messages[1]).toBe(u1);
		expect(out1.messages[8]).toBe(u2);
		expect((out1.messages[4] as any).content[0].text).toBe(errBig); // error
		expect((out1.messages[5] as any).content[0].text).toBe(writeBig); // write
		expect((out1.messages[7] as any).content[0].text).toBe(big); // missing ref
		expect((out1.messages[10] as any).content[0].text).toBe(bigHist); // recent history_read

		// Fail-safe: canRecall=false skips folding completely.
		const noRecall = strategy.transform({
			sessionId: "w1",
			role: "worker",
			messages: input,
			canRecall: false,
			resolveToolResultRef: (m) => refMap.get(m),
		});
		expect(noRecall.stats.foldedCount).toBe(0);
	});

	it("handles legacy 64k-truncated session_read JSON safely without fabricating missing fields", () => {
		const legacyCorrupt =
			'{"ok":true,"sessionId":"wrk_abc","latestRunId":"run_9","toolExecutions":[{"resultPreview":"' +
			"x".repeat(5_000) +
			"…[truncated:4054chars]";
		const meta = extractToolResultMeta("session_read", legacyCorrupt, undefined);
		expect(meta.legacyTruncatedJson).toBe(true);
		expect(meta.persistedTruncated).toBe(true);
		expect(meta.fields.sessionId).toBe("wrk_abc");
		expect(meta.fields.latestRunId).toBe("run_9");
		expect(meta.fields.toolExecutionCount).toBeUndefined();
	});

	it("enforces session-scoped recall, rejects bare toolCallId on cross-run duplicates, and preserves redaction", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "recall.sqlite");
		const gw = await startGateway((_body, res) => sendText(res, "ok", "r"));
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			redactSecrets: ["SUPER_SECRET_TOKEN_XYZ"],
		});
		closers.push(() => runtime.close());

		const secA = runtime.createSession({ id: "sec_a", role: "secretary" });
		const wrkA = runtime.createSession({ id: "wrk_a", role: "worker", parentSessionId: secA.id });
		const secB = runtime.createSession({ id: "sec_b", role: "secretary" });
		const wrkB = runtime.createSession({ id: "wrk_b", role: "worker", parentSessionId: secB.id });

		// Inject two toolResults in wrk_a with the SAME toolCallId across two different runs + one secret!
		const rawDb = new DatabaseSync(dbPath);
		const insertRun = rawDb.prepare(
			"INSERT INTO runs (id, session_id, epoch, status, prompt_text, max_turns, max_tool_calls, input_kind, created_at, updated_at) VALUES (?, ?, 1, 'completed', 'p', 8, 16, 'user', 1, 1)",
		);
		insertRun.run("run_1", wrkA.id);
		insertRun.run("run_2", wrkA.id);
		insertRun.run("run_b", wrkB.id);
		rawDb.close();

		const store = (runtime as any).store;
		const m1 = store.appendMessage(
			wrkA.id,
			dummyToolResult("shared_tc", "web_fetch", "RUN1_BODY SUPER_SECRET_TOKEN_XYZ 🚀END", {
				details: { finalUrl: "https://example.org/1", contentTrust: "untrusted_external_web" },
			}),
			"run_1",
		);
		const m2 = store.appendMessage(
			wrkA.id,
			dummyToolResult("shared_tc", "web_fetch", "RUN2_BODY_DIFFERENT", {
				details: { finalUrl: "https://example.org/2", contentTrust: "untrusted_external_web" },
			}),
			"run_2",
		);
		const mB = store.appendMessage(wrkB.id, dummyToolResult("tc_b", "file_read", "OTHER_WORKER_SECRET"), "run_b");

		// Bare toolCallId must be rejected!
		const bare = runtime.readStoredToolResult(wrkA.id, { toolCallId: "shared_tc" });
		expect(bare.ok).toBe(false);
		if (!bare.ok) expect(bare.code).toBe("INVALID_REF");

		// Exact ref & composite (runId, toolCallId) resolve distinctly and keep redaction!
		const r1 = runtime.readStoredToolResult(wrkA.id, { ref: `msg:${m1.id}` });
		const r2 = runtime.readStoredToolResult(wrkA.id, { runId: "run_2", toolCallId: "shared_tc" });
		expect(r1.ok && r1.view.text.includes("RUN1_BODY")).toBe(true);
		expect(r1.ok && !r1.view.text.includes("SUPER_SECRET_TOKEN_XYZ")).toBe(true);
		expect(r1.ok && r1.view.text.includes("[REDACTED]")).toBe(true);
		expect(r1.ok && r1.view.contentTrust).toBe("untrusted_external_web");
		expect(r2.ok && r2.view.text).toBe("RUN2_BODY_DIFFERENT");
		expect(r1.ok && r2.ok && r1.view.messageId !== r2.view.messageId).toBe(true);

		// Cross-session recall MUST be denied!
		const cross = runtime.readStoredToolResult(wrkA.id, { ref: `msg:${mB.id}` });
		expect(cross.ok).toBe(false);
		if (!cross.ok) expect(cross.code).toBe("NOT_FOUND_OR_DENIED");

		// Secretary A cannot read Secretary B's worker via session_read overview or recall!
		const secATools = createSecretaryTools({
			runtime,
			secretarySessionId: secA.id,
			workerSystemPrompt: "w",
			createWorkerBinding: () => ({ tools: [] }),
		});
		const sr = secATools.find((t) => t.tool.name === "session_read")!;
		const secCross = await sr.tool.execute("sr_cross", { sessionId: wrkB.id, resultRef: `msg:${mB.id}` });
		expect(secCross.isError).toBe(true);
		const secCrossRef = await sr.tool.execute("sr_cross2", { sessionId: wrkA.id, resultRef: `msg:${mB.id}` });
		expect(secCrossRef.isError).toBe(true);
		expect((secCrossRef.details as any).code).toBe("NOT_FOUND_OR_DENIED");
		expect(m2.id).toBeGreaterThan(m1.id);
	});

	it("keeps huge session_read strictly bounded, valid JSON, and intact after SQLite reopen", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "huge-sr.sqlite");
		const gw = await startGateway((_body, res) => sendText(res, "ok", "r"));
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		let closed = false;
		closers.push(async () => {
			if (!closed) {
				closed = true;
				await runtime.close();
			}
		});
		const sec = runtime.createSession({ id: "sec_huge", role: "secretary" });
		const wrk = runtime.createSession({ id: "wrk_huge", role: "worker", parentSessionId: sec.id });

		const rawDb = new DatabaseSync(dbPath);
		rawDb
			.prepare(
				"INSERT INTO runs (id, session_id, epoch, status, prompt_text, result_text, max_turns, max_tool_calls, input_kind, created_at, updated_at) VALUES ('run_h', ?, 1, 'completed', 'compare', 'summary done', 12, 30, 'user', 1, 1)",
			)
			.run(wrk.id);
		rawDb.close();

		const store = (runtime as any).store;
		for (let i = 0; i < 30; i++) {
			const body = `[web_fetch] status=200 finalUrl=https://example.org/p-${i} fetchedAt=2026-01-01T00:00:00Z truncated=true trust=untrusted_external_web\n${"中文🚀".repeat(4_000)}`;
			store.recordToolOutcomeAtomic({
				id: `exec_${i}`,
				sessionId: wrk.id,
				runId: "run_h",
				toolCallId: `tc_${i}`,
				toolName: "web_fetch",
				argsHash: `h_${i}`,
				argsSummary: { url: `https://example.org/p-${i}` },
				replayPolicy: "safe",
				status: "completed",
				message: dummyToolResult(`tc_${i}`, "web_fetch", body, {
					details: {
						finalUrl: `https://example.org/p-${i}`,
						statusCode: 200,
						truncated: true,
						contentTrust: "untrusted_external_web",
					},
				}),
				isError: false,
			});
		}

		const secTools = createSecretaryTools({
			runtime,
			secretarySessionId: sec.id,
			workerSystemPrompt: "w",
			createWorkerBinding: () => ({ tools: [] }),
			maxResponseChars: 8_000,
		});
		const sr = secTools.find((t) => t.tool.name === "session_read")!;
		const out = await sr.tool.execute("sr_huge", { sessionId: wrk.id });
		const rawJson = (out.content[0] as any).text as string;
		expect(rawJson.length).toBeLessThanOrEqual(8_000);
		const parsed = JSON.parse(rawJson);
		expect(parsed.ok).toBe(true);
		expect(parsed.omissions.truncated).toBe(true);
		expect(parsed.omissions.omittedToolExecutions).toBeGreaterThan(0);
		expect(parsed.omissions.recallHint).toContain("resultRef");
		// No giant raw preview leaked.
		expect(rawJson).not.toContain("中文🚀中文🚀中文🚀");
		// Persist session_read result into SQLite and confirm valid JSON after reopen!
		const saved = store.appendMessage(
			sec.id,
			dummyToolResult("sr_huge", "session_read", rawJson, { details: parsed }),
			"run_h",
		);
		closed = true;
		await runtime.close();

		const reopened = openRuntime({ dbPath, readOnly: true, defaultModel: gw.model });
		closers.push(() => reopened.runtime.close());
		const loaded = reopened.runtime.getHistory(sec.id).find((m) => m.id === saved.id)!;
		const loadedText = ((loaded.message as ToolResultMessage).content[0] as any).text as string;
		expect(() => JSON.parse(loadedText)).not.toThrow();
		expect(loadedText.length).toBeLessThanOrEqual(8_000);
	});
});

describe("M4 End-to-End: recall after folding & restart without re-fetching", () => {
	async function runEarlyFactCase(earlyNum: string) {
		const dir = makeTempDir();
		const docsDir = path.join(dir, "docs");
		const outDir = path.join(dir, "out");
		const dbPath = path.join(dir, "e2e.sqlite");
		fs.mkdirSync(docsDir, { recursive: true });
		fs.mkdirSync(outDir, { recursive: true });

		const earlyUrl = "https://example.org/alpha/bench-2024";
		const pages = new Map<string, string>([[earlyUrl, makeLargePage(1, earlyNum)]]);
		for (let i = 2; i <= 14; i++) pages.set(`https://example.org/doc-${i}`, makeLargePage(i));

		let fetchCalls = 0;
		let writeCalls = 0;
		let workerId = "";
		let recalledValueSeenByModel = "";
		let sawFoldedEarlyPage = false;
		let sawHistoryReadTool = false;
		let secSawSessionToolsOnly = true;
		let workerHadSessionTool = false;
		let secMaxSessionReadChars = 0;

		const syntheticFetch = async (url: string): Promise<Response> => {
			fetchCalls++;
			const body = pages.get(url);
			if (!body) return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } });
			return new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
		};
		const resolveHost = async () => ["93.184.216.34"];

		let secStep = 0;
		let wrkStep = 0;
		const gw = await startGateway((body, res) => {
			const tools: string[] = (body.tools ?? []).map((t: any) => String(t.name));
			const isSecretary = tools.includes("session_read");
			const items: any[] = body.input ?? [];
			const id = `resp_${Math.random().toString(36).slice(2, 8)}`;

			if (isSecretary) {
				if (tools.includes("file_read") || tools.includes("web_fetch") || tools.includes("file_write"))
					secSawSessionToolsOnly = false;
				for (const it of items) {
					if (it.type === "function_call_output") {
						const outStr = typeof it.output === "string" ? it.output : JSON.stringify(it.output);
						if (outStr.includes('"mode":"overview"') && outStr.length > secMaxSessionReadChars) {
							secMaxSessionReadChars = outStr.length;
						}
					}
				}
				secStep++;
				if (secStep === 1) {
					return sendCalls(
						res,
						[
							{
								id: "sc_1",
								name: "session_create",
								args: { title: "对比报告", task: "调研框架并写入 report.md" },
							},
						],
						id,
					);
				}
				if (secStep === 2) return sendText(res, "已委派 Worker。", id);
				if (secStep === 3) {
					const m = JSON.stringify(items).match(/wrk_[a-f0-9]+/);
					if (m) workerId = m[0];
					return sendCalls(res, [{ id: "sr_1", name: "session_read", args: { sessionId: workerId } }], id);
				}
				if (secStep === 4) return sendText(res, "初版报告已写入。", id);
				if (secStep === 5) {
					return sendCalls(
						res,
						[
							{
								id: "ss_1",
								name: "session_send",
								args: { sessionId: workerId, message: "用最初资料中的数值补上依据，保留我的备注" },
							},
						],
						id,
					);
				}
				if (secStep === 6) return sendText(res, "已交原 Worker 续改。", id);
				if (secStep === 7)
					return sendCalls(res, [{ id: "sr_2", name: "session_read", args: { sessionId: workerId } }], id);
				return sendText(res, "续改已完成。", id);
			}

			// Worker checks
			if (tools.includes(HISTORY_READ_TOOL_NAME)) sawHistoryReadTool = true;
			if (tools.some((n) => n.startsWith("session_"))) workerHadSessionTool = true;
			wrkStep++;

			if (wrkStep === 1) {
				return sendCalls(
					res,
					[
						earlyUrl,
						"https://example.org/doc-2",
						"https://example.org/doc-3",
						"https://example.org/doc-4",
						"https://example.org/doc-5",
					].map((url, i) => ({
						id: `wf_${i + 1}`,
						name: "web_fetch",
						args: { url },
					})),
					id,
				);
			}
			if (wrkStep === 2) {
				return sendCalls(
					res,
					[
						"https://example.org/doc-6",
						"https://example.org/doc-7",
						"https://example.org/doc-8",
						"https://example.org/doc-9",
						"https://example.org/missing-404",
					].map((url, i) => ({
						id: `wf_${i + 6}`,
						name: "web_fetch",
						args: { url },
					})),
					id,
				);
			}
			if (wrkStep === 3) {
				return sendCalls(
					res,
					[
						"https://example.org/doc-10",
						"https://example.org/doc-11",
						"https://example.org/doc-12",
						"https://example.org/doc-13",
						"https://example.org/doc-14",
					].map((url, i) => ({
						id: `wf_${i + 11}`,
						name: "web_fetch",
						args: { url },
					})),
					id,
				);
			}
			if (wrkStep === 4) {
				writeCalls++;
				return sendCalls(
					res,
					[
						{
							id: "ww_1",
							name: "file_write",
							args: {
								path: "report.md",
								content: `# 对比报告\n\n## 结论\n待补最初数值。\n\n## 来源\n- ${earlyUrl}\n`,
							},
						},
					],
					id,
				);
			}
			if (wrkStep === 5) return sendText(res, "report.md 已创建。", id);

			// Run 2 (after restart): early web_fetch #1 MUST be folded with ref="msg:<id>"!
			if (wrkStep === 6) {
				const allOutputs = items
					.filter((x) => x.type === "function_call_output")
					.map((x) => (typeof x.output === "string" ? x.output : JSON.stringify(x.output)));
				const foldedEarly = allOutputs.find((s) => s.includes("[folded_tool_result") && s.includes(earlyUrl));
				if (!foldedEarly) {
					return sendText(res, "ERROR: expected folded placeholder for early page", id);
				}
				sawFoldedEarlyPage = true;
				const refMatch = foldedEarly.match(/ref="(msg:\d+)"/);
				const ref = refMatch ? refMatch[1] : "";
				// Call history_read around offset 7500 (middle of the 16k page!) AND file_read report.md.
				return sendCalls(
					res,
					[
						{ id: "wh_1", name: HISTORY_READ_TOOL_NAME, args: { ref, offset: 7_200, maxChars: 2_500 } },
						{ id: "wr_1", name: "file_read", args: { path: "report.md" } },
					],
					id,
				);
			}
			if (wrkStep === 7) {
				// Read the ACTUAL LATENCY_MS value delivered by history_read in this HTTP request body!
				const outs = new Map<string, string>();
				for (const x of items) {
					if (x.type === "function_call_output") {
						outs.set(String(x.call_id), typeof x.output === "string" ? x.output : JSON.stringify(x.output));
					}
				}
				const histOut = outs.get("wh_1") ?? "";
				const fileOut = outs.get("wr_1") ?? "";
				const numMatch = histOut.match(/LATENCY_MS=(\d+)/);
				const verMatch = fileOut.match(/version=([a-f0-9]+)/);
				recalledValueSeenByModel = numMatch ? numMatch[1] : "";
				const expectedVersion = verMatch ? verMatch[1] : "";
				return sendCalls(
					res,
					[
						{
							id: "wp_1",
							name: "file_patch",
							args: {
								path: "report.md",
								expectedVersion,
								patch: `*** Begin Patch\n*** Update File: report.md\n@@\n-待补最初数值。\n+最初资料实测 P99=${recalledValueSeenByModel}ms（回读自 ${earlyUrl}）。\n*** End Patch`,
							},
						},
					],
					id,
				);
			}
			return sendText(res, `已补上最初数值 ${recalledValueSeenByModel}ms 并保留备注。`, id);
		});

		const createWorkerBinding = () => ({
			tools: [
				createFileListTool({ readRoots: [docsDir], writeRoots: [outDir] }),
				createFileReadTool({ allowedRoots: [docsDir, outDir] }),
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never" as const,
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
				{
					tool: createFilePatchTool({ allowedWriteRoots: [outDir] }),
					replay: "never" as const,
					requiresApproval: true,
					describeApproval: createFilePatchApprovalDescriber([outDir]),
					getResourceVersion: createFilePatchVersionGetter([outDir]),
				},
				createCalculateTool(),
				createWebFetchTool({ enabled: true, allowedDomains: ["example.org"], fetch: syntheticFetch, resolveHost }),
			],
			model: gw.model,
			authSource: gw.authSource,
			limits: { maxTurns: 12, maxToolCalls: 24 },
		});

		const makeApp = () => {
			const { runtime } = openRuntime({
				dbPath,
				models: gw.models,
				defaultModel: gw.model,
				defaultAuthSource: gw.authSource,
				maxConcurrentRuns: 1,
			});
			const coord = new SecretaryCoordinator({
				runtime,
				capabilities: {
					hasFileList: true,
					hasFileRead: true,
					hasFileWrite: true,
					hasFilePatch: true,
					hasCalculate: true,
					hasWebFetch: true,
					allowedDomains: ["example.org"],
					allowedRootLabels: ["docs"],
					writableRootLabels: ["out"],
				},
				createWorkerBinding,
				secretaryBinding: {
					model: gw.model,
					authSource: gw.authSource,
					limits: { maxTurns: 12, maxToolCalls: 24 },
				},
			});
			const sec = coord.ensureSecretarySession({ id: "sec_e2e" });
			coord.start();
			return { runtime, coord, sec };
		};

		let app = makeApp();
		const approveNext = (rt: any) =>
			new Promise<string>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("Timed out waiting for approval event")), 10_000);
				const unsub = rt.subscribe((ev: any) => {
					if (ev.type === "run.waiting_approval") {
						clearTimeout(timer);
						unsub();
						workerId = ev.sessionId;
						rt.decideApproval(ev.sessionId, String(ev.payload.askId), { approved: true });
						resolve(ev.sessionId);
					}
				});
			});

		const firstApproval = approveNext(app.runtime);
		app.coord.sendUserMessage(app.sec.id, "比较框架并把报告写入 report.md");
		await firstApproval;
		await waitForSettled(app.runtime, app.coord, app.sec.id);

		// User adds remark, then runtime closes & restarts.
		const reportPath = path.join(outDir, "report.md");
		fs.appendFileSync(reportPath, "\n> 用户备注：评审会前请保留此行\n", "utf8");
		app.coord.stop();
		await app.runtime.close();

		app = makeApp();
		app.coord.deliverPending(app.sec.id);
		const secondApproval = approveNext(app.runtime);
		app.coord.sendUserMessage(app.sec.id, "用最初资料中的数值补上依据，保留我的备注");
		await secondApproval;
		await waitForSettled(app.runtime, app.coord, app.sec.id);

		const finalReport = fs.readFileSync(reportPath, "utf8");
		app.coord.stop();
		await app.runtime.close();

		return {
			fetchCalls,
			writeCalls,
			recalledValueSeenByModel,
			sawFoldedEarlyPage,
			sawHistoryReadTool,
			secSawSessionToolsOnly,
			workerHadSessionTool,
			secMaxSessionReadChars,
			finalReport,
		};
	}

	it("links report output dynamically to two different early facts via history_read without re-fetching or rewriting", async () => {
		const runA = await runEarlyFactCase("4819");
		const runB = await runEarlyFactCase("7362");

		for (const [res, expected] of [
			[runA, "4819"],
			[runB, "7362"],
		] as const) {
			expect(res.sawHistoryReadTool).toBe(true);
			expect(res.workerHadSessionTool).toBe(false);
			expect(res.secSawSessionToolsOnly).toBe(true);
			expect(res.sawFoldedEarlyPage).toBe(true);
			expect(res.fetchCalls).toBe(15); // 14 ok + 1 404 ONLY in Run 1; ZERO re-fetch after restart!
			expect(res.writeCalls).toBe(1); // ZERO duplicate file_write!
			expect(res.recalledValueSeenByModel).toBe(expected);
			expect(res.finalReport).toContain(`P99=${expected}ms`);
			expect(res.finalReport).toContain("用户备注：评审会前请保留此行");
			expect(res.secMaxSessionReadChars).toBeLessThanOrEqual(16_000);
		}
	}, 40_000);
});
