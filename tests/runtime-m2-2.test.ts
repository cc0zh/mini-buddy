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
import { openRuntime, type Runtime, type ToolBindingEntry } from "../src/runtime/index.ts";
import { createFileReadTool } from "../src/tools/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-m2-2-"): string {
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
	maxConcurrentRuns?: number;
	now?: () => number;
	defaultLimits?: { maxTurns?: number; maxToolCalls?: number };
}) {
	const key = "sk-m2-2-local-fake-key-0002";
	const models = createModelRegistry({
		env: { M22_KEY: key },
		providers: [
			createCustomOpenAIProvider({
				id: "local-m22",
				baseUrl: opts.baseUrl,
				modelId: "m22-model",
				api: "openai-responses",
				apiKeyEnv: "M22_KEY",
			}),
		],
	});
	const { model, authSource } = await selectConfiguredModel(models, { provider: "local-m22", modelId: "m22-model" });
	const opened = openRuntime({
		dbPath: opts.dbPath,
		models,
		defaultModel: model,
		defaultAuthSource: authSource,
		redactSecrets: [key],
		maxConcurrentRuns: opts.maxConcurrentRuns,
		now: opts.now,
		defaultLimits: opts.defaultLimits,
	});
	closers.push(() => opened.runtime.close());
	return opened;
}

