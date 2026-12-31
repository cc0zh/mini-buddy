import path from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { createReadOnlyFoldStrategy } from "../src/context/index.ts";
import type { AgentMessage } from "../src/engine/index.ts";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { attachContextHooks, insertEphemeralViews, partitionEphemeralViews } from "../src/runtime/context-hook.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { buildTimeContextViewText, Scheduler, TIME_CONTEXT_VIEW_PREFIX } from "../src/scheduler/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";
import { startJsonGateway } from "./helpers/loopback.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { sendCalls, sendText } from "./helpers/responses.ts";

function mkAssistant(
	calls: Array<{ id: string; name: string; args?: Record<string, any> }>,
	ts = 1,
	usageInput = 0,
): AssistantMessage {
	return {
		role: "assistant",
		content: calls.map((c) => ({ type: "toolCall" as const, id: c.id, name: c.name, arguments: c.args ?? {} })),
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

function mkToolResult(
	toolCallId: string,
	toolName: string,
	text: string,
	opts?: { isError?: boolean; details?: any; timestamp?: number },
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		details: opts?.details,
		isError: opts?.isError ?? false,
		timestamp: opts?.timestamp ?? 2,
	};
}

function sendCompletionsSse(
	res: import("node:http").ServerResponse,
	items: Array<
		{ type: "text"; text: string } | { type: "call"; id: string; name: string; args: Record<string, unknown> }
	>,
	id: string,
) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	const base = { id: `chatcmpl_${id}`, object: "chat.completion.chunk", created: 1700000000, model: "mock" };
	const text = items
		.filter((x): x is { type: "text"; text: string } => x.type === "text")
		.map((x) => x.text)
		.join("");
	if (text) {
		res.write(
			`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`,
		);
	}
	const calls = items.filter(
		(x): x is { type: "call"; id: string; name: string; args: Record<string, unknown> } => x.type === "call",
	);
	calls.forEach((c, i) => {
		res.write(
			`data: ${JSON.stringify({
				...base,
				choices: [
					{
						index: 0,
						delta: {
							...(i === 0 ? { role: "assistant" } : {}),
							tool_calls: [
								{
									index: i,
									id: c.id,
									type: "function",
									function: { name: c.name, arguments: JSON.stringify(c.args) },
								},
							],
						},
						finish_reason: null,
					},
				],
			})}\n\n`,
		);
	});
	res.write(
		`data: ${JSON.stringify({
			...base,
			choices: [{ index: 0, delta: {}, finish_reason: calls.length > 0 ? "tool_calls" : "stop" }],
			usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 },
		})}\n\n`,
	);
	res.write("data: [DONE]\n\n");
	res.end();
}

function wireItems(api: "openai-responses" | "openai-completions", body: Record<string, any>): any[] {
	if (api === "openai-completions") return body.messages ?? [];
	const out: any[] = [];
	if (body.instructions) out.push({ role: "system", content: body.instructions });
	for (const x of body.input ?? []) out.push(x);
	return out;
}

function commonPrefixCount(a: any[], b: any[]): number {
	const n = Math.min(a.length, b.length);
	let i = 0;
	for (; i < n; i++) {
		if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) break;
	}
	return i;
}

async function waitForSecWorkers(runtime: any, coord: SecretaryCoordinator, secId: string) {
	for (let i = 0; i < 80; i++) {
		coord.deliverPending(secId);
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
			const d = coord.deliverPending(secId);
			if (d.delivered.length === 0) break;
		}
	}
}

