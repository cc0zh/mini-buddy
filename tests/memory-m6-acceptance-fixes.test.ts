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

			// 3. Direct delete using runtime.getLatestMessageId() barrier (exact /memory-delete path)
			const delBarrier = runtime.getLatestMessageId();
			expect(typeof delBarrier).toBe("number");
			const delRes = store.delete(
				{ key: "pref/repl_race" },
				{ sourceSessionId: sec.id, sourceRunId: "cli:memory-delete", originMessageId: delBarrier },
			);
			expect(delRes).toEqual({ ok: true, status: "deleted", key: "pref/repl_race", version: 2 });
			// Repeat delete is idempotent
			expect(
				store.delete(
					{ key: "pref/repl_race" },
					{ sourceSessionId: sec.id, sourceRunId: "cli:memory-delete", originMessageId: delBarrier },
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
			const row = checkDb
				.prepare("SELECT last_origin_message_id AS lo, status FROM memories WHERE key = 'fact/other_keep'")
				.get() as { lo: number; status: string };
			expect(row.status).toBe("deleted");
			expect(row.lo).toBe(maxMsg);
		} finally {
			checkDb.close();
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
