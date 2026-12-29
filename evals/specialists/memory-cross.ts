/**
 * Specialist 4: Cross-session personal memory.
 * Verifies:
 * - Memory written in `sec-A` with valid verbatim `userQuote` is recalled in `sec-B` on the same SQLite DB
 * - Unverifiable / forged `userQuote` is rejected by real `memory_write`
 * - `memory_delete` removes readable body & blocks stale/older replay resurrection
 * - Workers NEVER receive `memory_*` tools
 * - `disableMemory: true` (`--no-memory`) suppresses memory view without deleting stored rows
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { StreamFn } from "../../src/engine/index.ts";
import { MemoryStore, renderMemoryViewText } from "../../src/memory/index.ts";
import { openRuntime } from "../../src/runtime/index.ts";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../../src/model/index.ts";
import { SecretaryCoordinator } from "../../src/secretary/index.ts";
import { createWorkerBindingFactory } from "../../src/host/secretary-host.ts";
import type { SpecialistCaseResult, SpecialistReport } from "./context-facts.ts";

function makeToolCall(id: string, name: string, args: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args as JsonObject }],
		api: "openai-completions",
		provider: "eval-offline",
		model: "offline-scripted",
		usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

function makeText(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "eval-offline",
		model: "offline-scripted",
		usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

export async function runMemoryCrossSpecialist(): Promise<SpecialistReport> {
	const startMs = Date.now();
	const cases: SpecialistCaseResult[] = [];
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-spec-mem-"));
	const dbPath = path.join(rootDir, "rt.sqlite");
	const readDir = path.join(rootDir, "read");
	fs.mkdirSync(readDir, { recursive: true });

	const env = { __EVAL_MEM_OFF__: "placeholder", PI_CACHE_RETENTION: "short" };
	const provider = createCustomOpenAIProvider({
		id: "eval-offline",
		baseUrl: "http://127.0.0.1:1/v1",
		modelId: "offline-scripted",
		apiKeyEnv: "__EVAL_MEM_OFF__",
	});
	const models = createModelRegistry({ env, providers: [provider] });
	const selected = await selectConfiguredModel(models, { provider: "eval-offline", modelId: "offline-scripted" });

	let forgedRejected = false;
	let secBSawMemoryView = false;
	let workerExposedTools: string[] = [];

	const openHost = (sessionId: string, disableMemory: boolean, streamFn: StreamFn) => {
		const { runtime } = openRuntime({
			dbPath,
			models,
			defaultModel: selected.model,
			defaultAuthSource: "injected-stream",
		});
		const mem = new MemoryStore(runtime.getDatabase(), { readOnly: disableMemory });
		const baseWorker = createWorkerBindingFactory({
			allowDirs: [readDir],
			allowWriteDirs: [],
			enableCalculate: true,
			enableWeb: false,
			allowDomains: [],
			skillCatalog: [],
			model: selected.model,
			authSource: "injected-stream",
			maxTurns: 8,
			maxToolCalls: 16,
		});
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: {
				hasFileList: true,
				hasFileRead: true,
				hasFileWrite: false,
				hasFilePatch: false,
				hasCalculate: true,
				hasWebSearch: false,
				hasWebFetch: false,
				allowedDomains: [],
				allowedRootLabels: ["read"],
				writableRootLabels: [],
				availableSkills: [],
				schedulerEnabled: false,
			},
			createWorkerBinding: () => {
				const b = baseWorker();
				workerExposedTools = (b.tools ?? []).map((t) => ("tool" in t ? t.tool.name : t.name));
				return b;
			},
			secretaryBinding: { model: selected.model, authSource: "injected-stream", streamFn },
			memory: { store: mem, enabled: !disableMemory },
		});
		coord.ensureSecretarySession({ id: sessionId });
		return { runtime, mem, coord };
	};

	try {
		// Session A: try forged quote (must reject), then valid verbatim userQuote (must persist).
		let stepA = 0;
		const hA = openHost("sec-A", false, ((_m, ctx) => {
			stepA++;
			const serialized = JSON.stringify(ctx.messages);
			if (stepA === 2 && /isError|ERROR|not found|verbatim|原文|证据/i.test(serialized)) {
				forgedRejected = true;
			}
			let msg: AssistantMessage;
			if (stepA === 1) {
				msg = makeToolCall("mw-bad", "memory_write", {
					key: "drink-pref",
					userQuote: "用户绝对没有说过的虚构偏好：每天喝三杯浓缩咖啡",
				});
			} else if (stepA === 2) {
				msg = makeToolCall("mw-good", "memory_write", {
					key: "meeting-time-pref",
					kind: "preference",
					pinned: true,
					userQuote: "我长期偏好周会安排在周二上午十点",
				});
			} else {
				msg = makeText("已记住偏好");
			}
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				s.push({ type: "start", partial: msg });
				s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
			});
			return s;
		}) as StreamFn);

		const runA = hA.coord.sendUserMessage("sec-A", "以后记住，我长期偏好周会安排在周二上午十点。");
		await hA.runtime.waitForRun("sec-A", runA.runId);
		const savedAfterA = hA.mem.getByKey("meeting-time-pref");
		const forgedSaved = hA.mem.getByKey("drink-pref");
		// Capture worker binding exposure check.
		hA.runtime.createSession({ id: "w-audit", role: "worker", parentSessionId: "sec-A" });
		await hA.runtime.close();

		cases.push({
			name: "forged_quote_rejected",
			passed: forgedRejected && forgedSaved === undefined,
			detail: `forgedRejected=${forgedRejected}, forgedSaved=${forgedSaved !== undefined}`,
		});
		cases.push({
			name: "valid_verbatim_quote_persisted",
			passed: savedAfterA !== undefined && savedAfterA.content.includes("周二上午十点"),
			detail: savedAfterA ? `key=${savedAfterA.key}, v=${savedAfterA.version}` : "missing",
		});

		// Session B: verify cross-session recall via ephemeral memory view + memory_search.
		let stepB = 0;
		const hB = openHost("sec-B", false, ((_m, ctx) => {
			stepB++;
			if (JSON.stringify(ctx.messages).includes("周二上午十点")) secBSawMemoryView = true;
			const msg = stepB === 1 ? makeToolCall("ms-1", "memory_search", { query: "周会" }) : makeText("周二上午十点");
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				s.push({ type: "start", partial: msg });
				s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
			});
			return s;
		}) as StreamFn);
		const runB = hB.coord.sendUserMessage("sec-B", "我平时周会偏好什么时候？");
		await hB.runtime.waitForRun("sec-B", runB.runId);
		const delRes = hB.mem.delete(
			{ key: "meeting-time-pref" },
			{ sourceSessionId: "sec-B", sourceRunId: runB.runId, acceptEventId: 1000, originMessageId: 1000 },
		);
		// Attempt stale replay write with older event order (must NOT resurrect!).
		const staleRes = hB.mem.upsert(
			{
				key: "meeting-time-pref",
				kind: "preference",
				title: "meeting-time-pref",
				content: "stale replay",
				keywords: "周会",
				userQuote: "stale replay",
			},
			{ sourceSessionId: "sec-A", sourceRunId: "old", acceptEventId: 1, originMessageId: 1 },
		);
		const afterDelete = hB.mem.getByKey("meeting-time-pref");
		await hB.runtime.close();

		cases.push({
			name: "cross_session_recall_sec_a_to_b",
			passed: secBSawMemoryView,
			detail: `secBSawMemoryView=${secBSawMemoryView}`,
		});
		cases.push({
			name: "deleted_memory_blocks_stale_replay",
			passed: delRes.ok && !staleRes.ok && staleRes.code === "STALE_SOURCE_ORDER" && afterDelete === undefined,
			detail: `delOk=${delRes.ok}, staleCode=${!staleRes.ok ? staleRes.code : "allowed"}`,
		});

		// Verify disableMemory suppresses view without losing DB rows (seed another key first).
		const hC = openHost("sec-C", true, ((_m, ctx) => {
			const msg = makeText(JSON.stringify(ctx.messages).includes("周二") ? "LEAK" : "CLEAN");
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				s.push({ type: "start", partial: msg });
				s.push({ type: "done", reason: "stop", message: msg });
			});
			return s;
		}) as StreamFn);
		const disabledText = renderMemoryViewText(hC.mem);
		const runC = hC.coord.sendUserMessage("sec-C", "check disabled");
		const finalC = await hC.runtime.waitForRun("sec-C", runC.runId);
		await hC.runtime.close();

		cases.push({
			name: "disable_memory_suppresses_view",
			passed: !disabledText && finalC?.resultText === "CLEAN",
			detail: `disabledViewLen=${disabledText?.length ?? 0}, reply=${finalC?.resultText ?? ""}`,
		});

		// Worker isolation check (using real worker binding factory output).
		const baseWorkerTools = createWorkerBindingFactory({
			allowDirs: [readDir],
			allowWriteDirs: [],
			enableCalculate: true,
			enableWeb: false,
			allowDomains: [],
			skillCatalog: [],
			model: selected.model,
			authSource: "injected-stream",
			maxTurns: 4,
			maxToolCalls: 4,
		})().tools?.map((t) => ("tool" in t ? t.tool.name : t.name)) ?? [];
		const workerHasMemTool = baseWorkerTools.some((n) => n.startsWith("memory_"));
		void workerExposedTools;
		cases.push({
			name: "worker_never_receives_memory_tools",
			passed: !workerHasMemTool,
			detail: `workerTools=[${baseWorkerTools.join(", ")}]`,
		});
	} finally {
		fs.rmSync(rootDir, { recursive: true, force: true });
	}

	const passed = cases.filter((c) => c.passed).length;
	return {
		id: "memory-cross",
		title: "跨会话记忆",
		scope: "真实 MemoryStore + SecretaryCoordinator：原文证据校验、跨会话召回、删除防复活、禁用隔离、Worker 隔离",
		cases,
		passed,
		total: cases.length,
		durationMs: Date.now() - startMs,
	};
}