function assertPairingPerRun(runtime: Runtime, sessionId: string): void {
	const byRun = new Map<string, Array<{ role: string; ids?: string[]; id?: string }>>();
	for (const rec of runtime.getHistory(sessionId)) {
		const rid = rec.runId ?? "__none__";
		if (!byRun.has(rid)) byRun.set(rid, []);
		if (rec.role === "assistant") {
			const ids = (rec.message as AssistantMessage).content
				.filter((b): b is { type: "toolCall"; id: string; name: string; arguments: any } => b.type === "toolCall")
				.map((b) => b.id);
			byRun.get(rid)!.push({ role: "assistant", ids });
		} else if (rec.role === "toolResult") {
			byRun.get(rid)!.push({ role: "toolResult", id: (rec.message as ToolResultMessage).toolCallId });
		}
	}
	for (const [rid, items] of byRun) {
		const expected = new Set<string>();
		const got = new Set<string>();
		for (const item of items) {
			for (const id of item.ids ?? []) expected.add(id);
			if (item.id) {
				expect(expected.has(item.id), `run ${rid}: orphan toolResult ${item.id}`).toBe(true);
				expect(got.has(item.id), `run ${rid}: duplicate toolResult ${item.id}`).toBe(false);
				got.add(item.id);
			}
		}
		expect(got.size, `run ${rid}: unpaired toolCall`).toBe(expected.size);
	}
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe("M2-2 Runtime — Waiting, Batch Preflight, Ready Resume & Single-Op Approval", () => {
	for (const order of ["calc-first", "ask-first"] as const) {
		it(`blocks guessed calc in ${order} order, keeps waiting slot free (maxConcurrentRuns=1), preserves unconsumed steer across reopen, and resumes with opposite answer`, async () => {
			const dir = makeTempDir();
			const docsDir = path.join(dir, "docs");
			fs.mkdirSync(docsDir, { recursive: true });
			// Distinct synthetic numbers (basic_price=95, seats=4 -> 380) to prove answers come from real history.
			fs.writeFileSync(path.join(docsDir, "quote.txt"), "basic_price=95\npro_price=210\nseats=4\n", "utf8");
			const dbPath = path.join(dir, "rt.sqlite");
			const readStarted = deferred();
			const readRelease = deferred();
			let readCount = 0;
			let guessedCount = 0;
			let chosenCount = 0;
			let askCount = 0;
			const gwOrder: string[] = [];

			const gw = await startGateway((body, res, idx) => {
				const items = (body.input ?? []) as Array<Record<string, any>>;
				const outputs = items.filter((i) => i.type === "function_call_output");
				const allText = JSON.stringify(items);

				if (allText.includes("SIDE_SESSION_B")) {
					gwOrder.push("B");
					sendText(res, "Session B completed", `rb_${idx}`);
					return;
				}
				if (allText.includes("QUEUED_AFTER_A1") && !allText.includes("CHOSEN_DONE")) {
					throw new Error("Queued run A2 jumped ahead of waiting run A1!");
				}
				if (items.some((i) => i.role === "user" && JSON.stringify(i.content).includes("QUEUED_AFTER_A1"))) {
					gwOrder.push("A2");
					sendText(res, "Run A2 finished after A1", `ra2_${idx}`);
					return;
				}

				const quoteOut = outputs.find((o) => String(o.output ?? "").includes("basic_price="));
				if (!quoteOut) {
					gwOrder.push("A1_read");
					sendCalls(res, [{ callId: "c_read", name: "file_read", args: { path: "quote.txt" } }], `r_${idx}`);
					return;
				}
				const askOut = outputs.find((o) => String(o.call_id) === "c_ask");
				if (!askOut) {
					gwOrder.push("A1_ask_batch");
					const batch =
						order === "calc-first"
							? [
									{ callId: "c_guess", name: "calc_quote", args: { plan: "Pro", seats: "4" } },
									{ callId: "c_ask", name: "ask_user", args: { question: "Basic or Pro?" } },
								]
							: [
									{ callId: "c_ask", name: "ask_user", args: { question: "Basic or Pro?" } },
									{ callId: "c_guess", name: "calc_quote", args: { plan: "Pro", seats: "4" } },
								];
					sendCalls(res, batch, `r_${idx}`);
					return;
				}
				const chosenOut = outputs.find((o) => String(o.call_id) === "c_calc_new");
				if (!chosenOut) {
					// Must see saved quote, blocked unexecuted guess result, opposite answer "Basic", AND latest steer!
					expect(String(quoteOut.output)).toContain("basic_price=95");
					const guessOut = outputs.find((o) => String(o.call_id) === "c_guess");
					expect(String(guessOut?.output ?? "")).toContain("未执行");
					expect(String(askOut.output)).toBe("Basic");
					expect(allText).toContain("BUDGET_CAP_400");
					gwOrder.push("A1_calc_new");
					sendCalls(
						res,
						[{ callId: "c_calc_new", name: "calc_quote", args: { plan: String(askOut.output), seats: "4" } }],
						`r_${idx}`,
					);
					return;
				}
				gwOrder.push("A1_done");
				sendText(res, `CHOSEN_DONE:${chosenOut.output}`, `r_${idx}`);
			});

			const makeTools = (): ToolBindingEntry[] => {
				const baseRead = createFileReadTool({ allowedRoots: [docsDir] });
				const trackedRead: AgentTool<any> = {
					...baseRead,
					execute: async (id, args, sig, upd) => {
						readCount++;
						if (readCount === 1) {
							readStarted.resolve();
							await readRelease.promise;
						}
						return baseRead.execute(id, args, sig, upd);
					},
				};
				const calcQuote: AgentTool<any> = {
					name: "calc_quote",
					label: "calc_quote",
					description: "Calculate quote total",
					parameters: obj({ plan: str(), seats: str() }),
					execute: async (_id, args) => {
						if (args.plan === "Pro") guessedCount++;
						else chosenCount++;
						const price = args.plan === "Basic" ? 95 : 210;
						return {
							content: [{ type: "text", text: `${args.plan}=${price * Number(args.seats)}` }],
							details: {},
						};
					},
				};
				return [trackedRead, calcQuote];
			};

			const first = await openTestRt({ dbPath, baseUrl: gw.baseUrl, maxConcurrentRuns: 1 });
			first.runtime.createSession({ id: "sA", tools: makeTools() });
			first.runtime.createSession({ id: "sB", tools: [] });

			const rA1 = first.runtime.submit("sA", "Quote me");
			await readStarted.promise;

			// Queue follow-up A2 behind A1 AND submit mid-run steer while read_quote is in flight.
			const rA2 = first.runtime.submit("sA", "QUEUED_AFTER_A1");
			expect(rA2.status).toBe("queued");
			expect(first.runtime.steer("sA", "BUDGET_CAP_400", rA1.runId).accepted).toBe(true);
			readRelease.resolve();

			const pausedA1 = await first.runtime.waitForRun("sA", rA1.runId);
			expect(pausedA1?.status).toBe("waiting_input");
			expect(guessedCount).toBe(0);
			expect(readCount).toBe(1);

			// Waiting run releases global slot so Session B runs even when maxConcurrentRuns=1!
			const rB = first.runtime.submit("sB", "SIDE_SESSION_B");
			const doneB = await first.runtime.waitForRun("sB", rB.runId);
			expect(doneB?.status).toBe("completed");
			// A2 must STILL be queued (never jumped ahead of waiting A1)!
			expect(first.runtime.getRun("sA", rA2.runId)?.status).toBe("queued");

			const ask = first.runtime.getPendingRequests("sA")[0];
			expect(ask.kind).toBe("question");
			askCount = 1;
			first.runtime.close();

			// Reopen fresh Runtime (simulating process restart) — MUST make 0 gateway calls!
			const reqCountBeforeReopen = gw.requests.length;
			const second = await openTestRt({ dbPath, baseUrl: gw.baseUrl, maxConcurrentRuns: 1 });
			expect(gw.requests.length).toBe(reqCountBeforeReopen);
			second.runtime.configureSession("sA", { tools: makeTools() });

			// Answer committed with wake:false first -> stays `ready` across another reopen!
			const ans = second.runtime.answer("sA", ask.id, "Basic", { wake: false });
			expect(ans.ok).toBe(true);
			expect(ans.runStatus).toBe("ready");
			expect(second.runtime.getRun("sA", rA1.runId)?.status).toBe("ready");
			second.runtime.close();

			const third = await openTestRt({ dbPath, baseUrl: gw.baseUrl, maxConcurrentRuns: 1 });
			expect(third.recovery.readyRuns).toBe(1);
			expect(gw.requests.length).toBe(reqCountBeforeReopen); // open() does NOT auto-execute ready!
			third.runtime.configureSession("sA", { tools: makeTools() });

			third.runtime.startPending();
			await third.runtime.waitForRun("sA", rA1.runId);
			await third.runtime.waitForSessionIdle("sA");

			expect(third.runtime.getRun("sA", rA1.runId)?.resultText).toBe("CHOSEN_DONE:Basic=380");
			expect(third.runtime.getRun("sA", rA2.runId)?.status).toBe("completed");
			expect(readCount).toBe(1); // quote NOT re-read
			expect(guessedCount).toBe(0); // Pro NEVER executed
			expect(chosenCount).toBe(1); // Basic executed once
			expect(askCount).toBe(1); // asked once
			// Steer delivered EXACTLY once!
			expect(third.runtime.listInputs("sA", rA1.runId)[0].status).toBe("sent_to_model");
			assertPairingPerRun(third.runtime, "sA");
			assertPairingPerRun(third.runtime, "sB");
		});
	}

	it("keeps ordinary batches without ask_user/approval truly parallel", async () => {
		const dir = makeTempDir();
		let inFlight = 0;
		let maxInFlight = 0;
		let aRes!: () => void;
		let bRes!: () => void;
		const aP = new Promise<void>((r) => {
			aRes = r;
		});
		const bP = new Promise<void>((r) => {
			bRes = r;
		});
		const both = Promise.all([aP, bP]);

		const gw = await startGateway((body, res, idx) => {
			if ((body.input ?? []).some((i: any) => i.type === "function_call_output")) {
				sendText(res, "parallel_done", `rp_${idx}`);
				return;
			}
			sendCalls(
				res,
				[
					{ callId: "pa", name: "par_a", args: { x: "1" } },
					{ callId: "pb", name: "par_b", args: { x: "2" } },
				],
				`rp_${idx}`,
			);
		});

		const makePar = (name: string, signalStart: () => void): AgentTool<any> => ({
			name,
			label: name,
			description: name,
			parameters: obj({ x: str() }),
			execute: async () => {
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				signalStart();
				await both;
				inFlight--;
				return { content: [{ type: "text", text: `${name}:ok` }], details: {} };
			},
		});

		const { runtime } = await openTestRt({ dbPath: path.join(dir, "par.sqlite"), baseUrl: gw.baseUrl });
		runtime.createSession({ id: "s-par", tools: [makePar("par_a", aRes), makePar("par_b", bRes)] });
		const r = runtime.submit("s-par", "Run both");
		const done = await runtime.waitForRun("s-par", r.runId);
		expect(done?.status).toBe("completed");
		expect(maxInFlight).toBe(2);
	});

	it("preserves remaining tool budget across suspend/rebuild and does not charge blocked siblings", async () => {
		const dir = makeTempDir();
		let extraRan = 0;

		const gw = await startGateway((body, res, idx) => {
			const outputs = (body.input ?? []).filter((i: any) => i.type === "function_call_output");
			if (outputs.length === 0) {
				// Batch with guessed sibling + ask_user when maxToolCalls=1: sibling MUST NOT burn the only slot!
				sendCalls(
					res,
					[
						{ callId: "cg", name: "extra", args: { x: "guess" } },
						{ callId: "ca", name: "ask_user", args: { question: "Pick?" } },
					],
					`rb_${idx}`,
				);
				return;
			}
			if (!outputs.some((o: any) => o.call_id === "c_after")) {
				sendCalls(res, [{ callId: "c_after", name: "extra", args: { x: "after" } }], `rb_${idx}`);
				return;
			}
			sendText(res, "limit_handled", `rb_${idx}`);
		});

		const extra: AgentTool<any> = {
			name: "extra",
			label: "extra",
			description: "extra",
			parameters: obj({ x: str() }),
			execute: async () => {
				extraRan++;
				return { content: [{ type: "text", text: "ran" }], details: {} };
			},
		};

		const { runtime } = await openTestRt({
			dbPath: path.join(dir, "lim.sqlite"),
			baseUrl: gw.baseUrl,
			defaultLimits: { maxTurns: 4, maxToolCalls: 1 },
		});
		runtime.createSession({ id: "s-lim", tools: [extra] });
		const r = runtime.submit("s-lim", "go");
		const paused = await runtime.waitForRun("s-lim", r.runId);
		expect(paused?.status).toBe("waiting_input");
		expect(paused?.toolCallsUsed).toBe(1); // ONLY ask_user charged!
		expect(extraRan).toBe(0);

		const ask = runtime.getPendingRequests("s-lim")[0];
		runtime.answer("s-lim", ask.id, "Basic");
		const done = await runtime.waitForRun("s-lim", r.runId);
		expect(done?.status).toBe("failed");
		expect(done?.limitKind).toBe("max_tool_calls");
		expect(extraRan).toBe(0); // Budget exhausted -> extra blocked safely!
	});

	it("stops a waiting run cleanly and unblocks queued work without leaking unanswered tool calls", async () => {
		const dir = makeTempDir();
		const gw = await startGateway((body, res, idx) => {
			const items = (body.input ?? []) as Array<Record<string, any>>;
			const users = items.filter((i) => i.role === "user");
			const latest = users.length > 0 ? JSON.stringify(users[users.length - 1].content) : "";
			if (latest.includes("FIRST_WAIT")) {
				sendCalls(res, [{ callId: "cw", name: "ask_user", args: { question: "wait?" } }], `rw_${idx}`);
				return;
			}
			sendText(res, "SECOND_CLEAN_OK", `rw_${idx}`);
		});

		const { runtime } = await openTestRt({ dbPath: path.join(dir, "stopw.sqlite"), baseUrl: gw.baseUrl });
		runtime.createSession({ id: "s-sw" });
		const r1 = runtime.submit("s-sw", "FIRST_WAIT");
		await runtime.waitForRun("s-sw", r1.runId);
		expect(runtime.getRun("s-sw", r1.runId)?.status).toBe("waiting_input");
		const ask = runtime.getPendingRequests("s-sw")[0];

		const r2 = runtime.submit("s-sw", "SECOND_RUN");
		expect(r2.status).toBe("queued");

		expect(runtime.stopRun("s-sw", r1.runId).cancelled).toBe(true);
		expect(runtime.answer("s-sw", ask.id, "too-late").ok).toBe(false);
		await runtime.waitForSessionIdle("s-sw");
		expect(runtime.getRun("s-sw", r2.runId)?.status).toBe("completed");
		expect(runtime.getRun("s-sw", r2.runId)?.resultText).toBe("SECOND_CLEAN_OK");
		assertPairingPerRun(runtime, "s-sw");
	});

	it("enforces single-operation approval binding, resourceVersion/permission re-check, revoke, expiry, deny & cross-kind rejection", async () => {
		const dir = makeTempDir();
		let mockExecCount = 0;
		let resourceVer = "v1";
		let allowPerm = true;
		let fakeNow = 1_700_000_000_000;

		const gw = await startGateway((body, res, idx) => {
			const items = (body.input ?? []) as Array<Record<string, any>>;
			const lastUserIdx = items.map((i) => i.role).lastIndexOf("user");
			const turnOutputs = items.slice(lastUserIdx + 1).filter((i) => i.type === "function_call_output");
			if (turnOutputs.length === 0) {
				sendCalls(res, [{ callId: `c_act_${idx}`, name: "mock_commit", args: { target: "draft-1" } }], `ra_${idx}`);
				return;
			}
			const last = turnOutputs[turnOutputs.length - 1];
			sendText(res, `RESULT:${last.output}`, `ra_${idx}`);
		});

		const makeApprovalTool = (): ToolBindingEntry => ({
			requiresApproval: true,
			approvalTtlMs: 10_000,
			getResourceVersion: () => resourceVer,
			verifyPermission: () => (allowPerm ? true : "directory grant removed"),
			describeApproval: (a) => `Commit ${(a as { target?: string }).target}`,
			tool: {
				name: "mock_commit",
				label: "mock_commit",
				description: "Harmless counter tool",
				parameters: obj({ target: str() }),
				execute: async (_id, args) => {
					mockExecCount++;
					return { content: [{ type: "text", text: `committed:${args.target}:${mockExecCount}` }], details: {} };
				},
			},
		});

		const dbPath = path.join(dir, "apr.sqlite");
		const { runtime } = await openTestRt({ dbPath, baseUrl: gw.baseUrl, now: () => fakeNow });
		runtime.createSession({ id: "s1", tools: [makeApprovalTool()] });
		runtime.createSession({ id: "s2", tools: [] });

		// Case 1: valid single approval -> executes strictly once, records resultMessageId
		const r1 = runtime.submit("s1", "commit draft 1");
		await runtime.waitForRun("s1", r1.runId);
		const a1 = runtime.getPendingRequests("s1")[0];
		expect(runtime.answer("s1", a1.id, "yes").ok).toBe(false); // business answer rejected!
		expect(runtime.decideApproval("s2", a1.id, { approved: true }).ok).toBe(false); // wrong session!
		expect(runtime.decideApproval("s1", a1.id, { approved: true }).ok).toBe(true);
		expect(runtime.decideApproval("s1", a1.id, { approved: true }).ok).toBe(false); // duplicate rejected!
		const d1 = await runtime.waitForRun("s1", r1.runId);
		expect(d1?.resultText).toContain("committed:draft-1:1");
		expect(mockExecCount).toBe(1);
		const a1After = runtime.getPendingRequests("s1", true).find((p) => p.id === a1.id)!;
		expect(a1After.consumedAt).toBeDefined();
		expect(a1After.resultMessageId).toBeDefined();

		// Case 2: resource version changed before execution -> blocked (0 exec)!
		const r2 = runtime.submit("s1", "commit draft 2");
		await runtime.waitForRun("s1", r2.runId);
		const a2 = runtime.getPendingRequests("s1")[0];
		resourceVer = "v2";
		runtime.decideApproval("s1", a2.id, { approved: true });
		const d2 = await runtime.waitForRun("s1", r2.runId);
		expect(d2?.resultText).toContain("target resource version changed");
		expect(mockExecCount).toBe(1);

		// Case 3: permission revoked before execution -> blocked (0 exec)!
		const r3 = runtime.submit("s1", "commit draft 3");
		await runtime.waitForRun("s1", r3.runId);
		const a3 = runtime.getPendingRequests("s1")[0];
		allowPerm = false;
		runtime.decideApproval("s1", a3.id, { approved: true });
		const d3 = await runtime.waitForRun("s1", r3.runId);
		expect(d3?.resultText).toContain("directory grant removed");
		expect(mockExecCount).toBe(1);
		allowPerm = true;

		// Case 4: revoked while approved/unconsumed (wake:false) -> blocked (0 exec)!
		const r4 = runtime.submit("s1", "commit draft 4");
		await runtime.waitForRun("s1", r4.runId);
		const a4 = runtime.getPendingRequests("s1")[0];
		runtime.decideApproval("s1", a4.id, { approved: true }, { wake: false });
		expect(runtime.revokeApproval("s1", a4.id, "changed mind").ok).toBe(true);
		runtime.startPending();
		const d4 = await runtime.waitForRun("s1", r4.runId);
		expect(d4?.resultText).toContain("Approval revoked");
		expect(mockExecCount).toBe(1);

		// Case 5: expired -> failed cleanly (0 exec)!
		const r5 = runtime.submit("s1", "commit draft 5");
		await runtime.waitForRun("s1", r5.runId);
		const a5 = runtime.getPendingRequests("s1")[0];
		fakeNow += 20_000;
		expect(runtime.decideApproval("s1", a5.id, { approved: true }).ok).toBe(false);
		expect(runtime.getRun("s1", r5.runId)?.status).toBe("failed");
		expect(mockExecCount).toBe(1);

		// Case 6: denied -> 0 exec!
		const r6 = runtime.submit("s1", "commit draft 6");
		await runtime.waitForRun("s1", r6.runId);
		const a6 = runtime.getPendingRequests("s1")[0];
		expect(runtime.decideApproval("s1", a6.id, { approved: false, note: "nope" }).ok).toBe(true);
		const d6 = await runtime.waitForRun("s1", r6.runId);
		expect(d6?.resultText).toContain("denied by user");
		expect(mockExecCount).toBe(1);

		// Tampered argsHash -> blocked (0 exec)!
		const r7 = runtime.submit("s1", "commit draft 7");
		await runtime.waitForRun("s1", r7.runId);
		const a7 = runtime.getPendingRequests("s1")[0];
		const rawDb = new DatabaseSync(dbPath);
		rawDb.prepare("UPDATE pending_requests SET args_hash = 'tampered' WHERE id = ?").run(a7.id);
		rawDb.close();
		runtime.decideApproval("s1", a7.id, { approved: true });
		const d7 = await runtime.waitForRun("s1", r7.runId);
		expect(d7?.resultText).toContain("arguments or tool name changed");
		expect(mockExecCount).toBe(1);
		assertPairingPerRun(runtime, "s1");
	});

	it("runs wait-start -> status -> answer across 3 separate OS processes via runtime-demo CLI", () => {
		const dir = makeTempDir("mb-m22-cli-");
		const s1 = spawnSync(process.execPath, ["src/dev/runtime-demo.ts", "wait-start", "--dir", dir], {
			cwd: process.cwd(),
			encoding: "utf8",
		});
		expect(s1.status, s1.stderr).toBe(0);
		expect(s1.stdout).toContain("status=waiting_input");
		const askId = s1.stdout.match(/Pending \[question\] askId=(\S+)/)?.[1];
		expect(askId).toBeTruthy();

		const st = spawnSync(process.execPath, ["src/dev/runtime-demo.ts", "status", "--dir", dir], {
			cwd: process.cwd(),
			encoding: "utf8",
		});
		expect(st.status, st.stderr).toBe(0);
		expect(st.stdout).toContain("gatewayRequests=0");
		expect(st.stdout).toContain("status=waiting_input");

		const ans = spawnSync(
			process.execPath,
			["src/dev/runtime-demo.ts", "answer", "--dir", dir, "--ask", askId!, "--text", "Basic"],
			{
				cwd: process.cwd(),
				encoding: "utf8",
			},
		);
		expect(ans.status, ans.stderr).toBe(0);
		expect(ans.stdout).toContain("status=completed");
		expect(ans.stdout).toContain("400"); // basic_price=80 * seats=5
	});
});
