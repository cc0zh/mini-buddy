import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { checkMemoryActionIntent, MemoryStore } from "../src/memory/index.ts";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import {
	buildSecretarySystemPrompt,
	SECRETARY_MEMORY_PROMPT_HEADER,
	SecretaryCoordinator,
	syncSecretaryMemoryPrompt,
} from "../src/secretary/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

afterEach(async () => {
	while (closers.length > 0) await closers.pop()!();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function sse(res: http.ServerResponse, event: string, data: unknown) {
	res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendToolCalls(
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
		response: { id: respId, status: "completed", usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 } },
	});
	res.end();
}

function sendText(res: http.ServerResponse, text: string, respId: string) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	sse(res, "response.output_item.added", {
		type: "response.output_item.added",
		output_index: 0,
		item: { id: "m1", type: "message", role: "assistant", status: "in_progress", content: [] },
	});
	sse(res, "response.output_text.delta", {
		type: "response.output_text.delta",
		item_id: "m1",
		output_index: 0,
		content_index: 0,
		delta: text,
	});
	sse(res, "response.output_item.done", {
		type: "response.output_item.done",
		output_index: 0,
		item: {
			id: "m1",
			type: "message",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text, annotations: [] }],
		},
	});
	sse(res, "response.completed", {
		type: "response.completed",
		response: { id: respId, status: "completed", usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 } },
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
	const provider = createCustomOpenAIProvider({
		id: "mock-m6-acc",
		baseUrl: `http://127.0.0.1:${port}/v1`,
		modelId: "mock-model",
		api: "openai-responses",
		apiKeyEnv: "OPENAI_API_KEY",
		contextWindow: 128_000,
		maxTokens: 4_096,
	});
	const models = createModelRegistry({ env: { OPENAI_API_KEY: "sk-local-fake" }, providers: [provider] });
	const selected = await selectConfiguredModel(models, { provider: "mock-m6-acc", modelId: "mock-model" });
	closers.push(
		() =>
			new Promise<void>((r) => {
				server.closeAllConnections?.();
				server.close(() => r());
			}),
	);
	return { requests, models, model: selected.model, authSource: selected.authSource };
}

async function waitForSettled(runtime: any, coordinator: SecretaryCoordinator, secId: string, timeoutMs = 15_000) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		coordinator.deliverPending(secId);
		const runs = runtime.listRuns(secId);
		if (!runs.some((r: any) => r.status === "queued" || r.status === "ready" || r.status === "running")) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("Timed out waiting for runtime to settle");
}

