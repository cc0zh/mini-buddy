import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTool } from "../src/engine/index.ts";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { openRuntime, type Runtime } from "../src/runtime/index.ts";
import { createCalculateTool, createFileReadTool } from "../src/tools/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-m2-1-"): string {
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

function sendToolCall(
	res: http.ServerResponse,
	callId: string,
	name: string,
	args: Record<string, unknown>,
	id: string,
) {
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
		response: { id, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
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
		response: { id, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
	});
	res.end();
}

function startGateway(
	handler: (body: Record<string, any>, res: http.ServerResponse, idx: number) => void,
): Promise<{ baseUrl: string; requests: Record<string, any>[] }> {
	const requests: Record<string, any>[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, any>;
			const idx = requests.length;
			requests.push(body);
			handler(body, res, idx);
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			closers.push(
				() =>
					new Promise<void>((done) => {
						server.closeAllConnections?.();
						server.close(() => done());
					}),
			);
			resolve({ baseUrl: `http://127.0.0.1:${port}/v1`, requests });
		});
	});
}

function lastUserText(input: Array<Record<string, any>> | undefined): string {
	const items = input ?? [];
	for (let i = items.length - 1; i >= 0; i--) {
		if (items[i].role === "user") return JSON.stringify(items[i].content ?? "");
	}
	return "";
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function createRt(opts: {
	dbPath: string;
	baseUrl: string;
	apiKey?: string;
	maxConcurrentRuns?: number;
	defaultLimits?: { maxTurns?: number; maxToolCalls?: number };
}) {
	const key = opts.apiKey ?? "sk-m2-1-local-fake-key-0001";
	const models = createModelRegistry({
		env: { M21_KEY: key },
		providers: [
			createCustomOpenAIProvider({
				id: "local-m21",
				baseUrl: opts.baseUrl,
				modelId: "m21-model",
				api: "openai-responses",
				apiKeyEnv: "M21_KEY",
			}),
		],
	});
	const { model, authSource } = await selectConfiguredModel(models, { provider: "local-m21", modelId: "m21-model" });
	const opened = openRuntime({
		dbPath: opts.dbPath,
		models,
		defaultModel: model,
		defaultAuthSource: authSource,
		redactSecrets: [key],
		maxConcurrentRuns: opts.maxConcurrentRuns,
		defaultLimits: opts.defaultLimits,
	});
	closers.push(() => opened.runtime.close());
	return opened;
}

function assertPairingPerRun(runtime: Runtime, sessionId: string): void {
	const byRun = new Map<string, Array<{ role: string; toolCallIds?: string[]; toolCallId?: string }>>();
	for (const rec of runtime.getHistory(sessionId)) {
		const rid = rec.runId ?? "__none__";
		if (!byRun.has(rid)) byRun.set(rid, []);
		if (rec.role === "assistant") {
			const ids = (rec.message as AssistantMessage).content
				.filter((b): b is { type: "toolCall"; id: string; name: string; arguments: any } => b.type === "toolCall")
				.map((b) => b.id);
			byRun.get(rid)!.push({ role: "assistant", toolCallIds: ids });
		} else if (rec.role === "toolResult") {
			byRun.get(rid)!.push({ role: "toolResult", toolCallId: (rec.message as ToolResultMessage).toolCallId });
		}
	}
	for (const [rid, items] of byRun) {
		const expected = new Set<string>();
		const got = new Set<string>();
		for (const item of items) {
			if (item.toolCallIds) {
				for (const id of item.toolCallIds) expected.add(id);
			}
			if (item.toolCallId) {
				expect(expected.has(item.toolCallId), `run ${rid}: orphan toolResult ${item.toolCallId}`).toBe(true);
				expect(got.has(item.toolCallId), `run ${rid}: duplicate toolResult ${item.toolCallId}`).toBe(false);
				got.add(item.toolCallId);
			}
		}
		expect(got.size, `run ${rid}: unpaired toolCall`).toBe(expected.size);
	}
}

describe("M2-1 Runtime — Cross-Process Continuation, Control, Isolation & Safety", () => {
	it("reopens across 3 OS processes via runtime-demo CLI: status sends 0 requests, follow-up uses saved quote", () => {
		const dir = makeTempDir("mini-buddy-m21-cli-");

		const start = spawnSync(process.execPath, ["src/dev/runtime-demo.ts", "start", "--dir", dir], {
			cwd: process.cwd(),
			encoding: "utf8",
		});
		expect(start.status, start.stderr).toBe(0);
		expect(start.stdout).toContain("600");

		// Reopen to inspect ONLY — must send ZERO gateway requests.
		const status = spawnSync(process.execPath, ["src/dev/runtime-demo.ts", "status", "--dir", dir], {
			cwd: process.cwd(),
			encoding: "utf8",
		});
		expect(status.status, status.stderr).toBe(0);
		expect(status.stdout).toContain("gatewayRequests=0");
		expect(status.stdout).toContain("600");

		// Reopen & ask follow-up WITHOUT re-supplying quote data!
		const ask = spawnSync(
			process.execPath,
			["src/dev/runtime-demo.ts", "ask", "--dir", dir, "--prompt", "换成三年呢"],
			{ cwd: process.cwd(), encoding: "utf8" },
		);
		expect(ask.status, ask.stderr).toBe(0);
		expect(ask.stdout).toContain("1530");
		expect(ask.stdout).not.toContain("ERROR: prior quote output missing");
	});

	it("preserves exact toolCall/toolResult history across real process reopen and allows same toolCallId across runs", async () => {
		const dir = makeTempDir();
		const docsDir = path.join(dir, "docs");
		fs.mkdirSync(docsDir, { recursive: true });
		fs.writeFileSync(
			path.join(docsDir, "quote.txt"),
			"unit_price=120\nseats=5\nyears=1\ndiscount_3yr=0.15\n",
			"utf8",
		);
		const dbPath = path.join(dir, "rt.sqlite");
		const gw = await startGateway((body, res, idx) => {
			const items = (body.input ?? []) as Array<Record<string, any>>;
			const outputs = items.filter((i) => i.type === "function_call_output");
			const latest = lastUserText(items);
			if (latest.includes("RUN_TWO")) {
				// Reuse IDENTICAL call_id "same_id" across runs to prove NO session-wide dedup collision!
				if (outputs.length < 2) {
					sendToolCall(res, "same_id", "calculate", { expression: "20 + 2" }, `r_${idx}`);
					return;
				}
				const lastOut = outputs[outputs.length - 1];
				sendText(res, `run2=${lastOut.output}`, `r_${idx}`);
				return;
			}
			if (outputs.length === 0) {
				sendToolCall(res, "same_id", "calculate", { expression: "10 + 1" }, `r_${idx}`);
				return;
			}
			sendText(res, `run1=${outputs[0].output}`, `r_${idx}`);
		});

		const first = await createRt({ dbPath, baseUrl: gw.baseUrl });
		const tools = [createFileReadTool({ allowedRoots: [docsDir] }), createCalculateTool()];
		first.runtime.createSession({ id: "s-same", tools });
		const r1 = first.runtime.submit("s-same", "RUN_ONE");
		const d1 = await first.runtime.waitForRun("s-same", r1.runId);
		expect(d1?.resultText).toContain("11");
		first.runtime.close();

		// Reopen fresh Runtime on same SQLite file
		const second = await createRt({ dbPath, baseUrl: gw.baseUrl });
		expect(gw.requests).toHaveLength(2); // opening DB did NOT call gateway
		second.runtime.configureSession("s-same", { tools });
		const r2 = second.runtime.submit("s-same", "RUN_TWO");
		const d2 = await second.runtime.waitForRun("s-same", r2.runId);
		expect(d2?.resultText).toContain("22");
		expect(d2?.resultText).not.toContain("run2=11");

		// Confirm the gateway request for RUN_TWO carried RUN_ONE's tool call & result intact!
		const run2Req = gw.requests[2].input as Array<Record<string, any>>;
		expect(run2Req.some((i) => i.type === "function_call" && i.call_id === "same_id")).toBe(true);
		expect(run2Req.some((i) => i.type === "function_call_output" && String(i.output).includes("11"))).toBe(true);
		assertPairingPerRun(second.runtime, "s-same");
	});

	it("tracks steer accepted -> consumed -> sent_to_model, keeps queued work separate, and auto-advances queues", async () => {
		const dir = makeTempDir();
		const started = deferred();
		const release = deferred();

		const gw = await startGateway((body, res, idx) => {
			const inputText = JSON.stringify(body.input ?? []);
			const latest = lastUserText(body.input);
			if (idx === 0) {
				sendToolCall(res, "c1", "slow_step", { note: "go" }, "r0");
				return;
			}
			if (idx === 1) {
				expect(inputText).toContain("BUDGET_150");
				expect(inputText).not.toContain("QUEUED_RUN_2");
				sendText(res, "run1_with_budget_150", "r1");
				return;
			}
			expect(latest).toContain("QUEUED_RUN_2");
			sendText(res, "run2_done", "r2");
		});

		const slowTool: AgentTool<any> = {
			name: "slow_step",
			label: "slow_step",
			description: "pause briefly",
			parameters: obj({ note: str() }),
			execute: async () => {
				started.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "step_done" }], details: {} };
			},
		};

		const { runtime } = await createRt({ dbPath: path.join(dir, "rt.sqlite"), baseUrl: gw.baseUrl });
		const s = runtime.createSession({ id: "s-steer", tools: [slowTool] });

		expect(runtime.steer(s.id, "idle-steer").accepted).toBe(false);
		expect(runtime.steer(s.id, "   ").accepted).toBe(false);

		const r1 = runtime.submit(s.id, "Start run 1");
		await started.promise;

		const r2 = runtime.submit(s.id, "QUEUED_RUN_2");
		expect(r2.status).toBe("queued");
		expect(runtime.steer(s.id, "wrong-run", r2.runId).accepted).toBe(false);

		const steerRes = runtime.steer(s.id, "BUDGET_150", r1.runId);
		expect(steerRes.accepted).toBe(true);
		// Immediately after steer(): strictly accepted, NOT yet consumed or sent_to_model!
		expect(runtime.listInputs(s.id, r1.runId)[0].status).toBe("accepted");

		release.resolve();
		await runtime.waitForRun(s.id, r1.runId);
		await runtime.waitForSessionIdle(s.id);

		expect(runtime.listInputs(s.id, r1.runId)[0].status).toBe("sent_to_model");
		expect(runtime.getRun(s.id, r1.runId)?.resultText).toBe("run1_with_budget_150");
		expect(runtime.getRun(s.id, r2.runId)?.status).toBe("completed");
		expect(runtime.getRun(s.id, r2.runId)?.resultText).toBe("run2_done");

		const eventTypes = runtime.listEvents(s.id, r1.runId).map((e) => e.type);
		expect(eventTypes.indexOf("input.accepted")).toBeLessThan(eventTypes.indexOf("input.consumed"));
		expect(eventTypes.indexOf("input.consumed")).toBeLessThan(eventTypes.indexOf("input.sent_to_model"));
		assertPairingPerRun(runtime, s.id);
	});

	it("does not run pre-existing queued work on open(), advances automatically after startPending(), and respects maxConcurrentRuns", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "q.sqlite");
		const gw = await startGateway((body, res, idx) => {
			sendText(res, `ans:${lastUserText(body.input)}`, `r_${idx}`);
		});

		const first = await createRt({ dbPath, baseUrl: gw.baseUrl });
		first.runtime.createSession({ id: "s-q" });
		// Seed 2 queued runs directly to simulate persisted backlog across restart.
		const db = new DatabaseSync(dbPath);
		try {
			const now = Date.now();
			db.prepare("UPDATE sessions SET next_seq = 10 WHERE id = 's-q'").run();
			db.prepare(
				"INSERT INTO runs (id, session_id, epoch, status, prompt_text, max_turns, max_tool_calls, cancel_requested, created_at, updated_at) VALUES ('q1', 's-q', 2, 'queued', 'First queued', 8, 16, 0, ?, ?)",
			).run(now, now);
			db.prepare(
				"INSERT INTO runs (id, session_id, epoch, status, prompt_text, max_turns, max_tool_calls, cancel_requested, created_at, updated_at) VALUES ('q2', 's-q', 3, 'queued', 'Second queued', 8, 16, 0, ?, ?)",
			).run(now + 1, now + 1);
		} finally {
			db.close();
		}
		first.runtime.close();

		const second = await createRt({ dbPath, baseUrl: gw.baseUrl, maxConcurrentRuns: 1 });
		expect(gw.requests).toHaveLength(0); // open() did NOT fire any LLM request!
		expect(second.runtime.getRun("s-q", "q1")?.status).toBe("queued");

		// ONE explicit kick advances both q1 and q2 automatically.
		const kicked = second.runtime.startPending();
		expect(kicked.map((r) => r.id)).toEqual(["q1"]);
		await second.runtime.waitForSessionIdle("s-q");
		expect(second.runtime.getRun("s-q", "q1")?.status).toBe("completed");
		expect(second.runtime.getRun("s-q", "q2")?.status).toBe("completed");
	});

	it("isolates sessions, stops only targeted (sessionId, runId), discards cancelled steers, and handles interrupted head safely", async () => {
		const dir = makeTempDir();
		const docsA = path.join(dir, "docsA");
		fs.mkdirSync(docsA, { recursive: true });
		fs.writeFileSync(path.join(docsA, "secret-a.txt"), "ONLY_FOR_A", "utf8");
		const started = deferred();
		const release = deferred();

		const gw = await startGateway((body, res, idx) => {
			const latest = lastUserText(body.input);
			if (latest.includes("ACT_A")) {
				sendToolCall(res, "hold_a", "hold", { note: "x" }, `ra_${idx}`);
				return;
			}
			if (latest.includes("TRY_READ_A") && !(body.input ?? []).some((i: any) => i.type === "function_call_output")) {
				sendToolCall(res, "steal_a", "file_read", { path: "secret-a.txt" }, `rb_${idx}`);
				return;
			}
			sendText(res, `done:${latest}`, `r_${idx}`);
		});

		const holdTool: AgentTool<any> = {
			name: "hold",
			label: "hold",
			description: "hold",
			parameters: obj({ note: str() }),
			execute: async () => {
				started.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};

		const dbPath = path.join(dir, "iso.sqlite");
		const { runtime } = await createRt({ dbPath, baseUrl: gw.baseUrl });
		const sA = runtime.createSession({ id: "sA", tools: [holdTool, createFileReadTool({ allowedRoots: [docsA] })] });
		const sB = runtime.createSession({ id: "sB", tools: [] });

		const rA1 = runtime.submit(sA.id, "ACT_A");
		await started.promise;
		const rA2 = runtime.submit(sA.id, "QUEUED_CANCEL");
		const rA3 = runtime.submit(sA.id, "QUEUED_KEEP");
		const unconsumedSteer = runtime.steer(sA.id, "NEVER_DELIVERED_STEER", rA1.runId);
		expect(unconsumedSteer.accepted).toBe(true);

		// Session B cannot read Session A's files AND cannot stop Session A's run!
		const rB = runtime.submit(sB.id, "TRY_READ_A");
		await runtime.waitForRun(sB.id, rB.runId);
		expect(
			runtime
				.getHistory(sB.id)
				.map((m) => JSON.stringify(m.message))
				.join(""),
		).not.toContain("ONLY_FOR_A");
		expect(runtime.stopRun(sB.id, rA1.runId).cancelled).toBe(false);

		// Stop queued rA2 -> rA1 stays running
		expect(runtime.stopRun(sA.id, rA2.runId).cancelled).toBe(true);
		expect(runtime.getRun(sA.id, rA1.runId)?.status).toBe("running");

		// Stop active rA1 -> discards unconsumed steer, advances rA3 cleanly
		expect(runtime.stopRun(sA.id, rA1.runId).cancelled).toBe(true);
		release.resolve();
		await runtime.waitForRun(sA.id, rA1.runId);
		await runtime.waitForSessionIdle(sA.id);

		expect(runtime.getRun(sA.id, rA1.runId)?.status).toBe("cancelled");
		expect(runtime.getRun(sA.id, rA2.runId)?.status).toBe("cancelled");
		expect(runtime.getRun(sA.id, rA3.runId)?.status).toBe("completed");
		expect(runtime.listInputs(sA.id, rA1.runId)[0].status).toBe("discarded");
		expect(runtime.stopRun(sA.id, rA3.runId).cancelled).toBe(false);
		assertPairingPerRun(runtime, sA.id);
		assertPairingPerRun(runtime, sB.id);

		// Interrupted head blocks queue until explicitly cancelled
		runtime.close();
		const db = new DatabaseSync(dbPath);
		try {
			const now = Date.now();
			db.prepare(
				"INSERT INTO runs (id, session_id, epoch, status, prompt_text, max_turns, max_tool_calls, cancel_requested, created_at, started_at, updated_at) VALUES ('int1', 'sB', 50, 'running', 'crashed', 8, 16, 0, ?, ?, ?)",
			).run(now, now, now);
			db.prepare(
				"INSERT INTO runs (id, session_id, epoch, status, prompt_text, max_turns, max_tool_calls, cancel_requested, created_at, updated_at) VALUES ('afterInt', 'sB', 51, 'queued', 'after_int', 8, 16, 0, ?, ?)",
			).run(now + 1, now + 1);
		} finally {
			db.close();
		}

		const reopened = await createRt({ dbPath, baseUrl: gw.baseUrl });
		expect(reopened.recovery.interruptedRuns).toBe(1);
		expect(reopened.runtime.getRun("sB", "int1")?.status).toBe("interrupted");
		expect(reopened.runtime.startPending()).toEqual([]); // blocked by interrupted head!
		expect(reopened.runtime.stopRun("sB", "int1").cancelled).toBe(true);
		await reopened.runtime.waitForSessionIdle("sB");
		expect(reopened.runtime.getRun("sB", "afterInt")?.status).toBe("completed");
	});

	it("scrubs secrets & raw HTTP 500 bodies from SQLite, recovers after error/limit, and validates public boundary inputs", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "sec.sqlite");
		const fakeKey = "sk-m21-ultra-secret-token-999999";
		const rawLeak = "RAW_INTERNAL_PROVIDER_DUMP_XYZ";
		let n = 0;

		const gw = await startGateway((body, res) => {
			n++;
			const latest = lastUserText(body.input);
			if (latest.includes("BOOM_500")) {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: `${rawLeak} Bearer ${fakeKey}` } }));
				return;
			}
			if (latest.includes("LIMIT_LOOP")) {
				sendToolCall(res, `loop_${n}`, "calculate", { expression: "1 + 1" }, `rl_${n}`);
				return;
			}
			sendText(res, `OK:${latest}`, `ro_${n}`);
		});

		expect(() => openRuntime({ dbPath, defaultModel: {} as any, maxConcurrentRuns: 0 })).toThrow();

		const { runtime } = await createRt({
			dbPath,
			baseUrl: gw.baseUrl,
			apiKey: fakeKey,
			defaultLimits: { maxTurns: 2, maxToolCalls: 1 },
		});
		const s = runtime.createSession({ id: "s-sec", tools: [createCalculateTool()] });

		// Empty / whitespace boundary checks
		expect(() => runtime.submit(s.id, "")).toThrow();
		expect(() => runtime.submit(s.id, "   \n\t  ")).toThrow();

		// Error run
		const rErr = runtime.submit(s.id, `BOOM_500 token=${fakeKey}`);
		const dErr = await runtime.waitForRun(s.id, rErr.runId);
		expect(dErr?.status).toBe("failed");

		// Limit run
		const rLim = runtime.submit(s.id, "LIMIT_LOOP");
		const dLim = await runtime.waitForRun(s.id, rLim.runId);
		expect(dLim?.status).toBe("failed");
		expect(dLim?.limitKind).toBeDefined();

		// Unicode / emoji / multiline follow-up succeeds cleanly!
		const weirdPrompt = "  继续核算 🚀\n第二行：确认 OK  ";
		const rOk = runtime.submit(s.id, weirdPrompt);
		const dOk = await runtime.waitForRun(s.id, rOk.runId);
		expect(dOk?.status).toBe("completed");
		expect(dOk?.resultText).toContain("继续核算");

		// Verify raw SQLite tables never contain secret or raw gateway error body!
		const db = new DatabaseSync(dbPath);
		const dump = JSON.stringify({
			runs: db.prepare("SELECT * FROM runs").all(),
			messages: db.prepare("SELECT * FROM messages").all(),
			events: db.prepare("SELECT * FROM events").all(),
			inputs: db.prepare("SELECT * FROM run_inputs").all(),
		});
		db.close();
		expect(dump).not.toContain(fakeKey);
		expect(dump).not.toContain(rawLeak);
		assertPairingPerRun(runtime, s.id);
	});
});
