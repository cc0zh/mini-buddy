import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { openRuntime, type Runtime, RuntimeBusyError, type ToolBindingEntry } from "../src/runtime/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-m2-3-"): string {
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
	calls: Array<{ callId: string; name: string; args: Record<string, unknown> }>,
	id: string,
) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	calls.forEach((c, idx) => {
		const raw = JSON.stringify(c.args);
		const itemId = `fc_${c.callId}`;
		sse(res, "response.output_item.added", {
			type: "response.output_item.added",
			output_index: idx,
			item: {
				id: itemId,
				type: "function_call",
				call_id: c.callId,
				name: c.name,
				arguments: "",
				status: "in_progress",
			},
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
			item: {
				id: itemId,
				type: "function_call",
				call_id: c.callId,
				name: c.name,
				arguments: raw,
				status: "completed",
			},
		});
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

function startGateway(handler: (body: Record<string, any>, res: http.ServerResponse, idx: number) => void) {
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
	return new Promise<{ baseUrl: string; requests: Record<string, any>[] }>((resolve) => {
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

async function openTestRt(opts: {
	dbPath: string;
	baseUrl: string;
	readOnly?: boolean;
	defaultLimits?: { maxTurns?: number; maxToolCalls?: number };
}) {
	const models = createModelRegistry({
		env: { M23_KEY: "sk-m2-3-local-fake-key-0003" },
		providers: [
			createCustomOpenAIProvider({
				id: "local-m23",
				baseUrl: opts.baseUrl,
				modelId: "m23-model",
				api: "openai-responses",
				apiKeyEnv: "M23_KEY",
			}),
		],
	});
	const { model, authSource } = await selectConfiguredModel(models, { provider: "local-m23", modelId: "m23-model" });
	const opened = openRuntime({
		dbPath: opts.dbPath,
		readOnly: opts.readOnly,
		models,
		defaultModel: model,
		defaultAuthSource: authSource,
		redactSecrets: ["sk-m2-3-local-fake-key-0003"],
		defaultLimits: opts.defaultLimits,
	});
	closers.push(() => opened.runtime.close());
	return opened;
}

function countLines(filePath: string): number {
	if (!fs.existsSync(filePath)) return 0;
	const raw = fs.readFileSync(filePath, "utf8").trim();
	return raw ? raw.split(/\r?\n/).length : 0;
}

function assertPairingPerRun(runtime: Runtime, sessionId: string): void {
	const byRun = new Map<string, Array<{ ids?: string[]; id?: string }>>();
	for (const rec of runtime.getHistory(sessionId)) {
		const rid = rec.runId ?? "__none__";
		if (!byRun.has(rid)) byRun.set(rid, []);
		if (rec.role === "assistant") {
			const ids = (rec.message as AssistantMessage).content
				.filter((b): b is { type: "toolCall"; id: string; name: string; arguments: any } => b.type === "toolCall")
				.map((b) => b.id);
			byRun.get(rid)!.push({ ids });
		} else if (rec.role === "toolResult") {
			byRun.get(rid)!.push({ id: (rec.message as ToolResultMessage).toolCallId });
		}
	}
	for (const [rid, items] of byRun) {
		const expected = new Set<string>();
		const got = new Set<string>();
		for (const item of items) {
			for (const id of item.ids ?? []) expected.add(id);
			if (item.id) {
				expect(expected.has(item.id), `run ${rid}: orphan ${item.id}`).toBe(true);
				expect(got.has(item.id), `run ${rid}: dup ${item.id}`).toBe(false);
				got.add(item.id);
			}
		}
		expect(got.size, `run ${rid}: unpaired`).toBe(expected.size);
	}
}

function waitForSignal(child: ReturnType<typeof spawn>, marker: string): Promise<void> {
	return new Promise((resolve, reject) => {
		let buf = "";
		let errBuf = "";
		const timer = setTimeout(
			() => reject(new Error(`Timeout waiting for "${marker}". out=${buf} err=${errBuf}`)),
			8000,
		);
		child.stdout?.on("data", (d: Buffer) => {
			buf += d.toString("utf8");
			if (buf.includes(marker)) {
				clearTimeout(timer);
				resolve();
			}
		});
		child.stderr?.on("data", (d: Buffer) => {
			errBuf += d.toString("utf8");
		});
		child.on("close", (code, sig) => {
			clearTimeout(timer);
			reject(new Error(`Child exited early code=${code} sig=${sig} out=${buf} err=${errBuf}`));
		});
	});
}

function writeChildScript(filePath: string): void {
	const schemaUrl = import.meta.resolve("@earendil-works/pi-schema");
	const modelUrl = new URL("../src/model/index.ts", import.meta.url).href;
	const rtUrl = new URL("../src/runtime/index.ts", import.meta.url).href;
	fs.writeFileSync(
		filePath,
		`
import fs from "node:fs";
import { obj, str } from "${schemaUrl}";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "${modelUrl}";
import { openRuntime } from "${rtUrl}";

const [mode, dbPath, effectLog, safeLog, baseUrl] = process.argv.slice(2);
const models = createModelRegistry({
	env: { K: "fake" },
	providers: [createCustomOpenAIProvider({ id: "g", baseUrl, modelId: "m", api: "openai-responses", apiKeyEnv: "K" })],
});
const { model, authSource } = await selectConfiguredModel(models, { provider: "g", modelId: "m" });
const { runtime } = openRuntime({ dbPath, models, defaultModel: model, defaultAuthSource: authSource });

const onceOp = {
	replay: "never",
	tool: {
		name: "once_op", label: "once_op", description: "once", parameters: obj({ note: str() }),
		execute: async (id, args) => {
			if (mode === "before_effect") {
				process.stdout.write("READY_KILL_BEFORE_EFFECT\\n");
				await new Promise(() => {});
			}
			fs.appendFileSync(effectLog, id + ":" + args.note + "\\n", "utf8");
			if (mode === "after_effect_before_receipt" || mode === "partial_parallel") {
				// Wait briefly in parallel case so safe_op persists its receipt first!
				if (mode === "partial_parallel") {
					while (runtime.getToolExecutions("s1").filter((t) => t.toolName === "safe_op" && t.status === "completed").length === 0) {
						await new Promise((r) => setTimeout(r, 10));
					}
				}
				process.stdout.write("READY_KILL_AFTER_EFFECT\\n");
				await new Promise(() => {});
			}
			return { content: [{ type: "text", text: "done:" + args.note }], details: {} };
		},
	},
};

const safeOp = {
	replay: "safe",
	tool: {
		name: "safe_op", label: "safe_op", description: "safe", parameters: obj({ note: str() }),
		execute: async (id, args) => {
			fs.appendFileSync(safeLog, id + ":" + args.note + "\\n", "utf8");
			return { content: [{ type: "text", text: "safe:" + args.note }], details: {} };
		},
	},
};

runtime.createSession({ id: "s1", tools: [onceOp, safeOp] });
runtime.createSession({ id: "sB", tools: [] });
const r1 = runtime.submit("s1", mode === "partial_parallel" ? "PARTIAL" : "DO_ONCE");
if (mode === "after_effect_before_receipt") {
	runtime.submit("s1", "QUEUED_BEHIND_UNKNOWN");
}
await runtime.waitForRun("s1", r1.runId);
runtime.close();
`,
		"utf8",
	);
}

describe("M2-3 Runtime — Real SIGKILL Crash Windows, Partial Receipts, SAFE/QUERY/NEVER & Single-Owner Lock", () => {
	it("Window 1: SIGKILL after intent write & before external effect -> count=0, blocked as UNKNOWN, resolved not_applied(retry) runs once", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "w1.sqlite");
		const effectLog = path.join(dir, "effects.log");
		const safeLog = path.join(dir, "safe.log");
		const script = path.join(dir, "child.ts");
		writeChildScript(script);

		const gw = await startGateway((body, res, idx) => {
			const outputs = (body.input ?? []).filter((i: any) => i.type === "function_call_output");
			if (outputs.length === 0) {
				sendCalls(res, [{ callId: "c1", name: "once_op", args: { note: "w1" } }], `r_${idx}`);
				return;
			}
			sendText(res, `FIN:${outputs[0].output}`, `r_${idx}`);
		});

		const child = spawn(process.execPath, [script, "before_effect", dbPath, effectLog, safeLog, gw.baseUrl], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		await waitForSignal(child, "READY_KILL_BEFORE_EFFECT");
		child.kill("SIGKILL");
		const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
			child.on("close", (code, signal) => r({ code, signal })),
		);
		expect(exit.signal === "SIGKILL" || exit.code !== 0).toBe(true);
		expect(countLines(effectLog)).toBe(0);

		const { runtime, recovery } = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
		expect(recovery.interruptedRuns).toBe(1);
		expect(recovery.unknownToolExecutions).toBe(1);

		let liveCount = 0;
		runtime.configureSession("s1", {
			tools: [
				{
					replay: "never",
					tool: {
						name: "once_op",
						label: "once_op",
						description: "once",
						parameters: obj({ note: str() }),
						execute: async (_id, args) => {
							liveCount++;
							fs.appendFileSync(effectLog, `live:${args.note}\n`, "utf8");
							return { content: [{ type: "text", text: `live_done:${args.note}` }], details: {} };
						},
					},
				},
			],
		});

		const r1 = runtime.listRuns("s1")[0];
		const exec = runtime.getToolExecutions("s1", r1.id)[0];
		expect((await runtime.resumeRun("s1", r1.id)).status).toBe("blocked_unknown");
		expect(liveCount).toBe(0);

		expect(runtime.resolveUnknown("s1", r1.id, exec.toolCallId, { status: "not_applied", retry: true }).ok).toBe(
			true,
		);
		expect((await runtime.resumeRun("s1", r1.id)).status).toBe("resumed");
		const done = await runtime.waitForRun("s1", r1.id);
		expect(done?.status).toBe("completed");
		expect(liveCount).toBe(1);
		expect(countLines(effectLog)).toBe(1);
		assertPairingPerRun(runtime, "s1");
	});

	it("Window 2: SIGKILL after external effect & before receipt -> count=1, UNKNOWN blocks same session queue, other session works, reconcile prevents replay", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "w2.sqlite");
		const effectLog = path.join(dir, "effects.log");
		const safeLog = path.join(dir, "safe.log");
		const script = path.join(dir, "child.ts");
		writeChildScript(script);

		const gw = await startGateway((body, res, idx) => {
			const items = (body.input ?? []) as Array<Record<string, any>>;
			const outputs = items.filter((i) => i.type === "function_call_output");
			const text = JSON.stringify(items);
			if (text.includes("SIDE_B")) {
				sendText(res, "SIDE_B_OK", `rb_${idx}`);
				return;
			}
			if (text.includes("QUEUED_BEHIND_UNKNOWN")) {
				if (!text.includes("VERIFIED_APPLIED_TEXT")) {
					throw new Error("Queued run bypassed UNKNOWN!");
				}
				sendText(res, "QUEUED_OK_AFTER_VERIFY", `rq_${idx}`);
				return;
			}
			if (outputs.length === 0) {
				sendCalls(res, [{ callId: "c_once", name: "once_op", args: { note: "bill-2" } }], `r_${idx}`);
				return;
			}
			sendText(res, `FIN:${outputs[0].output}`, `r_${idx}`);
		});

		const child = spawn(
			process.execPath,
			[script, "after_effect_before_receipt", dbPath, effectLog, safeLog, gw.baseUrl],
			{
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		await waitForSignal(child, "READY_KILL_AFTER_EFFECT");

		// While child is ALIVE: second writer MUST throw RuntimeBusyError, readOnly MUST succeed!
		expect(() =>
			openRuntime({
				dbPath,
				defaultModel: {
					id: "x",
					name: "x",
					api: "openai-responses",
					provider: "p",
					baseUrl: "",
					reasoning: false,
					input: [],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1,
					maxTokens: 1,
				},
			}),
		).toThrow(RuntimeBusyError);

		const ro = await openTestRt({ dbPath, baseUrl: gw.baseUrl, readOnly: true });
		expect(ro.runtime.listRuns("s1")[0].status).toBe("running"); // NOT falsely marked interrupted!
		expect(() => ro.runtime.submit("s1", "nope")).toThrow();
		ro.runtime.close();

		child.kill("SIGKILL");
		await new Promise((r) => child.on("close", r));
		expect(countLines(effectLog)).toBe(1);

		// Dead owner's stale lock is safely reclaimed!
		const { runtime, recovery } = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
		expect(recovery.interruptedRuns).toBe(1);
		expect(recovery.unknownToolExecutions).toBe(1);

		// Other session sB still works cleanly while s1 is blocked on UNKNOWN!
		const rB = runtime.submit("sB", "SIDE_B");
		expect((await runtime.waitForRun("sB", rB.runId))?.resultText).toBe("SIDE_B_OK");

		const r1 = runtime.listRuns("s1")[0];
		const rQ = runtime.listRuns("s1")[1];
		const exec = runtime.getToolExecutions("s1", r1.id)[0];
		expect(runtime.startPending()).toEqual([]); // Queued rQ cannot bypass interrupted/UNKNOWN head!
		expect(runtime.getRun("s1", rQ.id)?.status).toBe("queued");

		// Wrong session/run/toolCallId rejected!
		expect(runtime.resolveUnknown("sB", r1.id, exec.toolCallId, { status: "applied", text: "x" }).ok).toBe(false);
		expect(runtime.resolveUnknown("s1", rQ.id, exec.toolCallId, { status: "applied", text: "x" }).ok).toBe(false);
		expect(runtime.resolveUnknown("s1", r1.id, "wrong", { status: "applied", text: "x" }).ok).toBe(false);

		// Blocked before reconcile -> effectLog still strictly 1!
		expect((await runtime.resumeRun("s1", r1.id)).status).toBe("blocked_unknown");
		expect(countLines(effectLog)).toBe(1);

		// Valid reconcile + duplicate rejected!
		expect(
			runtime.resolveUnknown("s1", r1.id, exec.toolCallId, { status: "applied", text: "VERIFIED_APPLIED_TEXT" }).ok,
		).toBe(true);
		expect(runtime.resolveUnknown("s1", r1.id, exec.toolCallId, { status: "applied", text: "DUP" }).ok).toBe(false);

		expect((await runtime.resumeRun("s1", r1.id)).status).toBe("resumed");
		await runtime.waitForRun("s1", r1.id);
		await runtime.waitForSessionIdle("s1");

		expect(runtime.getRun("s1", r1.id)?.resultText).toContain("VERIFIED_APPLIED_TEXT");
		expect(runtime.getRun("s1", rQ.id)?.status).toBe("completed");
		expect(countLines(effectLog)).toBe(1); // STRICTLY 1 — never replayed!
		assertPairingPerRun(runtime, "s1");
	});

	it("Window 3 & Parallel Partial Receipts: SIGKILL after receipt reuses safe_op without re-execution and blocks only once_op", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "w3.sqlite");
		const effectLog = path.join(dir, "effects.log");
		const safeLog = path.join(dir, "safe.log");
		const script = path.join(dir, "child.ts");
		writeChildScript(script);

		const gw = await startGateway((body, res, idx) => {
			const outputs = (body.input ?? []).filter((i: any) => i.type === "function_call_output");
			if (outputs.length === 0) {
				sendCalls(
					res,
					[
						{ callId: "c_safe", name: "safe_op", args: { note: "s" } },
						{ callId: "c_once", name: "once_op", args: { note: "n" } },
					],
					`rp_${idx}`,
				);
				return;
			}
			sendText(res, `BOTH:${outputs.map((o: any) => o.output).join("|")}`, `rp_${idx}`);
		});

		const child = spawn(process.execPath, [script, "partial_parallel", dbPath, effectLog, safeLog, gw.baseUrl], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		await waitForSignal(child, "READY_KILL_AFTER_EFFECT");
		child.kill("SIGKILL");
		await new Promise((r) => child.on("close", r));

		expect(countLines(safeLog)).toBe(1);
		expect(countLines(effectLog)).toBe(1);

		const { runtime } = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
		const r1 = runtime.listRuns("s1")[0];
		const execs = runtime.getToolExecutions("s1", r1.id);
		expect(execs.find((e) => e.toolName === "safe_op")?.status).toBe("completed");
		expect(execs.find((e) => e.toolName === "once_op")?.status).toBe("unknown");

		let safeRetries = 0;
		let onceRetries = 0;
		runtime.configureSession("s1", {
			tools: [
				{
					replay: "safe",
					tool: {
						name: "safe_op",
						label: "safe_op",
						description: "safe",
						parameters: obj({ note: str() }),
						execute: async () => {
							safeRetries++;
							return { content: [{ type: "text", text: "safe_re" }], details: {} };
						},
					},
				},
				{
					replay: "never",
					tool: {
						name: "once_op",
						label: "once_op",
						description: "once",
						parameters: obj({ note: str() }),
						execute: async () => {
							onceRetries++;
							return { content: [{ type: "text", text: "once_re" }], details: {} };
						},
					},
				},
			],
		});

		const onceExec = execs.find((e) => e.toolName === "once_op")!;
		expect((await runtime.resumeRun("s1", r1.id)).status).toBe("blocked_unknown");
		runtime.resolveUnknown("s1", r1.id, onceExec.toolCallId, { status: "applied", text: "verified_once" });
		expect((await runtime.resumeRun("s1", r1.id)).status).toBe("resumed");
		const done = await runtime.waitForRun("s1", r1.id);
		expect(done?.status).toBe("completed");
		expect(done?.resultText).toContain("safe:s");
		expect(done?.resultText).toContain("verified_once");
		expect(safeRetries).toBe(0); // Reused from receipt!
		expect(onceRetries).toBe(0); // Reconciled without replay!
		assertPairingPerRun(runtime, "s1");
	});

	it("handles SAFE retry (respecting permissions & budget) and QUERY probe (applied / not_applied / unknown)", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "sq.sqlite");
		let queryExecs = 0;
		let safeExecs = 0;

		const gw = await startGateway((body, res, idx) => {
			const outputs = (body.input ?? []).filter((i: any) => i.type === "function_call_output");
			sendText(res, `OK:${outputs.map((o: any) => o.output).join(",")}`, `r_${idx}`);
		});

		const seed = (sessionId: string, runId: string, callId: string, toolName: string, replay: "safe" | "query") => {
			const db = new DatabaseSync(dbPath);
			try {
				const now = Date.now();
				db.prepare("UPDATE sessions SET next_seq = next_seq + 10 WHERE id = ?").run(sessionId);
				db.prepare(
					"INSERT INTO runs (id, session_id, epoch, status, prompt_text, turns_used, tool_calls_used, max_turns, max_tool_calls, cancel_requested, created_at, started_at, updated_at) VALUES (?, ?, 2, 'running', 'go', 1, 0, 4, 2, 0, ?, ?, ?)",
				).run(runId, sessionId, now, now, now);
				db.prepare(
					"INSERT INTO messages (session_id, run_id, seq, role, tool_call_id, payload_json, created_at) VALUES (?, ?, 2, 'user', NULL, ?, ?)",
				).run(
					sessionId,
					runId,
					JSON.stringify({ role: "user", content: [{ type: "text", text: "go" }], timestamp: now }),
					now,
				);
				const asst = {
					role: "assistant",
					content: [{ type: "toolCall", id: callId, name: toolName, arguments: { note: "x" } }],
					api: "openai-responses",
					provider: "local-m23",
					model: "m23-model",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: now,
				};
				db.prepare(
					"INSERT INTO messages (session_id, run_id, seq, role, tool_call_id, payload_json, created_at) VALUES (?, ?, 3, 'assistant', NULL, ?, ?)",
				).run(sessionId, runId, JSON.stringify(asst), now);
				db.prepare(
					"INSERT INTO tool_executions (id, session_id, run_id, tool_call_id, tool_name, args_hash, replay_policy, status, attempt, is_error, retry_allowed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'h', ?, 'intent', 1, 0, 0, ?, ?)",
				).run(`tex_${callId}`, sessionId, runId, callId, toolName, replay, now, now);
			} finally {
				db.close();
			}
		};

		const first = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
		for (const id of ["s-safe", "s-qa", "s-qn", "s-qu"]) first.runtime.createSession({ id });
		first.runtime.close();

		seed("s-safe", "r-safe", "cs", "safe_t", "safe");
		seed("s-qa", "r-qa", "cqa", "query_t", "query");
		seed("s-qn", "r-qn", "cqn", "query_t", "query");
		seed("s-qu", "r-qu", "cqu", "query_t", "query");

		const { runtime, recovery } = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
		expect(recovery.interruptedRuns).toBe(4);

		const makeSpec = (
			name: string,
			replay: "safe" | "query",
			onExec: () => void,
			verify?: ToolBindingEntry extends never ? never : any,
		): ToolBindingEntry => ({
			replay,
			verify,
			tool: {
				name,
				label: name,
				description: name,
				parameters: obj({ note: str() }),
				execute: async () => {
					onExec();
					return { content: [{ type: "text", text: `exec:${name}` }], details: {} };
				},
			},
		});

		runtime.configureSession("s-safe", {
			tools: [
				makeSpec("safe_t", "safe", () => {
					safeExecs++;
				}),
			],
		});
		runtime.configureSession("s-qa", {
			tools: [
				makeSpec(
					"query_t",
					"query",
					() => {
						queryExecs++;
					},
					async () => ({
						state: "applied",
						result: { content: [{ type: "text", text: "from_probe" }], details: {} },
					}),
				),
			],
		});
		runtime.configureSession("s-qn", {
			tools: [
				makeSpec(
					"query_t",
					"query",
					() => {
						queryExecs++;
					},
					async () => ({ state: "not_applied" }),
				),
			],
		});
		runtime.configureSession("s-qu", {
			tools: [
				makeSpec(
					"query_t",
					"query",
					() => {
						queryExecs++;
					},
					async () => ({ state: "unknown", reason: "unreachable" }),
				),
			],
		});

		expect((await runtime.resumeRun("s-safe", "r-safe")).status).toBe("resumed");
		expect((await runtime.waitForRun("s-safe", "r-safe"))?.status).toBe("completed");
		expect(safeExecs).toBe(1);

		expect((await runtime.resumeRun("s-qa", "r-qa")).status).toBe("resumed");
		expect((await runtime.waitForRun("s-qa", "r-qa"))?.resultText).toContain("from_probe");
		expect(queryExecs).toBe(0);

		expect((await runtime.resumeRun("s-qn", "r-qn")).status).toBe("resumed");
		expect((await runtime.waitForRun("s-qn", "r-qn"))?.status).toBe("completed");
		expect(queryExecs).toBe(1);

		expect((await runtime.resumeRun("s-qu", "r-qu")).status).toBe("blocked_unknown");
		expect(queryExecs).toBe(1);
	});
});