describe("Cache-aware context stability", () => {
	it.each(["openai-responses", "openai-completions"] as const)(
		"keeps CURRENT_TIME_VIEW at tail as non-user ephemeral view with exact seconds and zero clock-driven prefix rewrites (%s)",
		async (api) => {
			const dir = makeTempDir(`mb-cache-time-${api}-`);
			const dbPath = path.join(dir, "state.sqlite");
			let now = Date.parse("2026-10-01T10:00:00.000Z");
			let step = 0;

			const gw = await startJsonGateway((body, res, idx) => {
				now += 1_000;
				const isSec = JSON.stringify(body.tools ?? []).includes("session_create");
				if (!isSec) {
					return api === "openai-completions"
						? sendCompletionsSse(res, [{ type: "text", text: "WORKER_OK_42" }], `w_${idx}`)
						: sendText(res, "WORKER_OK_42", `w_${idx}`);
				}
				step++;
				if (step === 1) {
					return api === "openai-completions"
						? sendCompletionsSse(
								res,
								[{ type: "call", id: "sc_1", name: "session_create", args: { title: "W1", task: "Check" } }],
								`s_${idx}`,
							)
						: sendCalls(
								res,
								[{ id: "sc_1", name: "session_create", args: { title: "W1", task: "Check" } }],
								`s_${idx}`,
							);
				}
				return api === "openai-completions"
					? sendCompletionsSse(res, [{ type: "text", text: "DONE" }], `s_${idx}`)
					: sendText(res, "DONE", `s_${idx}`);
			});
			onTestFinished(() => gw.close());

			const provider = createCustomOpenAIProvider({
				id: "mock-cache",
				modelId: "mock-m",
				apiKeyEnv: "MOCK_KEY",
				baseUrl: gw.baseUrl,
				api,
				contextWindow: 128_000,
				maxTokens: 4_096,
			});
			const models = createModelRegistry({ env: { MOCK_KEY: "sk-local" }, providers: [provider] });
			const { model, authSource } = await selectConfiguredModel(models, {
				provider: "mock-cache",
				modelId: "mock-m",
			});

			const { runtime } = openRuntime({
				dbPath,
				models,
				defaultModel: model,
				defaultAuthSource: authSource,
				now: () => now,
			});
			onTestFinished(() => runtime.close());
			const scheduler = new Scheduler(runtime.getDatabase(), {
				now: () => now,
				defaultTimezone: "Asia/Shanghai",
				onNotify: () => true,
			});
			const coord = new SecretaryCoordinator({
				runtime,
				capabilities: { hasFileRead: false, hasCalculate: false, schedulerEnabled: true },
				secretaryBinding: { model, authSource },
				createWorkerBinding: () => ({ model, authSource, tools: [] }),
				scheduler,
			});
			const sec = coord.ensureSecretarySession({ id: "sec_time" });
			coord.sendUserMessage(sec.id, "委派检查并汇报。");
			await waitForSecWorkers(runtime, coord, sec.id);

			const secReqs = gw.requests.filter((r) => JSON.stringify(r.tools ?? []).includes("session_create"));
			expect(secReqs.length).toBeGreaterThanOrEqual(2);

			const seenTimes = new Set<string>();
			for (const r of secReqs) {
				const items = wireItems(api, r);
				const tail = items[items.length - 1];
				// Kept as role="user" with explicit non-user header because pi-ai collapses
				// non-leading role="system" into instructions/messages[0] when supportsMidConvoSystemMessages is unset.
				expect(tail.role).toBe("user");
				const tailText = typeof tail.content === "string" ? tail.content : JSON.stringify(tail.content);
				expect(tailText).toContain(TIME_CONTEXT_VIEW_PREFIX);
				expect(tailText).toContain("Asia/Shanghai");
				seenTimes.add(tailText);
				if (items.length > 2) {
					expect(JSON.stringify(items[1])).not.toContain(TIME_CONTEXT_VIEW_PREFIX);
				}
			}
			expect(seenTimes.size).toBe(secReqs.length);

			for (let i = 1; i < secReqs.length; i++) {
				const prev = wireItems(api, secReqs[i - 1]!);
				const cur = wireItems(api, secReqs[i]!);
				expect(commonPrefixCount(prev, cur)).toBe(prev.length - 1);
				expect(JSON.stringify(secReqs[i]!.tools)).toBe(JSON.stringify(secReqs[i - 1]!.tools));
			}

			const persisted = runtime.getHistory(sec.id);
			expect(
				persisted.some((m) => m.role === "user" && JSON.stringify(m.message).includes("CURRENT_TIME_VIEW")),
			).toBe(false);
		},
	);

	it("keeps multi-worker session_read stable below pressure, separates overview vs recall keys, enriches folded stubs, and protects pendingRequests", () => {
		const makeOverview = (
			sid: string,
			runId: string,
			status: string,
			outcome: string,
			bodyMarker: string,
			pending: any[] = [],
		) =>
			JSON.stringify({
				ok: true,
				mode: "overview",
				sessionId: sid,
				latestRunId: runId,
				runs: [
					{
						runId,
						isLatest: true,
						status,
						outcome,
						currentlyDeliverable: outcome === "ready_for_review",
						outputRef: "msg:99",
						executionFacts: { openGaps: ["missing footnote"] },
						deliveredArtifacts: [{ path: "out/report.md", kind: "write" }],
						resultText: `${bodyMarker} ${"中文数据核对🚀 ".repeat(400)}`,
					},
				],
				toolExecutions: [],
				pendingRequests: pending,
				approvalOutcomes: [],
				steerInputs: [],
				omissions: { truncated: false },
			});
		const makeRecall = (sid: string, ref: string, offset: number, marker: string) =>
			JSON.stringify({
				ok: true,
				mode: "recall",
				recallMode: "page",
				sessionId: sid,
				ref,
				offset,
				totalChars: 12_000,
				hasMore: offset === 0,
				text: `${marker} ${"细节段落".repeat(1_200)}`,
			});

		const srOverview = mkToolResult(
			"sr_ov",
			"session_read",
			makeOverview("wrk_1", "r1", "completed", "ready_for_review", "HEAD_OV"),
		);
		const srPage0 = mkToolResult("sr_p0", "session_read", makeRecall("wrk_1", "msg:99", 0, "MID_P0"));
		const srPage1 = mkToolResult("sr_p1", "session_read", makeRecall("wrk_1", "msg:99", 4000, "TAIL_P1"));
		const srPending = mkToolResult(
			"sr_pend",
			"session_read",
			makeOverview("wrk_2", "r2", "waiting_approval", "partial", "PENDING_SECRET", [
				{ id: "ask_1", kind: "approval" },
			]),
		);
		const msgs: AgentMessage[] = [
			{ role: "system", content: "SYS", timestamp: 0 },
			{ role: "user", content: "compare", timestamp: 1 },
			mkAssistant([{ id: "sr_ov", name: "session_read" }], 2),
			srOverview,
			mkAssistant([{ id: "sr_p0", name: "session_read" }], 3),
			srPage0,
			mkAssistant([{ id: "sr_p1", name: "session_read" }], 4),
			srPage1,
			mkAssistant([{ id: "sr_pend", name: "session_read" }], 5),
			srPending,
			mkAssistant([{ id: "c1", name: "session_list" }], 6),
			mkToolResult("c1", "session_list", JSON.stringify({ workers: ["wrk_1", "wrk_2"] })),
		];
		const refMap = new Map<AgentMessage, { ref: string; messageId: number }>([
			[srOverview, { ref: "msg:10", messageId: 10 }],
			[srPage0, { ref: "msg:11", messageId: 11 }],
			[srPage1, { ref: "msg:12", messageId: 12 }],
			[srPending, { ref: "msg:13", messageId: 13 }],
		]);
		const strat = createReadOnlyFoldStrategy();

		const normal = strat.transform({
			sessionId: "sec_1",
			role: "secretary",
			messages: msgs,
			model: { contextWindow: 128_000, maxTokens: 4_096 },
			canRecall: true,
			resolveToolResultRef: (m) => refMap.get(m),
		});
		expect(normal.stats.foldedCount).toBe(0);
		expect(normal.decisions?.find((d) => d.toolCallId === "sr_ov")?.reason).toBe("cache_stable_normal");
		expect(normal.decisions?.find((d) => d.toolCallId === "sr_ov")?.supersededBy).toBeUndefined();
		expect(normal.decisions?.find((d) => d.toolCallId === "sr_p0")?.supersededBy).toBeUndefined();

		const tight = strat.transform({
			sessionId: "sec_1",
			role: "secretary",
			messages: msgs,
			model: { contextWindow: 12_000, maxTokens: 1_024 },
			pressureOverride: "tight",
			canRecall: true,
			resolveToolResultRef: (m) => refMap.get(m),
		});
		const foldedOvText = ((tight.messages[3] as ToolResultMessage).content[0] as { type: "text"; text: string }).text;
		expect(foldedOvText).toContain("[folded_tool_result");
		expect(foldedOvText).toContain('latestStatus="completed"');
		expect(foldedOvText).toContain('latestOutcome="ready_for_review"');
		expect(foldedOvText).toContain('outputRef="msg:99"');
		expect(foldedOvText).toContain('artifactPaths="out/report.md"');
		expect(foldedOvText).toContain("openGapCount=1");

		const pendingText = ((tight.messages[9] as ToolResultMessage).content[0] as { type: "text"; text: string }).text;
		expect(pendingText).toContain("PENDING_SECRET");
		expect(pendingText).not.toContain("[folded_tool_result");

		const srOverview2 = mkToolResult(
			"sr_ov2",
			"session_read",
			makeOverview("wrk_1", "r2", "completed", "ready_for_review", "HEAD_OV2"),
		);
		refMap.set(srOverview2, { ref: "msg:20", messageId: 20 });
		const withOv2 = strat.transform({
			sessionId: "sec_1",
			role: "secretary",
			messages: [...msgs, mkAssistant([{ id: "sr_ov2", name: "session_read" }], 7), srOverview2],
			model: { contextWindow: 128_000, maxTokens: 4_096 },
			canRecall: true,
			resolveToolResultRef: (m) => refMap.get(m),
		});
		expect(withOv2.decisions?.find((d) => d.toolCallId === "sr_ov")?.supersededBy).toBe("msg:20");
		expect(withOv2.decisions?.find((d) => d.toolCallId === "sr_p0")?.supersededBy).toBeUndefined();
		expect(withOv2.decisions?.find((d) => d.toolCallId === "sr_p1")?.supersededBy).toBeUndefined();
	});

	it("keeps already-folded refs stably folded across consecutive notice runs in the same session (low window)", async () => {
		const dir = makeTempDir("mb-cache-cross-run-");
		const dbPath = path.join(dir, "state.sqlite");
		let now = Date.parse("2026-10-01T10:00:00.000Z");
		let secStep = 0;
		const bigBody = `HEAD_MARKER\n${"中文对比明细🚀。".repeat(280)}\nTAIL_MARKER`;

		const gw = await startJsonGateway((body, res, idx) => {
			now += 1_000;
			const isSec = JSON.stringify(body.tools ?? []).includes("session_create");
			if (!isSec) return sendText(res, bigBody, `w_${idx}`);
			secStep++;
			if (secStep === 1) {
				return sendCalls(
					res,
					[
						{ id: "sc0", name: "session_create", args: { title: "W0", task: "T0" } },
						{ id: "sc1", name: "session_create", args: { title: "W1", task: "T1" } },
						{ id: "sc2", name: "session_create", args: { title: "W2", task: "T2" } },
					],
					`s_${idx}`,
				);
			}
			const wids = [...new Set([...JSON.stringify(body.input ?? []).matchAll(/wrk_[a-f0-9]+/g)].map((m) => m[0]))];
			if (secStep === 2 && wids[0]) {
				return sendCalls(
					res,
					[{ id: "sr0", name: "session_read", args: { sessionId: wids[0], includeMessages: true } }],
					`s_${idx}`,
				);
			}
			if (secStep === 3 && wids[1]) {
				return sendCalls(
					res,
					[{ id: "sr1", name: "session_read", args: { sessionId: wids[1], includeMessages: true } }],
					`s_${idx}`,
				);
			}
			if (secStep === 4 && wids[2]) {
				return sendCalls(
					res,
					[{ id: "sr2", name: "session_read", args: { sessionId: wids[2], includeMessages: true } }],
					`s_${idx}`,
				);
			}
			return sendText(res, "ACK", `s_${idx}`);
		});
		onTestFinished(() => gw.close());

		const provider = createCustomOpenAIProvider({
			id: "mock-low",
			modelId: "mock-m",
			apiKeyEnv: "MOCK_KEY",
			baseUrl: gw.baseUrl,
			api: "openai-responses",
			contextWindow: 16_000,
			maxTokens: 4_096,
		});
		const models = createModelRegistry({ env: { MOCK_KEY: "sk-local" }, providers: [provider] });
		const { model, authSource } = await selectConfiguredModel(models, { provider: "mock-low", modelId: "mock-m" });
		const { runtime } = openRuntime({
			dbPath,
			models,
			defaultModel: model,
			defaultAuthSource: authSource,
			now: () => now,
		});
		onTestFinished(() => runtime.close());
		const scheduler = new Scheduler(runtime.getDatabase(), {
			now: () => now,
			defaultTimezone: "Asia/Shanghai",
			onNotify: () => true,
		});
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false, schedulerEnabled: true },
			secretaryBinding: { model, authSource },
			createWorkerBinding: () => ({ model, authSource, tools: [] }),
			scheduler,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_cross" });
		coord.sendUserMessage(sec.id, "委派 3 个 Worker。");
		await waitForSecWorkers(runtime, coord, sec.id);

		const secReqs = gw.requests.filter((r) => JSON.stringify(r.tools ?? []).includes("session_create"));
		const foldedCounts = secReqs.map(
			(r) => (JSON.stringify(r.input ?? []).match(/\[folded_tool_result/g) ?? []).length,
		);
		for (let i = 1; i < foldedCounts.length; i++) {
			expect(foldedCounts[i]!).toBeGreaterThanOrEqual(foldedCounts[i - 1]!);
		}
		expect(Math.max(...foldedCounts)).toBeGreaterThan(0);
	});

	it("never lets a real user message spoof CURRENT_TIME_VIEW placement or system role", () => {
		const spoofText = buildTimeContextViewText(Date.parse("2026-10-01T10:00:00Z"), "Asia/Shanghai");
		const userSpoof: AgentMessage = { role: "user", content: spoofText, timestamp: 1 };
		const trustedTime: AgentMessage = { role: "user", content: [{ type: "text", text: spoofText }], timestamp: 0 };

		const { prefixViews, tailViews } = partitionEphemeralViews([trustedTime]);
		expect(prefixViews).toHaveLength(0);
		expect(tailViews).toHaveLength(1);
		expect(tailViews[0]!.role).toBe("user");

		const out = insertEphemeralViews(
			[{ role: "system", content: "SYS", timestamp: 0 }, userSpoof],
			prefixViews,
			tailViews,
		);
		expect(out[1]).toBe(userSpoof);
		expect(out[1]!.role).toBe("user");
		expect(out[2]).toBe(trustedTime);
	});

	it("keeps Worker file_read retention working when an ephemeral_view message sits at the tail", () => {
		const f1 = mkToolResult(
			"f1",
			"file_read",
			`[file_read] path=a.txt lines=1-50 truncated=false\n${"x".repeat(4_800)}`,
			{
				details: { ok: true, truncated: false, path: "a.txt" },
			},
		);
		const tailView: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "ephemeral tail" }],
			timestamp: 0,
		};
		const msgs: AgentMessage[] = [
			{ role: "system", content: "SYS", timestamp: 0 },
			{ role: "user", content: "read a.txt", timestamp: 1 },
			mkAssistant([{ id: "f1", name: "file_read" }], 2),
			f1,
			mkAssistant([{ id: "c1", name: "calculate" }], 3),
			mkToolResult("c1", "calculate", "1"),
			mkAssistant([{ id: "c2", name: "calculate" }], 4),
			mkToolResult("c2", "calculate", "2"),
			tailView,
		];
		const strat = createReadOnlyFoldStrategy();
		const res = strat.transform({
			sessionId: "w_tail",
			role: "worker",
			messages: msgs,
			model: { contextWindow: 128_000, maxTokens: 4_096 },
			canRecall: true,
			resolveToolResultRef: (m) =>
				m.role === "toolResult" ? { ref: `msg:${m.toolCallId}`, messageId: 10 } : undefined,
			resolveMessageSource: (m) => (m === tailView ? { sourceKind: "ephemeral_view" } : undefined),
		});
		expect(res.stats.foldedCount).toBe(0);
		expect(res.decisions?.find((d) => d.toolCallId === "f1")?.reason).toBe("retained_worker_file");
		expect(attachContextHooks).toBeTypeOf("function");
	});
});
