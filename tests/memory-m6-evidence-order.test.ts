import path from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { StreamFn } from "../src/engine/index.ts";
import { MEMORY_VIEW_HEADER, MemoryStore } from "../src/memory/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { deletePersonalMemory, SecretaryCoordinator } from "../src/secretary/index.ts";
import { makeTempDir } from "./helpers/resources.ts";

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

function createHarness(streamFn: StreamFn, dbPath = ":memory:", id = "sec-order") {
	const { runtime } = openRuntime({
		dbPath,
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
	const sec = coordinator.ensureSecretarySession({ id });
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

const coffee = "pref/coffee";
const original = "以后咖啡默认不加糖";
const change = "咖啡默认加糖";
const done = () => makeAssistantMessage([{ type: "text", text: "完成" }], "stop");

/** Reopen in a different session. No raw conversation from the source Run can satisfy the view assertions. */
async function verifyReopened(dbPath: string, key: string, query: string, version: number, content?: string) {
	let request = "";
	const app = createHarness(
		makeControlledStream((ctx) => {
			request = JSON.stringify(ctx.messages);
			return done();
		}),
		dbPath,
		"verify",
	);
	try {
		const run = app.coordinator.sendUserMessage(app.sec.id, "核实当前设置");
		await waitForRunStatus(app.runtime, app.sec.id, run.runId, ["completed", "failed"]);
		expect(app.runtime.getRun(app.sec.id, run.runId)?.status).toBe("completed");
		expect(app.store.getKeyState(key)).toEqual(
			version ? { status: content ? "active" : "deleted", version } : undefined,
		);
		expect(app.store.getByKey(key)?.content).toBe(content);
		expect(app.store.search(query).map((hit) => hit.content)).toEqual(content ? [content] : []);
		if (content) {
			expect(request.split(MEMORY_VIEW_HEADER)).toHaveLength(2);
			expect(request).toContain(content);
		} else expect(request).not.toContain(key);
		expect(request).not.toContain("PRIVATE_EXTRA");
	} finally {
		await app.close();
	}
}

it.each([
	["steer", "把“咖啡默认加糖”翻译成英文。", false],
	["answer", "校对这句话：「咖啡默认加糖」。", false],
	["steer", "请重新记住，咖啡默认加糖。", true],
	["answer", "请重新记住“咖啡默认加糖”。", true],
] as const)("only a new instruction renews a matching %s after deletion: %s", async (kind, text, restore) => {
	const dbPath = path.join(makeTempDir(), "source.sqlite");
	const hold = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<void>();
	let result: unknown;
	const stream = makeControlledStream(async (ctx, idx) => {
		if (idx === 0) {
			ready.resolve();
			await hold.promise;
			const call: { name: string; arguments: Record<string, string> } =
				kind === "steer"
					? { name: "memory_search", arguments: { query: "咖啡" } }
					: { name: "ask_user", arguments: { question: "接下来如何处理？" } };
			return makeAssistantMessage([{ type: "toolCall", id: "q", ...call }], "toolUse");
		}
		if (idx === 1)
			return makeAssistantMessage(
				[{ type: "toolCall", id: "write", name: "memory_write", arguments: { key: coffee, userQuote: change } }],
				"toolUse",
			);
		for (const msg of ctx.messages) if (msg.role === "toolResult" && msg.toolCallId === "write") result = msg.details;
		return done();
	});
	let app = createHarness(stream, dbPath);
	try {
		app.store.upsert({ key: coffee, title: "饮品", content: original }, { acceptEventId: 0 });
		const { runId } = app.coordinator.sendUserMessage(app.sec.id, "请重新记住，咖啡默认加糖。");
		await ready.promise;
		if (kind === "answer") {
			hold.resolve();
			await waitForRunStatus(app.runtime, app.sec.id, runId, ["waiting_input"]);
		}
		expect(deletePersonalMemory(app.runtime, app.store, coffee)).toMatchObject({ status: "deleted", version: 2 });
		if (kind === "answer") {
			await app.close();
			app = createHarness(stream, dbPath);
			const [ask] = app.runtime.getPendingRequests(app.sec.id, false);
			expect(app.runtime.answer(app.sec.id, ask.id, text).ok).toBe(true);
		} else {
			expect(app.runtime.steer(app.sec.id, text, runId).accepted).toBe(true);
			hold.resolve();
		}
		await waitForRunStatus(app.runtime, app.sec.id, runId, ["completed", "failed"]);
		expect(app.runtime.getRun(app.sec.id, runId)?.status).toBe("completed");
		if (kind === "steer") expect(app.runtime.listInputs(app.sec.id, runId)[0].status).toBe("sent_to_model");
	} finally {
		hold.resolve();
		await app.close();
	}
	await verifyReopened(dbPath, coffee, "咖啡", restore ? 3 : 2, restore ? change : undefined);
	expect(result).toMatchObject({ ok: restore });
});

it.each([
	["我不喜欢咖啡加糖。", "喜欢咖啡加糖", false],
	["我不喜欢咖啡加糖。", "我不喜欢咖啡加糖", true],
	["请记住我的偏好：咖啡默认加糖。", change, true],
	["以后咖啡不加糖，我喜欢PRIVATE_EXTRA。", "以后咖啡不加糖，我喜欢PRIVATE_EXTRA", false],
	["以后咖啡默认不加糖。", "加糖", false],
	["咖啡默认加糖，请不要记住。", change, false],
	["咖啡默认加糖。不要保存这条偏好。", change, false],
	["咖啡默认加糖，不要记住这件事。", change, false],
	["请转述：咖啡默认加糖。", change, false],
	["咖啡默认加糖，我明天要去PRIVATE_EXTRA。", "咖啡默认加糖，我明天要去PRIVATE_EXTRA", false],
	["请把「咖啡默认加糖」记入记忆。", change, true],
	["他建议‘咖啡默认加糖’，你觉得呢？", change, false],
	["把‘请记住咖啡默认加糖’里的口吻改柔和。", change, false],
	["今后奶茶默认不加糖。", "今后奶茶默认不加糖", false],
	["以后咖啡一律去掉糖浆。", "以后咖啡一律去掉糖浆", true],
	["请记住：我不喜欢咖啡加糖。PRIVATE_EXTRA", "我不喜欢咖啡加糖", true],
	["这回咖啡要加糖，以后咖啡都不加糖。", "以后咖啡都不加糖", true],
	["请记住‘咖啡默认加糖’，PRIVATE_EXTRA", change, true],
] as const)("preserves the meaning and boundaries of %s when given %s", async (text, userQuote, allowed) => {
	const dbPath = path.join(makeTempDir(), "meaning.sqlite");
	const app = createHarness(
		makeControlledStream((_, idx) =>
			idx
				? done()
				: makeAssistantMessage(
						[{ type: "toolCall", id: "w", name: "memory_write", arguments: { key: coffee, userQuote } }],
						"toolUse",
					),
		),
		dbPath,
	);
	try {
		app.store.upsert({ key: coffee, title: "饮品", content: original }, { acceptEventId: 0 });
		const { runId } = app.coordinator.sendUserMessage(app.sec.id, text);
		await waitForRunStatus(app.runtime, app.sec.id, runId, ["completed", "failed"]);
		expect(app.runtime.getRun(app.sec.id, runId)?.status).toBe("completed");
	} finally {
		await app.close();
	}
	await verifyReopened(dbPath, coffee, "咖啡", allowed ? 2 : 1, allowed ? userQuote : original);
});

it.each([
	"请忘记周报偏好、行程单排序照旧。",
	"行程单排序保留并且请忘记周报偏好。",
	"请忘掉周报偏好而行程单排序保持不变。",
	"请忘记周报偏好，行程单排序照旧。",
])("does not transfer deletion authority across targets: %s", async (text) => {
	const dbPath = path.join(makeTempDir(), "targets.sqlite");
	const items = [
		["pref/travel", "行程单排序"],
		["pref/weekly", "周报偏好"],
	];
	const app = createHarness(
		makeControlledStream((_, idx) =>
			idx
				? done()
				: makeAssistantMessage(
						items.map(([key, userQuote]) => ({
							type: "toolCall",
							id: key.slice(5),
							name: "memory_delete",
							arguments: { key, userQuote },
						})),
						"toolUse",
					),
		),
		dbPath,
	);
	try {
		for (const [key, topic] of items)
			app.store.upsert({ key, title: topic, content: `${topic}默认按日期` }, { acceptEventId: 0 });
		const { runId } = app.coordinator.sendUserMessage(app.sec.id, text);
		await waitForRunStatus(app.runtime, app.sec.id, runId, ["completed", "failed"]);
		expect(app.runtime.getRun(app.sec.id, runId)?.status).toBe("completed");
	} finally {
		await app.close();
	}
	await verifyReopened(dbPath, "pref/travel", "行程单", 1, "行程单排序默认按日期");
	await verifyReopened(dbPath, "pref/weekly", "周报", 2);
});

const alarm = "以后闹钟默认轻声响铃";
const lights = "以后台灯默认暖光";
it.each([
	// The same mistaken mutation with both a shortened locator and the entire question.
	["write", "闹钟默认静音吗？", "闹钟默认静音", false],
	["write", "闹钟默认静音吗？", "闹钟默认静音吗？", false],
	["delete", "要删除闹钟偏好吗？", "删除闹钟偏好", false],
	["delete", "要删除闹钟偏好吗？", "要删除闹钟偏好吗？", false],
	["write", "台灯默认白光?", "台灯默认白光", false],
	["write", "台灯默认白光吗，闹钟别改", "台灯默认白光", false],
	["delete", "删除台灯偏好，对吗？", "删除台灯偏好", false],
	["write", "请问，台灯默认白光", "台灯默认白光", false],
	["write", "台灯默认白光吗", "台灯默认白光", false],
	["delete", "是否要忘掉台灯偏好", "忘掉台灯偏好", false],
	["delete", "台灯偏好要不要删除", "台灯偏好要不要删除", false],
	["write", "台灯默认是什么颜色", "台灯默认是什么颜色", false],
	["write", "闹钟默认静音？台灯默认白光。", "台灯默认白光", true],
	["write", "请记住台灯默认不闪烁。闹钟几点响？", "台灯默认不闪烁", true],
	["delete", "台灯默认白光吗？请忘掉闹钟偏好。", "忘掉闹钟偏好", true],
	["delete", "删除台灯偏好！闹钟呢？", "删除台灯偏好", true],
	["write", "台灯默认白光。闹钟静音吗？", "台灯默认白光。", true],
	["write", "台灯默认白光 ？ 闹钟保持原样。", "台灯默认白光", false],
	["delete", "请忘记台灯偏好？", "请忘记台灯偏好", false],
	["new", "台灯默认白光吗？", "台灯默认白光", false],
	["restore", "台灯默认白光？", "台灯默认白光", false],
] as const)("checks the user's expression before %s: %s (locator %s)", async (operation, text, userQuote, allowed) => {
	const dbPath = path.join(makeTempDir(), "questions.sqlite");
	const [key, query, prior] = userQuote.includes("台灯")
		? ["pref/lamp", "台灯", lights]
		: ["pref/alarm", "闹钟", alarm];
	const name = operation === "delete" ? "memory_delete" : "memory_write";
	let receipt: unknown;
	const app = createHarness(
		makeControlledStream((ctx, idx) => {
			if (!idx)
				return makeAssistantMessage(
					[{ type: "toolCall", id: "attempt", name, arguments: { key, userQuote } }],
					"toolUse",
				);
			for (const msg of ctx.messages)
				if (msg.role === "toolResult" && msg.toolCallId === "attempt") receipt = msg.details;
			return done();
		}),
		dbPath,
	);
	try {
		if (operation !== "new")
			expect(app.store.upsert({ key, title: query, content: prior }, { acceptEventId: 0 })).toMatchObject({
				action: "created",
			});
		if (operation === "restore")
			expect(deletePersonalMemory(app.runtime, app.store, key)).toMatchObject({ status: "deleted", version: 2 });
		const { runId } = app.coordinator.sendUserMessage(app.sec.id, text);
		await waitForRunStatus(app.runtime, app.sec.id, runId, ["completed", "failed"]);
		expect(app.runtime.getRun(app.sec.id, runId)?.status).toBe("completed");
	} finally {
		await app.close();
	}
	expect.soft(receipt).toMatchObject({ ok: allowed });
	if (operation === "new") await verifyReopened(dbPath, key, query, 0);
	else if (operation === "restore" || (allowed && operation === "delete")) await verifyReopened(dbPath, key, query, 2);
	else await verifyReopened(dbPath, key, query, allowed ? 2 : 1, allowed ? userQuote : prior);
});
