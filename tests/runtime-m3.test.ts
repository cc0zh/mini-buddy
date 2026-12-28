import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { obj } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { createCalculateTool } from "../src/tools/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-rt-m3-"): string {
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

function sendCall(res: http.ServerResponse, callId: string, name: string, args: Record<string, unknown>, id: string) {
	const raw = JSON.stringify(args);
	const itemId = `fc_${callId}`;
	res.writeHead(200, { "content-type": "text/event-stream" });
	sse(res, "response.output_item.added", {
		type: "response.output_item.added",
		output_index: 0,
		item: { id: itemId, type: "function_call", call_id: callId, name, arguments: "", status: "in_progress" },
	});
	sse(res, "response.function_call_arguments.delta", {
		type: "response.function_call_arguments.delta",
		item_id: itemId,
		output_index: 0,
		delta: raw,
	});
	sse(res, "response.output_item.done", {
		type: "response.output_item.done",
		output_index: 0,
		item: { id: itemId, type: "function_call", call_id: callId, name, arguments: raw, status: "completed" },
	});
	sse(res, "response.completed", {
		type: "response.completed",
		response: { id, status: "completed", usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } },
	});
	res.end();
}

function sendText(res: http.ServerResponse, text: string, id: string) {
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
		response: { id, status: "completed", usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } },
	});
	res.end();
}

async function startGateway(handler: (body: Record<string, any>, res: http.ServerResponse, idx: number) => void) {
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, any>;
			handler(body, res, 0);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	closers.push(
		() =>
			new Promise<void>((done) => {
				server.closeAllConnections?.();
				server.close(() => done());
			}),
	);
	const models = createModelRegistry({
		env: { MOCK_KEY: "sk-local-mock" },
		providers: [
			createCustomOpenAIProvider({
				id: "mock",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "mock-model",
				api: "openai-responses",
				apiKeyEnv: "MOCK_KEY",
			}),
		],
	});
	const sel = await selectConfiguredModel(models, { provider: "mock", modelId: "mock-model" });
	return { models, model: sel.model, authSource: sel.authSource };
}