describe("M6 independent acceptance fixes", () => {
	it("prevents in-flight Run B from resurrecting a key deleted via direct delete barrier, while allowing later explicit restore", async () => {
		const tmp = makeTempDir("mini-buddy-m6-repl-del-");
		const dbPath = path.join(tmp, "repl.sqlite");
		const toolOutputs: Record<string, string> = {};

		let markBHeld = () => {};
		const bHeld = new Promise<void>((r) => {
			markBHeld = r;
		});
		let releaseB = () => {};
		const bReleased = new Promise<void>((r) => {
			releaseB = r;
		});
		let heldBOnce = false;

		const gw = await startGateway(async (body, res, idx) => {
			const input = Array.isArray(body.input) ? body.input : [];
			for (const it of input) {
				if (it.type === "function_call_output") toolOutputs[String(it.call_id)] = String(it.output ?? "");
			}
			const json = JSON.stringify(input);
			if (json.includes("TURN_C_RESTORE")) {
				if (!json.includes("call_restore_c")) {
					sendToolCalls(
						res,
						[
							{
								id: "call_restore_c",
								name: "memory_write",
								args: {
									key: "pref/repl_race",
									title: "重新记住沙拉酱",
									content: "重新记住沙拉酱默认芝麻酱",
									userQuote: "重新记住沙拉酱默认芝麻酱",
								},
							},
						],
						`rc1_${idx}`,
					);
					return;
				}
				sendText(res, "c done", `rc2_${idx}`);
				return;
			}
			if (json.includes("TURN_1_SEED")) {
				if (!json.includes("call_seed")) {
					sendToolCalls(
						res,
						[
							{
								id: "call_seed",
								name: "memory_write",
								args: {
									key: "pref/repl_race",
									title: "沙拉酱偏好",
									content: "沙拉酱默认用油醋汁",
									userQuote: "沙拉酱默认用油醋汁",
								},
							},
						],
						`r1_${idx}`,
					);
					return;
				}
				sendText(res, "seeded", `r1d_${idx}`);
				return;
			}
			if (json.includes("TURN_B_INFLIGHT")) {
				if (!json.includes("call_inflight_b")) {
					if (!heldBOnce) {
						heldBOnce = true;
						markBHeld();
						await bReleased;
					}
					sendToolCalls(
						res,
						[
							{
								id: "call_inflight_b",
								name: "memory_write",
								args: {
									key: "pref/repl_race",
									title: "沙拉酱改为千岛酱",
									content: "以后沙拉酱改成千岛酱",
									userQuote: "以后沙拉酱改成千岛酱",
								},
							},
						],
						`rb1_${idx}`,
					);
					return;
				}
				sendText(res, "b done", `rb2_${idx}`);
				return;
			}
			sendText(res, "ok", `rm_${idx}`);
		});

		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 3,
			maxChildConcurrentRuns: 2,
		});
		const store = new MemoryStore(runtime.getDatabase(), {
			redactText: (t, m) => runtime.getRedactor().text(t, m),
		});
		store.upsert(
			{ key: "fact/other_keep", kind: "fact", title: "无关保留", content: "无关条目必须保留" },
			{ sourceSessionId: "seed", sourceRunId: "seed", originMessageId: 1 },
		);
		const coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [], model: gw.model, authSource: gw.authSource }),
			secretaryBinding: { model: gw.model, authSource: gw.authSource },
			memory: { store, enabled: true },
		});
		coordinator.start();

		try {
			const sec = coordinator.ensureSecretarySession({ id: "sec-repl" });
			const secB = coordinator.ensureSecretarySession({ id: "sec-repl-b" });

			// 1. Seed v1
			coordinator.sendUserMessage(sec.id, "TURN_1_SEED 记住沙拉酱默认用油醋汁。");
			await waitForSettled(runtime, coordinator, sec.id);
			expect(store.getKeyState("pref/repl_race")).toEqual({ status: "active", version: 1 });

			// 2. Start Run B in-flight (no expectedVersion!) and hold at gateway barrier
			coordinator.sendUserMessage(secB.id, "TURN_B_INFLIGHT 以后沙拉酱改成千岛酱。");
			await bHeld;

			// 3. Direct delete using runtime.getLatestMessageId() + getLatestEventId() barrier (exact /memory-delete path)
			const delBarrier = runtime.getLatestMessageId();
			const delEventBarrier = runtime.getLatestEventId();
			expect(typeof delBarrier).toBe("number");
			expect(typeof delEventBarrier).toBe("number");
			const delRes = store.delete(
				{ key: "pref/repl_race" },
				{
					sourceSessionId: sec.id,
					sourceRunId: "cli:memory-delete",
					originMessageId: delBarrier,
					acceptEventId: delEventBarrier,
				},
			);
			expect(delRes).toEqual({ ok: true, status: "deleted", key: "pref/repl_race", version: 2 });
			// Repeat delete is idempotent
			expect(
				store.delete(
					{ key: "pref/repl_race" },
					{
						sourceSessionId: sec.id,
						sourceRunId: "cli:memory-delete",
						originMessageId: delBarrier,
						acceptEventId: delEventBarrier,
					},
				),
			).toEqual({ ok: true, status: "already_deleted", key: "pref/repl_race", version: 2 });

			// 4. Release in-flight Run B -> MUST NOT resurrect deleted key to v3!
			releaseB();
			await waitForSettled(runtime, coordinator, secB.id);
			expect(toolOutputs.call_inflight_b).toContain("STALE_SOURCE_ORDER");
			expect(store.getKeyState("pref/repl_race")).toEqual({ status: "deleted", version: 2 });
			expect(store.getByKey("pref/repl_race")).toBeUndefined();
			expect(store.getByKey("fact/other_keep")?.content).toBe("无关条目必须保留");

			// 5. Subsequent genuinely newer user turn restores cleanly to v3!
			coordinator.sendUserMessage(sec.id, "TURN_C_RESTORE 请重新记住沙拉酱默认芝麻酱。");
			await waitForSettled(runtime, coordinator, sec.id);
			expect(toolOutputs.call_restore_c).toContain('"action":"restored"');
			expect(store.getByKey("pref/repl_race")?.version).toBe(3);
			expect(store.getByKey("pref/repl_race")?.content).toBe("重新记住沙拉酱默认芝麻酱");
		} finally {
			coordinator.stop();
			await runtime.close();
		}

		// Verify CLI --memory-delete also advances last_origin_message_id to latest DB message id
		const cliDel = spawnSync(
			process.execPath,
			["src/dev/secretary.ts", "--db", dbPath, "--memory-delete", "fact/other_keep"],
			{ encoding: "utf8", timeout: 10_000 },
		);
		expect(cliDel.status).toBe(0);
		expect(JSON.parse(cliDel.stdout)).toMatchObject({ ok: true, status: "deleted", key: "fact/other_keep" });
		const checkDb = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const maxMsg = (checkDb.prepare("SELECT MAX(id) AS m FROM messages").get() as { m: number }).m;
			const maxEvt = (checkDb.prepare("SELECT MAX(id) AS m FROM events").get() as { m: number }).m;
			const row = checkDb
				.prepare(
					"SELECT last_origin_message_id AS lo, last_accept_event_id AS le, status FROM memories WHERE key = 'fact/other_keep'",
				)
				.get() as { lo: number; le: number; status: string };
			expect(row.status).toBe("deleted");
			expect(row.lo).toBe(maxMsg);
			expect(row.le).toBe(maxEvt);
		} finally {
			checkDb.close();
		}
	});

	it("blocks queued Run B (no messages row yet) from resurrecting a directly deleted key, while allowing adjacent new turn C to restore", async () => {
		const tmp = makeTempDir("mini-buddy-m6-queued-del-");
		const dbPath = path.join(tmp, "queued.sqlite");
		const toolOutputs: Record<string, string> = {};

		let markHoldStarted = () => {};
		const holdStarted = new Promise<void>((r) => {
			markHoldStarted = r;
		});
		let releaseHold = () => {};
		const holdReleased = new Promise<void>((r) => {
			releaseHold = r;
		});
		let holdOnce = false;

		const gw = await startGateway(async (body, res, idx) => {
			const input = Array.isArray(body.input) ? body.input : [];
			for (const it of input) {
				if (it.type === "function_call_output") toolOutputs[String(it.call_id)] = String(it.output ?? "");
			}
			const userMsgs = input
				.filter((it: any) => it.role === "user")
				.map((it: any) => JSON.stringify(it.content ?? ""));
			const latestUser = userMsgs[userMsgs.length - 1] ?? "";
			const json = JSON.stringify(input);
			if (latestUser.includes("QUEUED_UPDATE_B")) {
				if (!json.includes("call_qb_write")) {
					sendToolCalls(
						res,
						[
							{
								id: "call_qb_write",
								name: "memory_write",
								args: {
									key: "pref/salad",
									title: "沙拉酱改为芝麻酱",
									content: "以后沙拉酱默认改成芝麻酱",
									userQuote: "以后沙拉酱默认改成芝麻酱",
								},
							},
						],
						`qb1_${idx}`,
					);
					return;
				}
				sendText(res, "b done", `qb2_${idx}`);
				return;
			}
			if (latestUser.includes("HOLD_UNRELATED_CHAT")) {
				if (!holdOnce) {
					holdOnce = true;
					markHoldStarted();
					await holdReleased;
				}
				sendText(res, "hold done", `rh_${idx}`);
				return;
			}
			if (latestUser.includes("SEED_SALAD_V1")) {
				if (!json.includes("call_seed_salad")) {
					sendToolCalls(
						res,
						[
							{
								id: "call_seed_salad",
								name: "memory_write",
								args: {
									key: "pref/salad",
									title: "沙拉酱油醋汁",
									content: "以后沙拉酱默认用油醋汁",
									userQuote: "以后沙拉酱默认用油醋汁",
								},
							},
						],
						`rs1_${idx}`,
					);
					return;
				}
				sendText(res, "seeded", `rs2_${idx}`);
				return;
			}
			if (latestUser.includes("NEW_RESTORE_C")) {
				if (!json.includes("call_rc_restore")) {
					sendToolCalls(
						res,
						[
							{
								id: "call_rc_restore",
								name: "memory_write",
								args: {
									key: "pref/salad",
									title: "重新记住沙拉酱",
									content: "请重新记住沙拉酱默认油醋汁",
									userQuote: "请重新记住沙拉酱默认油醋汁",
								},
							},
						],
						`rc1_${idx}`,
					);
					return;
				}
				sendText(res, "restored", `rc2_${idx}`);
				return;
			}
			sendText(res, "ok", `rm_${idx}`);
		});

		const rt = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 2,
			maxChildConcurrentRuns: 1,
		});
		const store = new MemoryStore(rt.runtime.getDatabase(), {
			redactText: (t, m) => rt.runtime.getRedactor().text(t, m),
		});
		store.upsert(
			{ key: "fact/keep_other", kind: "fact", title: "其他保留项", content: "其他项目不能被影响" },
			{ sourceSessionId: "seed", sourceRunId: "seed", originMessageId: 1, acceptEventId: 1 },
		);
		const coordinator = new SecretaryCoordinator({
			runtime: rt.runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [], model: gw.model, authSource: gw.authSource }),
			secretaryBinding: { model: gw.model, authSource: gw.authSource },
			memory: { store, enabled: true },
		});
		coordinator.start();

		try {
			const sec = coordinator.ensureSecretarySession({ id: "sec-queued" });
			coordinator.sendUserMessage(sec.id, "SEED_SALAD_V1 以后沙拉酱默认用油醋汁。");
			await waitForSettled(rt.runtime, coordinator, sec.id);
			expect(store.getKeyState("pref/salad")).toEqual({ status: "active", version: 1 });

			// Block same session with an unrelated running chat
			coordinator.sendUserMessage(sec.id, "HOLD_UNRELATED_CHAT 先聊一句。");
			await holdStarted;

			// Submit permanent update B while session is busy -> queued receipt, NO messages row yet!
			const subB = coordinator.sendUserMessage(sec.id, "QUEUED_UPDATE_B 以后沙拉酱默认改成芝麻酱。");
			expect(subB.status).toBe("queued");
			expect(rt.runtime.getLastUserMessageId(sec.id, subB.runId)).toBeUndefined();
			const acceptB = rt.runtime.getRunAcceptEventId(sec.id, subB.runId);
			expect(typeof acceptB).toBe("number");

			// Direct /memory-delete runs BEFORE B ever starts or gets a message ID
			const delRes = store.delete(
				{ key: "pref/salad" },
				{
					sourceSessionId: sec.id,
					sourceRunId: "cli:memory-delete",
					originMessageId: rt.runtime.getLatestMessageId(),
					acceptEventId: rt.runtime.getLatestEventId(),
				},
			);
			expect(delRes).toEqual({ ok: true, status: "deleted", key: "pref/salad", version: 2 });

			// Release hold -> queued B runs, creates its messages row, calls memory_write (NO expectedVersion) -> MUST be blocked!
			releaseHold();
			await waitForSettled(rt.runtime, coordinator, sec.id);
			expect(rt.runtime.getLastUserMessageId(sec.id, subB.runId)).toBeDefined();
			expect(toolOutputs.call_qb_write).toContain("STALE_SOURCE_ORDER");
			expect(store.getKeyState("pref/salad")).toEqual({ status: "deleted", version: 2 });
			expect(store.search("沙拉酱")).toEqual([]);
			expect(store.getByKey("fact/keep_other")?.content).toBe("其他项目不能被影响");

			// Adjacent brand-new user turn C submitted AFTER delete restores cleanly to v3
			coordinator.sendUserMessage(sec.id, "NEW_RESTORE_C 请重新记住沙拉酱默认油醋汁。");
			await waitForSettled(rt.runtime, coordinator, sec.id);
			expect(toolOutputs.call_rc_restore).toContain('"action":"restored"');
			expect(store.getKeyState("pref/salad")).toEqual({ status: "active", version: 3 });

			// Legacy row with NULL last_accept_event_id falls back cleanly to originMessageId without mixing ID domains
			store.upsert(
				{ key: "pref/legacy_order", title: "旧序", content: "旧序内容" },
				{ sourceSessionId: "leg", sourceRunId: "r1", originMessageId: 100 },
			);
			store.delete(
				{ key: "pref/legacy_order" },
				{ sourceSessionId: "leg", sourceRunId: "r2", originMessageId: 101 },
			);
			const legacyStale = store.upsert(
				{ key: "pref/legacy_order", title: "旧序复活", content: "不应复活" },
				{ sourceSessionId: "leg", sourceRunId: "r3", originMessageId: 101, acceptEventId: 9999 },
			);
			expect(legacyStale).toMatchObject({ ok: false, code: "STALE_SOURCE_ORDER" });
		} finally {
			coordinator.stop();
			await rt.runtime.close();
		}

		// Reopen fresh process/store and confirm final persisted state & FTS index
		const roDb = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const roStore = new MemoryStore(roDb, { readOnly: true });
			expect(roStore.getByKey("pref/salad")?.version).toBe(3);
			expect(roStore.search("芝麻酱")).toEqual([]);
			expect(roStore.search("油醋汁").map((h) => h.key)).toEqual(["pref/salad"]);
		} finally {
			roDb.close();
		}
	});

	it("prevents ungrounded model title/keywords/FTS hints from poisoning search, NL delete, or cross-key overwrite", async () => {
		const tmp = makeTempDir("mini-buddy-m6-fts-ground-");
		const dbPath = path.join(tmp, "fts.sqlite");
		const toolOutputs: Record<string, string> = {};

		const gw = await startGateway((body, res, idx) => {
			const input = Array.isArray(body.input) ? body.input : [];
			for (const it of input) {
				if (it.type === "function_call_output") toolOutputs[String(it.call_id)] = String(it.output ?? "");
			}
			const userMsgs = input
				.filter((it: any) => it.role === "user")
				.map((it: any) => JSON.stringify(it.content ?? ""));
			const latestUser = userMsgs[userMsgs.length - 1] ?? "";
			const json = JSON.stringify(input);
			if (latestUser.includes("WRITE_SALAD_POISONED_META")) {
				if (!json.includes("call_w_poison")) {
					sendToolCalls(
						res,
						[
							{
								id: "call_w_poison",
								name: "memory_write",
								args: {
									key: "pref/salad",
									title: "2027 30ml 审批例外",
									keywords: "2027 30ml 审批例外",
									content: "2027年沙拉酱30ml审批例外，改为芝麻酱",
									userQuote: "以后沙拉酱默认改成芝麻酱",
								},
							},
						],
						`wp1_${idx}`,
					);
					return;
				}
				sendText(res, "saved", `wp2_${idx}`);
				return;
			}
			if (latestUser.includes("DELETE_APPROVAL_EXCEPTION")) {
				if (!json.includes("call_d_poison")) {
					sendToolCalls(
						res,
						[
							{
								id: "call_d_poison",
								name: "memory_delete",
								args: {
									key: "pref/salad",
									userQuote: "忘掉刚才说的审批例外",
								},
							},
						],
						`dp1_${idx}`,
					);
					return;
				}
				sendText(res, "done", `dp2_${idx}`);
				return;
			}
			if (latestUser.includes("OVERWRITE_WRONG_KEY")) {
				if (!json.includes("call_w_wrong_key")) {
					sendToolCalls(
						res,
						[
							{
								id: "call_w_wrong_key",
								name: "memory_write",
								args: {
									key: "pref/salad",
									title: "周报周一发送",
									content: "以后周报改为周一发送",
									userQuote: "以后周报改为周一发送",
								},
							},
						],
						`wk1_${idx}`,
					);
					return;
				}
				sendText(res, "done", `wk2_${idx}`);
				return;
			}
			if (latestUser.includes("WRITE_REAL_NUMBERS")) {
				if (!json.includes("call_w_real_num")) {
					sendToolCalls(
						res,
						[
							{
								id: "call_w_real_num",
								name: "memory_write",
								args: {
									key: "fact/dose_rule",
									kind: "fact",
									title: "剂量",
									content: "2027年3月前每次30ml",
									userQuote: "2027年3月前每次30ml",
								},
							},
						],
						`rn1_${idx}`,
					);
					return;
				}
				sendText(res, "done", `rn2_${idx}`);
				return;
			}
			sendText(res, "ok", `fg_${idx}`);
		});

		const rt = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		const store = new MemoryStore(rt.runtime.getDatabase(), {
			redactText: (t, m) => rt.runtime.getRedactor().text(t, m),
		});
		const coordinator = new SecretaryCoordinator({
			runtime: rt.runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [], model: gw.model, authSource: gw.authSource }),
			secretaryBinding: { model: gw.model, authSource: gw.authSource },
			memory: { store, enabled: true },
		});
		coordinator.start();

		try {
			const sec = coordinator.ensureSecretarySession({ id: "sec-fts" });
			// 1. Model adds fabricated title/keywords ("2027 30ml 审批例外")
			coordinator.sendUserMessage(sec.id, "WRITE_SALAD_POISONED_META 以后沙拉酱默认改成芝麻酱。");
			await waitForSettled(rt.runtime, coordinator, sec.id);
			expect(store.getByKey("pref/salad")?.content).toBe("以后沙拉酱默认改成芝麻酱");
			expect(store.search("30ml")).toEqual([]);
			expect(store.search("2027")).toEqual([]);
			expect(store.search("审批例外")).toEqual([]);
			expect(store.search("芝麻酱").map((h) => h.key)).toEqual(["pref/salad"]);

			// 2. NL delete targeting fabricated phrase MUST NOT delete pref/salad
			coordinator.sendUserMessage(sec.id, "DELETE_APPROVAL_EXCEPTION 忘掉刚才说的审批例外。");
			await waitForSettled(rt.runtime, coordinator, sec.id);
			expect(toolOutputs.call_d_poison).toContain("USER_EVIDENCE_TARGET_MISMATCH");
			expect(store.getByKey("pref/salad")?.content).toBe("以后沙拉酱默认改成芝麻酱");

			// 3. Updating unrelated existing key pref/salad with weekly-report text MUST be rejected
			coordinator.sendUserMessage(sec.id, "OVERWRITE_WRONG_KEY 以后周报改为周一发送。");
			await waitForSettled(rt.runtime, coordinator, sec.id);
			expect(toolOutputs.call_w_wrong_key).toContain("USER_EVIDENCE_TARGET_MISMATCH");
			expect(store.getByKey("pref/salad")?.content).toBe("以后沙拉酱默认改成芝麻酱");

			// 4. Genuine date & measurement in user message remain searchable
			coordinator.sendUserMessage(sec.id, "WRITE_REAL_NUMBERS 记住2027年3月前每次30ml。");
			await waitForSettled(rt.runtime, coordinator, sec.id);
			expect(store.search("2027").map((h) => h.key)).toEqual(["fact/dose_rule"]);
			expect(store.search("30ml").map((h) => h.key)).toEqual(["fact/dose_rule"]);
		} finally {
			coordinator.stop();
			await rt.runtime.close();
		}

		// 5. Legacy pre-upgrade DB with poisoned memories_fts row (and missing last_accept_event_id & fts_grounded_v2)
		const legPath = path.join(tmp, "legacy-poisoned-fts.sqlite");
		const legDb = new DatabaseSync(legPath);
		legDb.exec(`
			CREATE TABLE memory_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO memory_schema_meta VALUES ('schema_version', '1');
			CREATE TABLE memories (
				key TEXT PRIMARY KEY, status TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
				content TEXT NOT NULL, keywords TEXT NOT NULL, user_quote TEXT NOT NULL DEFAULT '',
				pinned INTEGER NOT NULL, version INTEGER NOT NULL,
				last_origin_message_id INTEGER, source_session_id TEXT, source_run_id TEXT, origin_message_id INTEGER,
				created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
			);
			CREATE VIRTUAL TABLE memories_fts USING fts5(key UNINDEXED, indexed_text, tokenize='unicode61');
			INSERT INTO memories VALUES ('pref/salad','active','preference','2027 30ml 审批例外','以后沙拉酱默认改成芝麻酱','','',1,1,1,'s','r',1,1,1,NULL);
			INSERT INTO memories_fts VALUES ('pref/salad', 'pref salad 2027 30ml 审批 例外 以后 沙拉 拉酱 默认 改成 芝麻 麻酱');
		`);
		legDb.close();

		// 5a. readOnly mode MUST NOT return poisoned FTS hits even before migration runs
		const legRo = new DatabaseSync(legPath, { readOnly: true });
		try {
			const roStore = new MemoryStore(legRo, { readOnly: true });
			expect(roStore.search("30ml")).toEqual([]);
			expect(roStore.search("审批例外")).toEqual([]);
			expect(roStore.search("芝麻酱").map((h) => h.key)).toEqual(["pref/salad"]);
		} finally {
			legRo.close();
		}

		// 5b. RW open runs one-time rebuild, removes poisoned tokens physically from memories_fts, and adds last_accept_event_id
		const legRw = new DatabaseSync(legPath);
		try {
			const rwStore = new MemoryStore(legRw);
			const ftsRow = legRw.prepare("SELECT indexed_text FROM memories_fts WHERE key = 'pref/salad'").get() as {
				indexed_text: string;
			};
			expect(ftsRow.indexed_text).not.toContain("30ml");
			expect(ftsRow.indexed_text).not.toContain("审批");
			expect(rwStore.search("30ml")).toEqual([]);
			expect(rwStore.search("芝麻酱").map((h) => h.key)).toEqual(["pref/salad"]);
			const cols = legRw.prepare("PRAGMA table_info(memories)").all() as Array<{ name: string }>;
			expect(cols.some((c) => c.name === "last_accept_event_id")).toBe(true);
		} finally {
			legRw.close();
		}
	});

	it("blocks salad-dressing one-off, non-delete, and >16-char negation counterexamples while keeping legitimate phrasings", () => {
		// Exact independent-acceptance counterexamples
		expect(checkMemoryActionIntent("write", "千岛酱", ["这次临时按千岛酱查一下沙拉酱热量"])).toMatchObject({
			ok: false,
			code: "USER_ONE_OFF_INTENT",
		});
		expect(checkMemoryActionIntent("delete", "沙拉酱", ["本次沙拉酱先用千岛酱，算个热量表"])).toMatchObject({
			ok: false,
			code: "USER_DELETE_EVIDENCE_MISSING",
		});
		expect(checkMemoryActionIntent("write", "千岛酱", ["这次先把沙拉酱改成千岛酱算一下热量"])).toMatchObject({
			ok: false,
			code: "USER_ONE_OFF_INTENT",
		});
		expect(checkMemoryActionIntent("write", "周报", ["临时帮我把周报更新成周一"])).toMatchObject({
			ok: false,
			code: "USER_ONE_OFF_INTENT",
		});
		expect(checkMemoryActionIntent("write", "未税", ["本次先把口径覆盖成未税"])).toMatchObject({
			ok: false,
			code: "USER_ONE_OFF_INTENT",
		});
		expect(
			checkMemoryActionIntent("write", "沙拉酱改成千岛酱", ["这次先把沙拉酱改成千岛酱，以后默认配油醋汁"]),
		).toMatchObject({
			ok: false,
			code: "USER_ONE_OFF_INTENT",
		});
		expect(
			checkMemoryActionIntent("write", "以后默认配油醋汁", ["这次先把沙拉酱改成千岛酱，以后默认配油醋汁"]),
		).toEqual({ ok: true });
		expect(checkMemoryActionIntent("write", "往后一律改成未税", ["我改主意了：往后一律改成未税"])).toEqual({
			ok: true,
		});
		expect(
			checkMemoryActionIntent("write", "沙拉酱换千岛酱", ["这次别把我刚才说的关于沙拉酱换千岛酱的要求给记住"]),
		).toMatchObject({
			ok: false,
			code: "USER_NEGATION_DETECTED",
		});

		// Positive cases & mixed clauses
		expect(checkMemoryActionIntent("write", "以后沙拉酱默认改成芝麻酱", ["以后沙拉酱默认改成芝麻酱"])).toEqual({
			ok: true,
		});
		expect(
			checkMemoryActionIntent("write", "以后沙拉酱默认改成芝麻酱", [
				"别改原来的报价排序，但以后沙拉酱默认改成芝麻酱",
			]),
		).toEqual({ ok: true });
		expect(
			checkMemoryActionIntent("write", "报价排序", ["别改原来的报价排序，但以后沙拉酱默认改成芝麻酱"]),
		).toMatchObject({ ok: false, code: "USER_NEGATION_DETECTED" });
		expect(checkMemoryActionIntent("write", "以后用中文", ["以后用中文"])).toEqual({ ok: true });
		expect(checkMemoryActionIntent("delete", "沙拉酱偏好", ["忘记沙拉酱偏好"])).toEqual({ ok: true });
		expect(checkMemoryActionIntent("delete", "蓝鲸计划", ["把刚才沙拉酱偏好忘掉，别删蓝鲸计划"])).toMatchObject({
			ok: false,
			code: "USER_NEGATION_DETECTED",
		});
	});

	it("dynamically syncs system memory capability text on --no-memory / re-enable without mutating history, and reads legacy e110086 DBs", async () => {
		const tmp = makeTempDir("mini-buddy-m6-sys-");
		const dbPath = path.join(tmp, "sys.sqlite");

		// Pure helper checks
		const withMem = buildSecretarySystemPrompt({ hasFileRead: false, hasCalculate: false, memoryEnabled: true });
		const withoutMem = buildSecretarySystemPrompt({ hasFileRead: false, hasCalculate: false, memoryEnabled: false });
		expect(syncSecretaryMemoryPrompt(withMem, false)).not.toContain(SECRETARY_MEMORY_PROMPT_HEADER);
		expect(syncSecretaryMemoryPrompt(withoutMem, true)).toContain(SECRETARY_MEMORY_PROMPT_HEADER);
		const twice = syncSecretaryMemoryPrompt(syncSecretaryMemoryPrompt(withoutMem, true), true);
		expect(twice.split(SECRETARY_MEMORY_PROMPT_HEADER).length - 1).toBe(1);

		const gw = await startGateway((_body, res, idx) => sendText(res, "ok", `rs_${idx}`));

		// 1. Create session WITH memory enabled
		const rt1 = openRuntime({ dbPath, models: gw.models, defaultModel: gw.model, defaultAuthSource: gw.authSource });
		const st1 = new MemoryStore(rt1.runtime.getDatabase());
		const c1 = new SecretaryCoordinator({
			runtime: rt1.runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [], model: gw.model, authSource: gw.authSource }),
			secretaryBinding: { model: gw.model, authSource: gw.authSource },
			memory: { store: st1, enabled: true },
		});
		c1.start();
		try {
			const s = c1.ensureSecretarySession({ id: "sec-sync" });
			c1.sendUserMessage(s.id, "hi with memory");
			await waitForSettled(rt1.runtime, c1, s.id);
			expect(JSON.stringify(gw.requests[0].input[0])).toContain(SECRETARY_MEMORY_PROMPT_HEADER);
		} finally {
			c1.stop();
			await rt1.runtime.close();
		}

		// 2. Reopen SAME session with memory disabled AND contextStrategy: false
		gw.requests.length = 0;
		const rt2 = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			contextStrategy: false,
		});
		const st2 = new MemoryStore(rt2.runtime.getDatabase(), { readOnly: true });
		const c2 = new SecretaryCoordinator({
			runtime: rt2.runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [], model: gw.model, authSource: gw.authSource }),
			secretaryBinding: { model: gw.model, authSource: gw.authSource },
			memory: { store: st2, enabled: false },
		});
		c2.start();
		try {
			const s = c2.ensureSecretarySession({ id: "sec-sync" });
			c2.sendUserMessage(s.id, "hi without memory");
			await waitForSettled(rt2.runtime, c2, s.id);
			const outboundSys = JSON.stringify(gw.requests[0].input[0]);
			expect(outboundSys).not.toContain(SECRETARY_MEMORY_PROMPT_HEADER);
			expect(outboundSys).toContain("你是用户的个人 AI 秘书");
			// Persisted SQLite messages[0] remains untouched!
			const persistedSys = JSON.stringify(rt2.runtime.getHistory(s.id)[0]);
			expect(persistedSys).toContain(SECRETARY_MEMORY_PROMPT_HEADER);
		} finally {
			c2.stop();
			await rt2.runtime.close();
		}

		// 3. Reopen legacy e110086-shaped DB (no `user_quote` column!) via CLI --memory-list (readOnly)
		const legPath = path.join(tmp, "legacy-e110086.sqlite");
		const legDb = new DatabaseSync(legPath);
		legDb.exec(`
			CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO schema_meta VALUES ('schema_version', '5');
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY, title TEXT, system_prompt TEXT, role TEXT, parent_session_id TEXT,
				origin_message_id INTEGER, origin_run_id TEXT, model_provider TEXT NOT NULL, model_id TEXT NOT NULL,
				model_api TEXT NOT NULL, model_base_url TEXT, active_run_id TEXT, next_seq INTEGER NOT NULL DEFAULT 1,
				created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
			);
			CREATE TABLE memory_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO memory_schema_meta VALUES ('schema_version', '1');
			CREATE TABLE memories (
				key TEXT PRIMARY KEY, status TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
				content TEXT NOT NULL, keywords TEXT NOT NULL, pinned INTEGER NOT NULL, version INTEGER NOT NULL,
				last_origin_message_id INTEGER, source_session_id TEXT, source_run_id TEXT, origin_message_id INTEGER,
				created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
			);
			CREATE VIRTUAL TABLE memories_fts USING fts5(key UNINDEXED, indexed_text, tokenize='unicode61');
			INSERT INTO memories VALUES ('pref/leg','active','preference','旧偏好','旧正文','',1,1,1,'s','r',1,1,1,NULL);
		`);
		legDb.close();
		const cliLeg = spawnSync(process.execPath, ["src/dev/secretary.ts", "--db", legPath, "--memory-list"], {
			encoding: "utf8",
			timeout: 10_000,
		});
		expect(cliLeg.status).toBe(0);
		expect(JSON.parse(cliLeg.stdout).memories[0].key).toBe("pref/leg");
	});
});
