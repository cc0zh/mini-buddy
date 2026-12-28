import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { StreamFn } from "../src/engine/index.ts";
import { MemoryStore } from "../src/memory/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { deletePersonalMemory, SecretaryCoordinator } from "../src/secretary/index.ts";

const TEST_MODEL = {
	id: "mock-model",
	name: "Mock Model",
	api: "openai-responses" as const,
	provider: "mock",
	baseUrl: "",
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
};

function makeAssistantMessage(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) {
	return {
		role: "assistant" as const,
		content,
		api: TEST_MODEL.api,
		provider: TEST_MODEL.provider,
		model: TEST_MODEL.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function makeControlledStream(
	handler: (ctx: Parameters<StreamFn>[1], callIdx: number) => AssistantMessage | Promise<AssistantMessage>,
): StreamFn {
	let idx = 0;
	return (_model, context) => {
		const currentIdx = idx++;
		const stream = createAssistantMessageEventStream();
		void (async () => {
			try {
				const finalMessage = await handler(context, currentIdx);
				const partial: AssistantMessage = { ...finalMessage, content: [] };
				stream.push({ type: "start", partial });
				stream.push({
					type: "done",
					reason: finalMessage.stopReason as "stop" | "toolUse" | "length",
					message: finalMessage,
				});
				stream.end();
			} catch (err) {
				stream.push({
					type: "error",
					reason: "error",
					error: makeAssistantMessage(
						[{ type: "text", text: err instanceof Error ? err.message : String(err) }],
						"error",
					),
				});
				stream.end();
			}
		})();
		return stream;
	};
}

function createHarness(streamFn: StreamFn) {
	const { runtime } = openRuntime({
		dbPath: ":memory:",
		defaultModel: TEST_MODEL,
		defaultAuthSource: "mock",
		streamFn,
		defaultLimits: { maxTurns: 10, maxToolCalls: 20 },
	});
	const store = new MemoryStore(runtime.getDatabase(), {
		redactText: (t, max) => runtime.getRedactor().text(t, max),
	});
	const coordinator = new SecretaryCoordinator({
		runtime,
		capabilities: { hasFileRead: false, hasCalculate: false },
		createWorkerBinding: () => ({ tools: [], model: TEST_MODEL, authSource: "mock", streamFn }),
		secretaryBinding: { model: TEST_MODEL, authSource: "mock", streamFn },
		memory: { store, enabled: true },
	});
	coordinator.start();
	const sec = coordinator.ensureSecretarySession({ id: "sec-order" });
	return {
		runtime,
		store,
		coordinator,
		sec,
		close: async () => {
			coordinator.stop();
			await runtime.close();
		},
	};
}

function waitForRunStatus(
	runtime: ReturnType<typeof openRuntime>["runtime"],
	secId: string,
	runId: string,
	target: readonly string[],
	timeoutMs = 10_000,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const check = () => {
			const r = runtime.getRun(secId, runId);
			if (r && target.includes(r.status)) {
				unsub();
				clearTimeout(timer);
				resolve();
			}
		};
		const timer = setTimeout(() => {
			unsub();
			reject(new Error(`Timed out waiting for run ${runId} to reach ${target.join("|")}`));
		}, timeoutMs);
		const unsub = runtime.subscribe(() => check());
		check();
	});
}

