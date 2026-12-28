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

		const { canonicalJson, sha256Hex } = await import("../src/runtime/index.ts");
		const realHash = sha256Hex(canonicalJson({ note: "x" }));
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
					"INSERT INTO tool_executions (id, session_id, run_id, tool_call_id, tool_name, args_hash, replay_policy, status, attempt, is_error, retry_allowed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'intent', 1, 0, 0, ?, ?)",
				).run(`tex_${callId}`, sessionId, runId, callId, toolName, realHash, replay, now, now);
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

	it("regression (Bug 1 & 2): SAFE SIGKILL recovery at maxToolCalls=1 reuses admitted slot, increments attempt=2, clears stale error_summary, and still enforces limits on new calls", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "bug12.sqlite");
		const effectLog = path.join(dir, "eff.log");
		const script = path.join(dir, "child-safe.ts");
		const schemaUrl = import.meta.resolve("@earendil-works/pi-schema");
		const modelUrl = new URL("../src/model/index.ts", import.meta.url).href;
		const rtUrl = new URL("../src/runtime/index.ts", import.meta.url).href;

		fs.writeFileSync(
			script,
			`
import { obj, str } from "${schemaUrl}";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "${modelUrl}";
import { openRuntime } from "${rtUrl}";
const [dbPath, baseUrl] = process.argv.slice(2);
const models = createModelRegistry({ env: { K: "fake" }, providers: [createCustomOpenAIProvider({ id: "g", baseUrl, modelId: "m", api: "openai-responses", apiKeyEnv: "K" })] });
const { model, authSource } = await selectConfiguredModel(models, { provider: "g", modelId: "m" });
const { runtime } = openRuntime({ dbPath, models, defaultModel: model, defaultAuthSource: authSource, defaultLimits: { maxTurns: 4, maxToolCalls: 1 } });
runtime.createSession({ id: "s1", tools: [{ replay: "safe", tool: { name: "safe_op", label: "s", description: "s", parameters: obj({ v: str() }), execute: async () => { process.stdout.write("READY\\n"); await new Promise(() => {}); } } }] });
runtime.submit("s1", "run safe");
await new Promise(() => {});
`,
			"utf8",
		);

		let tryExtraAfterRecovery = false;
		const gw = await startGateway((body, res, idx) => {
			const items = (body.input ?? []) as Array<Record<string, any>>;
			const lastUserIdx = items.map((i) => i.role).lastIndexOf("user");
			const turnOuts = items.slice(lastUserIdx + 1).filter((i) => i.type === "function_call_output");
			if (turnOuts.length === 0) {
				sendCalls(res, [{ callId: `c_safe_${idx}`, name: "safe_op", args: { v: "1" } }], `r_${idx}`);
				return;
			}
			if (tryExtraAfterRecovery && turnOuts.length === 1) {
				sendCalls(res, [{ callId: `c_extra_${idx}`, name: "safe_op", args: { v: "2" } }], `r_${idx}`);
				return;
			}
			sendText(res, `RECOVERED:${turnOuts[turnOuts.length - 1].output}`, `r_${idx}`);
		});

		const child = spawn(process.execPath, [script, dbPath, gw.baseUrl], { stdio: ["ignore", "pipe", "pipe"] });
		await waitForSignal(child, "READY");
		child.kill("SIGKILL");
		await new Promise((r) => child.on("close", r));

		const { runtime, recovery } = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
		expect(recovery.interruptedRuns).toBe(1);
		let safeRuns = 0;
		runtime.configureSession("s1", {
			tools: [
				{
					replay: "safe",
					tool: {
						name: "safe_op",
						label: "s",
						description: "s",
						parameters: obj({ v: str() }),
						execute: async (_id, args) => {
							safeRuns++;
							fs.appendFileSync(effectLog, `${args.v}\n`, "utf8");
							return { content: [{ type: "text", text: `SAFE_OK_${args.v}` }], details: {} };
						},
					},
				},
			],
		});
		const r1 = runtime.listRuns("s1")[0];
		expect((await runtime.resumeRun("s1", r1.id)).status).toBe("resumed");
		const done1 = await runtime.waitForRun("s1", r1.id);
		const exec1 = runtime.getToolExecutions("s1", r1.id)[0];

		expect(done1?.status).toBe("completed");
		expect(done1?.errorSummary).toBeUndefined(); // Stale interruption summary cleared!
		expect(done1?.toolCallsUsed).toBe(1); // Reused original slot, NOT double-charged!
		expect(done1?.maxToolCalls).toBe(1);
		expect(exec1.status).toBe("completed");
		expect(exec1.attempt).toBe(2); // Physical attempt incremented cleanly!
		expect(safeRuns).toBe(1);
		expect(countLines(effectLog)).toBe(1);
		expect(done1?.resultText).toBe("RECOVERED:SAFE_OK_1");
		// Historical interruption event is preserved!
		expect(runtime.listEvents("s1", r1.id).some((e) => e.type === "run.interrupted")).toBe(true);

		// A brand-new logical call beyond maxToolCalls=1 MUST fail honestly with limitKind!
		tryExtraAfterRecovery = true;
		const r2 = runtime.submit("s1", "try new extra", { limits: { maxTurns: 4, maxToolCalls: 1 } });
		const d2 = await runtime.waitForRun("s1", r2.runId);
		expect(d2?.status).toBe("failed");
		expect(d2?.limitKind).toBe("max_tool_calls");
		expect(safeRuns).toBe(2); // r2's first call consumed 1/1; c_extra was blocked!
		assertPairingPerRun(runtime, "s1");
	});

	it("regression (Bug 1 parallel & QUERY): preserves exact toolCallsUsed=2 for parallel [done, intent] and retries QUERY not_applied at maxToolCalls=1", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "bug1par.sqlite");
		let qRuns = 0;
		let sRuns = 0;

		const gw = await startGateway((body, res, idx) => {
			const outs = (body.input ?? []).filter((i: any) => i.type === "function_call_output");
			sendText(res, `OK:${outs.map((o: any) => o.output).join("|")}`, `r_${idx}`);
		});

		const first = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
		first.runtime.createSession({ id: "s-par" });
		first.runtime.createSession({ id: "s-q1" });
		await first.runtime.close();

		const { canonicalJson, sha256Hex } = await import("../src/runtime/index.ts");
		const db = new DatabaseSync(dbPath);
		try {
			const now = Date.now();
			const emptyUsage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			// Seed s-par: maxToolCalls=4, toolCallsUsed=2, 1 completed + 1 intent (proves used stays 2, NOT 3!)
			db.prepare("UPDATE sessions SET next_seq = 20 WHERE id IN ('s-par','s-q1')").run();
			db.prepare(
				"INSERT INTO runs (id, session_id, epoch, status, prompt_text, turns_used, tool_calls_used, max_turns, max_tool_calls, cancel_requested, created_at, started_at, updated_at) VALUES ('rp', 's-par', 2, 'running', 'go', 1, 2, 4, 4, 0, ?, ?, ?)",
			).run(now, now, now);
			db.prepare(
				"INSERT INTO messages (session_id, run_id, seq, role, tool_call_id, payload_json, created_at) VALUES ('s-par', 'rp', 2, 'user', NULL, ?, ?)",
			).run(JSON.stringify({ role: "user", content: [{ type: "text", text: "go" }], timestamp: now }), now);
			db.prepare(
				"INSERT INTO messages (session_id, run_id, seq, role, tool_call_id, payload_json, created_at) VALUES ('s-par', 'rp', 3, 'assistant', NULL, ?, ?)",
			).run(
				JSON.stringify({
					role: "assistant",
					content: [
						{ type: "toolCall", id: "pd", name: "safe_t", arguments: { note: "done" } },
						{ type: "toolCall", id: "pi", name: "safe_t", arguments: { note: "retry" } },
					],
					api: "openai-responses",
					provider: "local-m23",
					model: "m23-model",
					usage: emptyUsage,
					stopReason: "toolUse",
					timestamp: now,
				}),
				now,
			);
			const doneMsg = db
				.prepare(
					"INSERT INTO messages (session_id, run_id, seq, role, tool_call_id, payload_json, created_at) VALUES ('s-par', 'rp', 4, 'toolResult', 'pd', ?, ?)",
				)
				.run(
					JSON.stringify({
						role: "toolResult",
						toolCallId: "pd",
						toolName: "safe_t",
						content: [{ type: "text", text: "DONE_BEFORE" }],
						isError: false,
						timestamp: now,
					}),
					now,
				);
			db.prepare(
				"INSERT INTO tool_executions (id, session_id, run_id, tool_call_id, tool_name, args_hash, replay_policy, status, attempt, is_error, result_message_id, retry_allowed, created_at, updated_at) VALUES ('t_pd', 's-par', 'rp', 'pd', 'safe_t', ?, 'safe', 'completed', 1, 0, ?, 0, ?, ?)",
			).run(sha256Hex(canonicalJson({ note: "done" })), Number(doneMsg.lastInsertRowid), now, now);
			db.prepare(
				"INSERT INTO tool_executions (id, session_id, run_id, tool_call_id, tool_name, args_hash, replay_policy, status, attempt, is_error, retry_allowed, created_at, updated_at) VALUES ('t_pi', 's-par', 'rp', 'pi', 'safe_t', ?, 'safe', 'intent', 1, 0, 0, ?, ?)",
			).run(sha256Hex(canonicalJson({ note: "retry" })), now, now);

			// Seed s-q1: maxToolCalls=1, toolCallsUsed=1, 1 QUERY intent
			db.prepare(
				"INSERT INTO runs (id, session_id, epoch, status, prompt_text, turns_used, tool_calls_used, max_turns, max_tool_calls, cancel_requested, created_at, started_at, updated_at) VALUES ('rq', 's-q1', 2, 'running', 'go', 1, 1, 4, 1, 0, ?, ?, ?)",
			).run(now, now, now);
			db.prepare(
				"INSERT INTO messages (session_id, run_id, seq, role, tool_call_id, payload_json, created_at) VALUES ('s-q1', 'rq', 2, 'user', NULL, ?, ?)",
			).run(JSON.stringify({ role: "user", content: [{ type: "text", text: "go" }], timestamp: now }), now);
			db.prepare(
				"INSERT INTO messages (session_id, run_id, seq, role, tool_call_id, payload_json, created_at) VALUES ('s-q1', 'rq', 3, 'assistant', NULL, ?, ?)",
			).run(
				JSON.stringify({
					role: "assistant",
					content: [{ type: "toolCall", id: "qc", name: "query_t", arguments: { note: "q" } }],
					api: "openai-responses",
					provider: "local-m23",
					model: "m23-model",
					usage: emptyUsage,
					stopReason: "toolUse",
					timestamp: now,
				}),
				now,
			);
			db.prepare(
				"INSERT INTO tool_executions (id, session_id, run_id, tool_call_id, tool_name, args_hash, replay_policy, status, attempt, is_error, retry_allowed, created_at, updated_at) VALUES ('t_qc', 's-q1', 'rq', 'qc', 'query_t', ?, 'query', 'intent', 1, 0, 0, ?, ?)",
			).run(sha256Hex(canonicalJson({ note: "q" })), now, now);
		} finally {
			db.close();
		}

		const { runtime } = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
		runtime.configureSession("s-par", {
			tools: [
				{
					replay: "safe",
					tool: {
						name: "safe_t",
						label: "s",
						description: "s",
						parameters: obj({ note: str() }),
						execute: async (_id, a) => {
							sRuns++;
							return { content: [{ type: "text", text: `RETRIED:${a.note}` }], details: {} };
						},
					},
				},
			],
		});
		runtime.configureSession("s-q1", {
			tools: [
				{
					replay: "query",
					verify: async () => ({ state: "not_applied" }),
					tool: {
						name: "query_t",
						label: "q",
						description: "q",
						parameters: obj({ note: str() }),
						execute: async () => {
							qRuns++;
							return { content: [{ type: "text", text: "Q_DONE" }], details: {} };
						},
					},
				},
			],
		});

		expect((await runtime.resumeRun("s-par", "rp")).status).toBe("resumed");
		const dPar = await runtime.waitForRun("s-par", "rp");
		expect(dPar?.status).toBe("completed");
		expect(dPar?.errorSummary).toBeUndefined();
		expect(dPar?.toolCallsUsed).toBe(2); // Stayed 2, NOT inflated to 3!
		expect(sRuns).toBe(1);
		expect(runtime.getToolExecutions("s-par", "rp").find((e) => e.toolCallId === "pi")?.attempt).toBe(2);

		expect((await runtime.resumeRun("s-q1", "rq")).status).toBe("resumed");
		const dQ = await runtime.waitForRun("s-q1", "rq");
		expect(dQ?.status).toBe("completed");
		expect(dQ?.errorSummary).toBeUndefined();
		expect(dQ?.toolCallsUsed).toBe(1); // Reused original slot!
		expect(qRuns).toBe(1);
		expect(runtime.getToolExecutions("s-q1", "rq")[0].attempt).toBe(2);
	});

	it("regression (Bug 3): await runtime.close() drains in-flight requests/tools cleanly with zero unhandledRejection and preserves recoverable interrupted state", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "bug3.sqlite");
		let reqArrivedResolve!: () => void;
		const reqArrived = new Promise<void>((resolve) => {
			reqArrivedResolve = resolve;
		});
		let releaseReq!: () => void;
		const holdReq = new Promise<void>((r) => {
			releaseReq = r;
		});

		const rejections: string[] = [];
		const onRej = (err: unknown) => rejections.push(err instanceof Error ? err.message : String(err));
		process.on("unhandledRejection", onRej);

		try {
			const gw = await startGateway((_body, res) => {
				reqArrivedResolve();
				void holdReq.then(() => {
					if (!res.writableEnded) sendText(res, "late_after_close", "r_late");
				});
			});
			const { runtime } = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
			runtime.createSession({ id: "s-close" });
			const r = runtime.submit("s-close", "slow request");
			await reqArrived;

			// Start closing while request is in flight!
			const closeP = runtime.close();
			// Immediately rejects any new work!
			expect(() => runtime.submit("s-close", "too late")).toThrow();
			// Release gateway shortly after close initiated
			releaseReq();
			await closeP;
			// Give microtasks a chance to surface any stray unhandledRejection
			await new Promise((res) => setTimeout(res, 20));
			expect(rejections).toEqual([]);

			// Reopen cleanly: run is `interrupted` (NOT completed, NOT lost), lock was cleanly released!
			const reopened = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
			const saved = reopened.runtime.getRun("s-close", r.runId);
			expect(saved?.status).toBe("interrupted");
			expect(saved?.errorSummary).toContain("Runtime closed");
		} finally {
			process.off("unhandledRejection", onRej);
		}
	});

	it("regression (Bug 3 tool in flight): close() waits for active tool to settle, preserves unknown outcome on error, and rejects zero unhandledRejection", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "bug3tool.sqlite");
		let toolStarted!: () => void;
		const startedP = new Promise<void>((r) => {
			toolStarted = r;
		});
		let releaseTool!: () => void;
		const holdTool = new Promise<void>((r) => {
			releaseTool = r;
		});
		const rejections: string[] = [];
		const onRej = (err: unknown) => rejections.push(err instanceof Error ? err.message : String(err));
		process.on("unhandledRejection", onRej);

		try {
			const gw = await startGateway((_body, res, idx) => {
				sendCalls(res, [{ callId: "ct", name: "slow_never", args: { v: "1" } }], `rt_${idx}`);
			});
			const { runtime } = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
			runtime.createSession({
				id: "s-ct",
				tools: [
					{
						replay: "never",
						tool: {
							name: "slow_never",
							label: "slow_never",
							description: "slow",
							parameters: obj({ v: str() }),
							execute: async () => {
								toolStarted();
								await holdTool;
								throw new Error("aborted mid-effect");
							},
						},
					},
				],
			});
			const r = runtime.submit("s-ct", "run slow never");
			await startedP;

			const closeP = runtime.close();
			expect(() => runtime.submit("s-ct", "blocked")).toThrow();
			releaseTool();
			await closeP;
			await new Promise((res) => setTimeout(res, 20));
			expect(rejections).toEqual([]);

			const reopened = await openTestRt({ dbPath, baseUrl: gw.baseUrl });
			expect(reopened.runtime.getRun("s-ct", r.runId)?.status).toBe("interrupted");
			expect(reopened.runtime.getToolExecutions("s-ct", r.runId)[0].status).toBe("unknown");
		} finally {
			process.off("unhandledRejection", onRej);
		}
	});
});