describe("M3 runtime generic regressions", () => {
	it("advances queued session runs when the active run suspends for waiting_input under maxConcurrentRuns=1", async () => {
		const dir = makeTempDir();
		let seq = 0;
		const { models, model, authSource } = await startGateway((body, res) => {
			seq++;
			const headerText = JSON.stringify(body.instructions ?? "") + JSON.stringify((body.input ?? []).slice(0, 1));
			if (headerText.includes("[CHILD]")) {
				return sendText(res, "child-finished", `r_${seq}`);
			}
			const hasToolOut = (body.input ?? []).some((x: any) => x.type === "function_call_output");
			if (!hasToolOut) {
				return sendCall(res, `c_${seq}`, "enqueue_child", {}, `r_${seq}`);
			}
			return sendCall(res, `ask_${seq}`, "ask_user", { question: "need confirmation?" }, `r_${seq}`);
		});

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "rt.db"),
			models,
			defaultModel: model,
			defaultAuthSource: authSource,
			maxConcurrentRuns: 1,
		});
		closers.push(() => runtime.close());

		let childId = "";
		let childRunId = "";
		const parent = runtime.createSession({
			id: "parent_suspend",
			tools: [
				{
					name: "enqueue_child",
					label: "Enqueue Child",
					description: "Queue a child run while holding the sole slot",
					parameters: obj({}),
					execute: async () => {
						const child = runtime.createSession({ id: "child_suspend", systemPrompt: "[CHILD]" });
						childId = child.id;
						childRunId = runtime.submit(child.id, "do child work").runId;
						return { content: [{ type: "text", text: "queued" }], details: {} };
					},
				},
			],
		});

		const parentRun = runtime.submit(parent.id, "start");
		await runtime.waitForRun(parent.id, parentRun.runId);
		expect(runtime.getRun(parent.id, parentRun.runId)?.status).toBe("waiting_input");

		// Wait explicitly on status change (bounded) — must NOT require manual startPending()!
		const deadline = Date.now() + 1_000;
		while (Date.now() < deadline) {
			if (runtime.getRun(childId, childRunId)?.status === "completed") break;
			await new Promise((r) => setTimeout(r, 15));
		}
		expect(runtime.getRun(childId, childRunId)?.status).toBe("completed");
	});

	it("emits tool.completed exactly once per executed tool call", async () => {
		const dir = makeTempDir();
		let seq = 0;
		const { models, model, authSource } = await startGateway((body, res) => {
			seq++;
			const hasToolOut = (body.input ?? []).some((x: any) => x.type === "function_call_output");
			if (!hasToolOut) {
				return sendCall(res, `calc_${seq}`, "calculate", { expression: "21*2" }, `r_${seq}`);
			}
			return sendText(res, "42", `r_${seq}`);
		});

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "rt.db"),
			models,
			defaultModel: model,
			defaultAuthSource: authSource,
			maxConcurrentRuns: 1,
		});
		closers.push(() => runtime.close());

		const sess = runtime.createSession({ id: "s_single_evt", tools: [createCalculateTool()] });
		const run = runtime.submit(sess.id, "calc 21*2");
		await runtime.waitForRun(sess.id, run.runId);

		const completedEvents = runtime.listEvents(sess.id, run.runId).filter((e) => e.type === "tool.completed");
		expect(completedEvents).toHaveLength(1);
		expect(completedEvents[0]?.payload.toolName).toBe("calculate");
		expect(completedEvents[0]?.payload.attempt).toBe(1);
	});

	it("upgrades an existing M2 (v3) database cleanly without promoting plain sessions and stays readOnly-safe", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "legacy-v3.db");
		// Seed a genuine M2 v3 schema DB with one plain session and one completed run.
		const raw = new DatabaseSync(dbPath);
		raw.exec(`
			CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO schema_meta (key, value) VALUES ('schema_version', '3');
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY, title TEXT, system_prompt TEXT,
				model_provider TEXT NOT NULL, model_id TEXT NOT NULL, model_api TEXT NOT NULL,
				model_base_url TEXT, active_run_id TEXT, next_seq INTEGER NOT NULL DEFAULT 1,
				created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
			);
			CREATE TABLE runs (
				id TEXT PRIMARY KEY, session_id TEXT NOT NULL, epoch INTEGER NOT NULL,
				status TEXT NOT NULL, prompt_text TEXT NOT NULL, result_text TEXT, error_summary TEXT,
				turns_used INTEGER NOT NULL DEFAULT 0, tool_calls_used INTEGER NOT NULL DEFAULT 0,
				max_turns INTEGER NOT NULL, max_tool_calls INTEGER NOT NULL,
				limit_kind TEXT, limit_used INTEGER, limit_max INTEGER,
				cancel_requested INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL, started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER
			);
			CREATE TABLE messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT,
				seq INTEGER NOT NULL, role TEXT NOT NULL, tool_call_id TEXT,
				payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
			);
			CREATE TABLE run_inputs (
				id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, epoch INTEGER NOT NULL,
				kind TEXT NOT NULL, status TEXT NOT NULL, text TEXT NOT NULL,
				created_at INTEGER NOT NULL, consumed_at INTEGER, sent_at INTEGER, discarded_at INTEGER
			);
			CREATE TABLE pending_requests (
				id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, epoch INTEGER NOT NULL,
				kind TEXT NOT NULL, status TEXT NOT NULL, prompt TEXT NOT NULL, options_json TEXT,
				tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, args_hash TEXT, args_summary_json TEXT,
				resource_version TEXT, response_text TEXT, decision_note TEXT, result_message_id INTEGER,
				expires_at INTEGER, created_at INTEGER NOT NULL, resolved_at INTEGER, consumed_at INTEGER
			);
			CREATE TABLE events (
				id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT,
				seq INTEGER NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
			);
			CREATE TABLE tool_executions (
				id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, tool_call_id TEXT NOT NULL,
				tool_name TEXT NOT NULL, args_hash TEXT NOT NULL, args_summary_json TEXT,
				replay_policy TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1,
				is_error INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER, approval_id TEXT,
				result_message_id INTEGER, error_summary TEXT, recovery_note TEXT,
				retry_allowed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
			);
			INSERT INTO sessions VALUES ('legacy_1', 'old-chat', NULL, 'mock', 'mock-model', 'openai-responses', NULL, NULL, 3, 100, 100);
			INSERT INTO runs VALUES ('legacy_run_1', 'legacy_1', 1, 'completed', 'hi', 'hello', NULL, 1, 0, 8, 16, NULL, NULL, NULL, 0, 100, 100, 101, 101);
		`);
		raw.close();

		const { models, model, authSource } = await startGateway((_b, res) => sendText(res, "ok", "r_1"));

		// readOnly inspection of unmigrated v3 DB must succeed without mutating schema.
		const ro = openRuntime({ dbPath, readOnly: true, defaultModel: model });
		expect(ro.runtime.getSession("legacy_1")?.role).toBeUndefined();
		expect(ro.runtime.getRun("legacy_1", "legacy_run_1")?.inputKind).toBe("user");
		await ro.runtime.close();

		// Writable open upgrades v3 -> v4 safely, keeping legacy session plain (no promotion!).
		const { runtime } = openRuntime({
			dbPath,
			models,
			defaultModel: model,
			defaultAuthSource: authSource,
			maxConcurrentRuns: 1,
		});
		closers.push(() => runtime.close());

		const legacy = runtime.getSession("legacy_1");
		expect(legacy?.role).toBeUndefined();
		expect(legacy?.parentSessionId).toBeUndefined();
		expect(runtime.getRun("legacy_1", "legacy_run_1")?.resultText).toBe("hello");
		expect(runtime.getRun("legacy_1", "legacy_run_1")?.inputKind).toBe("user");

		// sourceEventId deduplication & idempotent submit return existing run without throwing.
		const p = runtime.createSession({ id: "parent_x", role: "secretary" });
		const c = runtime.createSession({ id: "child_x", role: "worker", parentSessionId: p.id });
		const cr = runtime.submit(c.id, "child work");
		await runtime.waitForRun(c.id, cr.runId);
		const ev = runtime.listEvents(c.id, cr.runId).find((e) => e.type === "run.completed")!;
		expect(runtime.listUndeliveredChildEvents({ parentSessionId: p.id, types: ["run.completed"] })).toHaveLength(1);

		const first = runtime.submit(p.id, "notice-1", { sourceEventId: ev.id, inputKind: "notice" });
		const second = runtime.submit(p.id, "notice-1-dup", { sourceEventId: ev.id, inputKind: "notice" });
		expect(second.runId).toBe(first.runId);
		expect(second.reused).toBe(true);
		expect(runtime.listUndeliveredChildEvents({ parentSessionId: p.id, types: ["run.completed"] })).toHaveLength(0);
		await runtime.waitForSessionIdle(p.id);
	});
});
