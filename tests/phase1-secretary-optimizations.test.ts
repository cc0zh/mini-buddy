import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { AgentMessage, StreamFn } from "../src/engine/index.ts";
import { insertEventTimeViews, partitionEphemeralViews } from "../src/runtime/context-hook.ts";
import { markTrailingTurnView, openRuntime } from "../src/runtime/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";

function makeFakeModel(id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "custom",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	};
}

function makeMockStreamFn(replies: AssistantMessage[]): StreamFn {
	let idx = 0;
	return () => {
		const stream = createAssistantMessageEventStream();
		const msg = replies[idx++];
		queueMicrotask(() => {
			if (!msg) {
				stream.end();
				return;
			}
			stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
			stream.end();
		});
		return stream;
	};
}

function makeAssistantMessage(
	model: Model<Api>,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 12,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

describe("Phase 1: Secretary Core Optimizations", () => {
	it("preserves strict Secretary/Worker role isolation with zero execution tools on Secretary", async () => {
		const model = makeFakeModel("sec-isolated");
		const { runtime } = openRuntime({
			dbPath: ":memory:",
			defaultModel: model,
			defaultAuthSource: "test",
		});

		const streamFn = makeMockStreamFn([
			makeAssistantMessage(
				model,
				[{ type: "toolCall", id: "tc_forbidden_1", name: "calculate", arguments: { expression: "1+1" } }],
				"toolUse",
			),
			makeAssistantMessage(model, [{ type: "text", text: "delegation required" }], "stop"),
		]);

		const coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: {
				hasFileList: true,
				hasFileRead: true,
				hasFileWrite: true,
				hasCalculate: true,
				hasShell: true,
				hasWebFetch: true,
			},
			createWorkerBinding: () => ({ tools: [], model, authSource: "test" }),
			secretaryBinding: { model, authSource: "test", streamFn },
		});

		try {
			const sec = coordinator.ensureSecretarySession({ id: "sec-strict" });
			const sub = coordinator.sendUserMessage(sec.id, "算一下 1+1");
			const done = await runtime.waitForRun(sec.id, sub.runId);
			expect(done?.status).toBe("completed");
			// Secretary must NOT have calculate / file_read / file_list bound: tool call must error as unknown tool
			const msgs = runtime.getHistory(sec.id);
			const toolResults = msgs.filter((m) => m.message.role === "toolResult");
			expect(toolResults).toHaveLength(1);
			expect((toolResults[0]!.message as { isError?: boolean }).isError).toBe(true);
			// System prompt must keep strict role isolation and no toolGroups/fast-path wording
			const sysMsg = msgs.find((m) => m.message.role === "system");
			const sysText = typeof sysMsg?.message.content === "string" ? sysMsg.message.content : "";
			expect(sysText).toContain("你无执行工具");
			expect(sysText).not.toContain("只读快速直答");
			expect(sysText).not.toContain("toolGroups");
		} finally {
			coordinator.stop();
			await runtime.close();
		}
	});

	it("keeps static prefix cache-stable across turns by placing trailing views before the latest boundary", () => {
		const systemMsg: AgentMessage = { role: "system", content: "Static Secretary System Prompt", timestamp: 0 };
		const turn1User: AgentMessage = { role: "user", content: "Turn 1 question", timestamp: 1 };
		const turn1Asst: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Turn 1 answer" }],
			api: "openai-completions",
			provider: "custom",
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
			timestamp: 2,
		};
		const turn2User: AgentMessage = { role: "user", content: "Turn 2 question", timestamp: 3 };

		const ptrView1 = markTrailingTurnView({
			role: "user",
			content: [{ type: "text", text: "[MEMORY_POINTERS]\n- decisions/a.md" }],
			timestamp: 0,
		});
		const ptrView2 = markTrailingTurnView({
			role: "user",
			content: [{ type: "text", text: "[MEMORY_POINTERS]\n- preferences/b.md" }],
			timestamp: 0,
		});

		const p1 = partitionEphemeralViews([ptrView1]);
		expect(p1.prefixViews).toHaveLength(0);
		expect(p1.trailingViews).toHaveLength(1);

		const res1 = insertEventTimeViews([systemMsg, turn1User], p1.prefixViews, p1.timeViews, undefined, {
			trailingViews: p1.trailingViews,
		});
		// System prompt stays at index 0, trailing view sits right before turn1User
		expect(res1.messages[0]).toBe(systemMsg);
		expect(res1.messages[1]).toBe(ptrView1);
		expect(res1.messages[2]).toBe(turn1User);

		const p2 = partitionEphemeralViews([ptrView2]);
		const res2 = insertEventTimeViews(
			[systemMsg, turn1User, turn1Asst, turn2User],
			p2.prefixViews,
			p2.timeViews,
			undefined,
			{ trailingViews: p2.trailingViews },
		);
		// Prefix [systemMsg, turn1User, turn1Asst] is completely untouched!
		expect(res2.messages.slice(0, 3)).toEqual([systemMsg, turn1User, turn1Asst]);
		expect(res2.messages[3]).toBe(ptrView2);
		expect(res2.messages[4]).toBe(turn2User);
	});

	it("coalesces sibling Worker completions within siblingCoalesceWindowMs into a single aggregated batch notice", async () => {
		const model = makeFakeModel("sec-agg");
		const { runtime } = openRuntime({
			dbPath: ":memory:",
			defaultModel: model,
			defaultAuthSource: "test",
		});

		const deliveredBatches: Array<{ batchSize?: number; promptText?: string }> = [];
		const secStreamFn = makeMockStreamFn([
			makeAssistantMessage(
				model,
				[
					{
						type: "toolCall",
						id: "tc_w1",
						name: "session_create",
						arguments: { title: "Worker A", task: "Do part A", endTurn: true },
					},
					{
						type: "toolCall",
						id: "tc_w2",
						name: "session_create",
						arguments: { title: "Worker B", task: "Do part B", endTurn: true },
					},
				],
				"toolUse",
			),
			makeAssistantMessage(model, [{ type: "text", text: "Combined report for A and B." }], "stop"),
		]);

		let workerIndex = 0;
		const coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => {
				const myIdx = ++workerIndex;
				return {
					tools: [],
					model,
					authSource: "test",
					streamFn: makeMockStreamFn([
						makeAssistantMessage(model, [{ type: "text", text: `Result from worker ${myIdx}` }], "stop"),
					]),
				};
			},
			secretaryBinding: { model, authSource: "test", streamFn: secStreamFn },
			siblingCoalesceWindowMs: 150,
			onDelivery: (summary) => {
				for (const d of summary.delivered) {
					const run = runtime.getRun(d.parentSessionId, d.parentRunId);
					deliveredBatches.push({ batchSize: d.batchSize, promptText: run?.promptText });
				}
			},
		});

		try {
			const sec = coordinator.ensureSecretarySession({ id: "sec-agg" });
			coordinator.start();
			const sub = coordinator.sendUserMessage(sec.id, "Run A and B in parallel");
			await runtime.waitForRun(sec.id, sub.runId);

			const workers = runtime.listSessions({ parentSessionId: sec.id, role: "worker" });
			expect(workers).toHaveLength(2);
			for (const w of workers) {
				const r = runtime.listRuns(w.id)[0]!;
				await runtime.waitForRun(w.id, r.id);
			}

			// Wait briefly for coalesced delivery to submit & finish
			await new Promise((r) => setTimeout(r, 250));
			const noticeRuns = runtime.listRuns(sec.id).filter((r) => r.inputKind === "notice");
			expect(noticeRuns).toHaveLength(1);
			await runtime.waitForRun(sec.id, noticeRuns[0]!.id);
			expect(deliveredBatches.some((b) => b.batchSize === 2)).toBe(true);
			expect(noticeRuns[0]!.promptText).toContain("aggregatedSummary");
		} finally {
			coordinator.stop();
			await runtime.close();
		}
	});
});