describe("M6 same-run evidence ordering (steer / answer vs direct delete)", () => {
	it.each([
		{ before: true, same: false, restored: false },
		{ before: false, same: false, restored: false },
		{ before: false, same: true, restored: true },
	])(
		"uses only the matching delivered input (before delete=$before, repeated text=$same)",
		async ({ before, same, restored }) => {
			const key = "pref/language";
			const quote = "默认用中文";
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const receipts = new Map<string, string>();
			const app = createHarness(
				makeControlledStream(async (ctx, idx) => {
					for (const m of ctx.messages) {
						if (m.role === "toolResult") receipts.set(m.toolCallId, JSON.stringify(m.details));
					}
					if (!idx) {
						started.resolve();
						await release.promise;
					}
					if (idx < 2)
						return makeAssistantMessage(
							[
								{
									type: "toolCall",
									id: `write_${idx}`,
									name: "memory_write",
									arguments: { key, userQuote: quote },
								},
							],
							"toolUse",
						);
					return makeAssistantMessage([{ type: "text", text: "完成" }], "stop");
				}),
			);
			try {
				app.store.upsert({ key, title: "回复语言", content: "默认英文" }, { acceptEventId: 0 });
				const { runId } = app.coordinator.sendUserMessage(app.sec.id, before ? "核对语言" : quote);
				await started.promise;
				const steer = () => app.runtime.steer(app.sec.id, before || same ? quote : "只查明天天气", runId);
				const early = before ? steer() : undefined;
				expect(deletePersonalMemory(app.runtime, app.store, key)).toMatchObject({ status: "deleted" });
				const sent = early ?? steer();
				expect(sent.accepted).toBe(true);
				expect(app.runtime.listInputs(app.sec.id, runId)[0].status).toBe("accepted");
				release.resolve();
				await waitForRunStatus(app.runtime, app.sec.id, runId, ["completed", "failed"]);
				expect(receipts.get("write_0")).toContain(before ? "USER_EVIDENCE_MISMATCH" : "STALE_SOURCE_ORDER");
				expect(app.runtime.listInputs(app.sec.id, runId)[0].status).toBe("sent_to_model");
				expect(receipts.get("write_1")).toContain(restored ? '"action":"restored"' : "STALE_SOURCE_ORDER");
				expect(app.store.getKeyState(key)).toEqual(
					restored ? { status: "active", version: 3 } : { status: "deleted", version: 2 },
				);
				if (restored) {
					const event = app.runtime
						.listEvents(app.sec.id, runId)
						.find((e) => e.type === "input.accepted" && e.payload.inputId === sent.inputId)!;
					expect(
						app.runtime
							.getDatabase()
							.prepare("SELECT last_accept_event_id,origin_message_id FROM memories WHERE key=?")
							.get(key),
					).toEqual({ last_accept_event_id: event.id, origin_message_id: null });
				}
			} finally {
				release.resolve();
				await app.close();
			}
		},
	);

	it.each([
		["memory_write", "这趟会议纪要按部门排列就好", "会议纪要按部门排列", false],
		["memory_write", "这次会议纪要默认按部门排列", "默认按部门排列", false],
		["memory_delete", "删除会议纪要里的失效附件", "删除会议纪要里的失效附件", false],
		["memory_delete", "忘掉餐饮偏好，会议纪要顺序照旧", "会议纪要", false],
		["memory_delete", "忘掉餐饮偏好,会议纪要顺序照旧", "忘掉餐饮偏好,会议纪要顺序照旧", false],
		["memory_delete", "忘掉餐饮偏好。会议纪要顺序照旧", "忘掉餐饮偏好", false],
		["memory_write", "别改餐饮偏好，但今后会议纪要按部门排列", "会议纪要按部门排列", true],
		["memory_delete", "请忘掉会议纪要偏好，餐饮顺序照旧", "忘掉会议纪要偏好", true],
	] as const)("scopes %s to the cited topic in %s", async (name, text, userQuote, allowed) => {
		const key = "pref/minutes";
		const original = "会议纪要默认按时间排列";
		let result: unknown;
		const app = createHarness(
			makeControlledStream((ctx, idx) => {
				if (!idx)
					return makeAssistantMessage(
						[{ type: "toolCall", id: "change", name, arguments: { key, userQuote } }],
						"toolUse",
					);
				for (const msg of ctx.messages) if (msg.role === "toolResult") result = msg.details;
				return makeAssistantMessage([{ type: "text", text: "完成" }], "stop");
			}),
		);
		try {
			app.store.upsert({ key, title: "纪要", content: original }, { acceptEventId: 0 });
			const run = app.coordinator.sendUserMessage(app.sec.id, text);
			await waitForRunStatus(app.runtime, app.sec.id, run.runId, ["completed", "failed"]);
			expect(result).toMatchObject({ ok: allowed });
			expect(app.store.getByKey(key)?.content).toBe(
				!allowed ? original : name === "memory_delete" ? undefined : userQuote,
			);
		} finally {
			await app.close();
		}
	});

	it("allows restoring a directly deleted memory via a newer delivered steer inside the same Run A", async () => {
		let markHoldEntered = () => {};
		const holdEntered = new Promise<void>((r) => {
			markHoldEntered = r;
		});
		let releaseHold = () => {};
		const holdReleased = new Promise<void>((r) => {
			releaseHold = r;
		});
		const toolResults: Array<{ id: string; text: string }> = [];

		const streamFn = makeControlledStream(async (ctx, callIdx) => {
			for (const m of ctx.messages) {
				if (m.role === "toolResult" && !toolResults.some((t) => t.id === m.toolCallId)) {
					const txt = m.content.find((b) => b.type === "text");
					toolResults.push({ id: m.toolCallId, text: txt && txt.type === "text" ? txt.text : "" });
				}
			}
			if (callIdx === 0) {
				// Pause Run A mid-flight until we directly delete the memory and queue a steer.
				markHoldEntered();
				await holdReleased;
				return makeAssistantMessage(
					[
						{
							type: "toolCall",
							id: "tc_probe_noop",
							name: "memory_search",
							arguments: { query: "沙拉酱" },
						},
					],
					"toolUse",
				);
			}
			if (callIdx === 1) {
				// After steer is delivered to the model, restore the deleted memory citing the steer quote.
				return makeAssistantMessage(
					[
						{
							type: "toolCall",
							id: "tc_steer_restore",
							name: "memory_write",
							arguments: {
								key: "pref/salad",
								title: "沙拉酱芝麻酱",
								content: "请重新记住沙拉酱默认芝麻酱",
								userQuote: "请重新记住沙拉酱默认芝麻酱",
							},
						},
					],
					"toolUse",
				);
			}
			return makeAssistantMessage([{ type: "text", text: "已通过插话恢复记忆。" }], "stop");
		});

		const app = createHarness(streamFn);
		try {
			// Seed v1 before Run A
			app.store.upsert(
				{ key: "pref/salad", title: "沙拉酱油醋汁", content: "以后沙拉酱默认油醋汁" },
				{ sourceSessionId: "seed", sourceRunId: "seed", originMessageId: 0, acceptEventId: 0 },
			);

			const runA = app.coordinator.sendUserMessage(app.sec.id, "先帮我查一下沙拉酱偏好。");
			await holdEntered;

			// Direct delete during Run A
			const del = deletePersonalMemory(app.runtime, app.store, "pref/salad", app.sec.id);
			expect(del).toEqual({ ok: true, status: "deleted", key: "pref/salad", version: 2 });

			// User sends a new steer inside Run A AFTER the delete
			const steered = app.runtime.steer(app.sec.id, "请重新记住沙拉酱默认芝麻酱。", runA.runId);
			expect(steered.accepted).toBe(true);

			releaseHold();
			await waitForRunStatus(app.runtime, app.sec.id, runA.runId, ["completed", "failed"]);

			const inputs = app.runtime.listInputs(app.sec.id, runA.runId);
			expect(inputs.some((i) => i.id === steered.inputId && i.status === "sent_to_model")).toBe(true);
			expect(toolResults.find((t) => t.id === "tc_steer_restore")?.text).toContain('"action":"restored"');
			expect(app.store.getByKey("pref/salad")?.version).toBe(3);
			expect(app.store.getByKey("pref/salad")?.content).toBe("请重新记住沙拉酱默认芝麻酱");
		} finally {
			await app.close();
		}
	});

	it("allows restoring a directly deleted memory via a newer ask_user answer inside the same Run A", async () => {
		const toolResults: Array<{ id: string; text: string }> = [];

		const streamFn = makeControlledStream((ctx, callIdx) => {
			for (const m of ctx.messages) {
				if (m.role === "toolResult" && !toolResults.some((t) => t.id === m.toolCallId)) {
					const txt = m.content.find((b) => b.type === "text");
					toolResults.push({ id: m.toolCallId, text: txt && txt.type === "text" ? txt.text : "" });
				}
			}
			if (callIdx === 0) {
				return makeAssistantMessage(
					[
						{
							type: "toolCall",
							id: "tc_ask_restore",
							name: "ask_user",
							arguments: { question: "还要记住沙拉酱偏好吗？" },
						},
					],
					"toolUse",
				);
			}
			if (callIdx === 1) {
				return makeAssistantMessage(
					[
						{
							type: "toolCall",
							id: "tc_answer_restore",
							name: "memory_write",
							arguments: {
								key: "pref/salad",
								title: "沙拉酱芝麻酱",
								content: "确定重新记住沙拉酱默认芝麻酱",
								userQuote: "确定重新记住沙拉酱默认芝麻酱",
							},
						},
					],
					"toolUse",
				);
			}
			return makeAssistantMessage([{ type: "text", text: "已根据答复恢复记忆。" }], "stop");
		});

		const app = createHarness(streamFn);
		try {
			app.store.upsert(
				{ key: "pref/salad", title: "沙拉酱油醋汁", content: "以后沙拉酱默认油醋汁" },
				{ sourceSessionId: "seed", sourceRunId: "seed", originMessageId: 0, acceptEventId: 0 },
			);

			const runA = app.coordinator.sendUserMessage(app.sec.id, "聊聊沙拉酱偏好。");
			await waitForRunStatus(app.runtime, app.sec.id, runA.runId, ["waiting_input"]);

			const pending = app.runtime.getPendingRequests(app.sec.id, false);
			expect(pending).toHaveLength(1);

			// Direct delete while Run A is waiting for ask_user
			const del = deletePersonalMemory(app.runtime, app.store, "pref/salad", app.sec.id);
			expect(del).toEqual({ ok: true, status: "deleted", key: "pref/salad", version: 2 });

			// Answer AFTER direct delete
			const ans = app.runtime.answer(app.sec.id, pending[0].id, "确定重新记住沙拉酱默认芝麻酱。");
			expect(ans.ok).toBe(true);
			await waitForRunStatus(app.runtime, app.sec.id, runA.runId, ["completed", "failed"]);

			expect(toolResults.find((t) => t.id === "tc_answer_restore")?.text).toContain('"action":"restored"');
			expect(app.store.getByKey("pref/salad")?.version).toBe(3);
			expect(app.store.getByKey("pref/salad")?.content).toBe("确定重新记住沙拉酱默认芝麻酱");
		} finally {
			await app.close();
		}
	});
});
