import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { openRuntime, type Runtime } from "../src/runtime/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";
import { createCalculateTool, createFileReadTool } from "../src/tools/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-sec-m3-"): string {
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
		response: { id: respId, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
	});
	res.end();
}

function sendText(res: http.ServerResponse, text: string, respId: string) {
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
		response: { id: respId, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
	});
	res.end();
}

function getItems(body: Record<string, any>): any[] {
	return Array.isArray(body.input) ? body.input : [];
}

function getHeaderText(body: Record<string, any>): string {
	return JSON.stringify(body.instructions ?? "") + JSON.stringify(getItems(body).slice(0, 1));
}

function getToolNames(body: Record<string, any>): string[] {
	return Array.isArray(body.tools) ? body.tools.map((t: any) => String(t.name)) : [];
}

function getLastUserText(body: Record<string, any>): string {
	const items = getItems(body);
	for (let i = items.length - 1; i >= 0; i--) {
		const x = items[i];
		if (x.role === "user") {
			if (typeof x.content === "string") return x.content;
			if (Array.isArray(x.content)) return x.content.map((c: any) => c.text ?? "").join("");
		}
	}
	return "";
}

function getTurnToolOutputs(body: Record<string, any>): Array<{ call_id: string; output: string }> {
	const items = getItems(body);
	let lastUserIdx = -1;
	for (let i = items.length - 1; i >= 0; i--) {
		if (items[i].role === "user") {
			lastUserIdx = i;
			break;
		}
	}
	return items
		.slice(lastUserIdx + 1)
		.filter((x) => x.type === "function_call_output")
		.map((x) => ({
			call_id: String(x.call_id),
			output: typeof x.output === "string" ? x.output : JSON.stringify(x.output),
		}));
}

function parseQuote(text: string): { annual: number; setup: number; budget: number } {
	const grab = (k: string) => {
		const m = text.match(new RegExp(`${k}\\s*=\\s*(\\d+(?:\\.\\d+)?)`));
		if (!m) throw new Error(`Missing ${k} in: ${text}`);
		return Number(m[1]);
	};
	return { annual: grab("annual_fee"), setup: grab("setup_fee"), budget: grab("budget") };
}

function parseCalcValue(text: string): number {
	const m = text.match(/=\s*(-?\d+(?:\.\d+)?)/) ?? text.match(/(-?\d+(?:\.\d+)?)/);
	if (!m) throw new Error(`Cannot parse calc result: ${text}`);
	return Number(m[1]);
}

async function startGateway(handler: (body: Record<string, any>, res: http.ServerResponse, idx: number) => void) {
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
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	closers.push(
		() =>
			new Promise<void>((done) => {
				server.closeAllConnections?.();
				server.close(() => done());
			}),
	);
	const baseUrl = `http://127.0.0.1:${port}/v1`;
	const models = createModelRegistry({
		env: { MOCK_KEY: "sk-local-mock" },
		providers: [
			createCustomOpenAIProvider({
				id: "mock",
				baseUrl,
				modelId: "mock-model",
				api: "openai-responses",
				apiKeyEnv: "MOCK_KEY",
			}),
		],
	});
	const sel = await selectConfiguredModel(models, { provider: "mock", modelId: "mock-model" });
	return { baseUrl, requests, models, model: sel.model, authSource: sel.authSource };
}

/** Realistic stub gateway driven strictly by model request payloads & tool outputs. */
function makeQuoteDelegationHandler(opts: { quoteFileName?: string } = {}) {
	const quoteFile = opts.quoteFileName ?? "quote.txt";
	let seq = 0;
	const workerCallKinds = new Map<string, string>();
	let lastWorkerSessionId: string | undefined;

	return (body: Record<string, any>, res: http.ServerResponse) => {
		seq++;
		const header = getHeaderText(body);
		const isWorker = header.includes("受限的独立执行 Worker");
		const lastUser = getLastUserText(body);
		const turnOuts = getTurnToolOutputs(body);

		if (isWorker) {
			const allOuts = getItems(body)
				.filter((x) => x.type === "function_call_output")
				.map((x) => ({ call_id: String(x.call_id), output: String(x.output) }));
			const readOut = allOuts.find((o) => workerCallKinds.get(o.call_id) === "file_read");
			if (!readOut) {
				const cid = `w_read_${seq}`;
				workerCallKinds.set(cid, "file_read");
				return sendCalls(res, [{ id: cid, name: "file_read", args: { path: quoteFile } }], `r_${seq}`);
			}
			if (readOut.output.includes("Error (")) {
				return sendText(res, `FAILED_TO_READ: ${readOut.output}`, `r_${seq}`);
			}
			const { annual, setup, budget } = parseQuote(readOut.output);
			const years = /三年|3\s*年/.test(lastUser) ? 3 : 2;
			const totOut = turnOuts.find((o) => workerCallKinds.get(o.call_id) === "calc_total");
			if (!totOut) {
				const cid = `w_tot_${seq}`;
				workerCallKinds.set(cid, "calc_total");
				return sendCalls(
					res,
					[{ id: cid, name: "calculate", args: { expression: `${annual}*${years}+${setup}` } }],
					`r_${seq}`,
				);
			}
			const total = parseCalcValue(totOut.output);
			const diffOut = turnOuts.find((o) => workerCallKinds.get(o.call_id) === "calc_diff");
			if (!diffOut) {
				const cid = `w_dif_${seq}`;
				workerCallKinds.set(cid, "calc_diff");
				return sendCalls(
					res,
					[{ id: cid, name: "calculate", args: { expression: `${total}-${budget}` } }],
					`r_${seq}`,
				);
			}
			const diff = parseCalcValue(diffOut.output);
			const verdict = diff > 0 ? `超预算 ${diff}` : diff < 0 ? `少于预算 ${Math.abs(diff)}` : "与预算持平";
			return sendText(res, `years=${years}, total=${total}, budget=${budget}, diff=${diff}, ${verdict}`, `r_${seq}`);
		}

		// Secretary role
		if (lastUser.startsWith("[SYSTEM_EVENT · CHILD_SESSION_UPDATE")) {
			const jsonLine = lastUser.split("\n").at(-1) ?? "{}";
			const notice = JSON.parse(jsonLine) as { childSessionId: string; childRunId: string; status: string };
			const readOut = turnOuts.find((o) => o.call_id.startsWith("s_read_"));
			if (!readOut) {
				return sendCalls(
					res,
					[
						{
							id: `s_read_${seq}`,
							name: "session_read",
							args: { sessionId: notice.childSessionId, runId: notice.childRunId },
						},
					],
					`r_${seq}`,
				);
			}
			const data = JSON.parse(readOut.output);
			const run = data.runs[0];
			const hasErrTool = data.toolExecutions.some((t: any) => t.isError);
			if (run.status !== "completed" || hasErrTool) {
				return sendText(
					res,
					`任务未完成(${run.status}): ${run.errorSummary ?? run.resultText ?? "error"}`,
					`r_${seq}`,
				);
			}
			return sendText(res, `已核对(${data.sessionId}/${run.runId}): ${run.resultText}`, `r_${seq}`);
		}

		if (/三年|3\s*年/.test(lastUser) && lastWorkerSessionId) {
			if (turnOuts.length === 0) {
				return sendCalls(
					res,
					[
						{
							id: `s_send_${seq}`,
							name: "session_send",
							args: { sessionId: lastWorkerSessionId, message: lastUser },
						},
					],
					`r_${seq}`,
				);
			}
			return sendText(res, `已交给原 Worker 续改。`, `r_${seq}`);
		}

		if (turnOuts.length === 0) {
			return sendCalls(
				res,
				[
					{
						id: `s_create_${seq}`,
						name: "session_create",
						args: {
							title: "报价测算",
							task: lastUser,
							background: "仅读取授权目录中的报价文件",
							constraints: "只读文件并使用 calculate 计算，不要心算",
							acceptance: "给出总费用、预算与差额",
						},
					},
				],
				`r_${seq}`,
			);
		}
		const created = JSON.parse(turnOuts[0].output);
		lastWorkerSessionId = created.sessionId;
		return sendText(res, `已交办 Worker(${created.sessionId}) 处理中。`, `r_${seq}`);
	};
}

function runNodeAsync(args: readonly string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [...args], {
			cwd: process.cwd(),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("close", (code) => resolve({ status: code, stdout, stderr }));
	});
}

async function waitForSettled(runtime: Runtime, coordinator: SecretaryCoordinator, secretaryId: string) {
	const deadline = Date.now() + 5_000;
	let idle = 0;
	while (Date.now() < deadline) {
		const res = coordinator.deliverPending(secretaryId);
		const secBusy = runtime
			.listRuns(secretaryId)
			.some((r) => r.status === "running" || r.status === "queued" || r.status === "ready");
		const workers = runtime.listSessions({ parentSessionId: secretaryId, role: "worker" });
		const wrkBusy = workers.some((w) =>
			runtime.listRuns(w.id).some((r) => r.status === "running" || r.status === "queued" || r.status === "ready"),
		);
		if (!secBusy && !wrkBusy && res.delivered.length === 0) {
			idle++;
			if (idle >= 3) return;
		} else {
			idle = 0;
		}
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error("Timed out waiting for secretary/worker settlement.");
}

describe("M3 secretary & single worker end-to-end", () => {
	it.each([
		{
			label: "over-budget quote",
			content: "annual_fee=12000\nsetup_fee=3000\nbudget=25000\n",
			p1: "看一下授权目录里的报价，算两年费用，告诉我比预算多还是少多少",
			p2: "改成三年呢？",
			expect1: "total=27000, budget=25000, diff=2000, 超预算 2000",
			expect2: "total=39000, budget=25000, diff=14000, 超预算 14000",
		},
		{
			label: "within-budget decimal/commented quote variant",
			content: "# 合成报价单\n  annual_fee = 8333.5 \n  setup_fee = 1500.25 \n  budget = 20000 \n",
			p1: "帮我查一下这份报价两年总价以及和预算的差额",
			p2: "换成 3 年再算一下",
			expect1: "total=18167.25, budget=20000, diff=-1832.75, 少于预算 1832.75",
			expect2: "total=26500.75, budget=20000, diff=6500.75, 超预算 6500.75",
		},
	])(
		"completes delegation, verified review, and follow-up reuse under maxConcurrentRuns=1 ($label)",
		async ({ content, p1, p2, expect1, expect2 }) => {
			const dir = makeTempDir();
			const docsDir = path.join(dir, "docs");
			fs.mkdirSync(docsDir, { recursive: true });
			fs.writeFileSync(path.join(docsDir, "quote.txt"), content, "utf8");

			const gw = await startGateway(makeQuoteDelegationHandler());
			const { runtime } = openRuntime({
				dbPath: path.join(dir, "rt.db"),
				models: gw.models,
				defaultModel: gw.model,
				defaultAuthSource: gw.authSource,
				maxConcurrentRuns: 1,
			});
			closers.push(() => runtime.close());

			const coord = new SecretaryCoordinator({
				runtime,
				capabilities: { hasFileRead: true, hasCalculate: true, allowedRootLabels: ["docs"] },
				createWorkerBinding: () => ({
					tools: [createFileReadTool({ allowedRoots: [docsDir] }), createCalculateTool()],
					model: gw.model,
					authSource: gw.authSource,
				}),
			});
			const sec = coord.ensureSecretarySession({ id: "sec_main" });
			coord.start();
			closers.push(() => coord.stop());

			coord.sendUserMessage(sec.id, p1);
			await waitForSettled(runtime, coord, sec.id);

			const workers = runtime.listSessions({ parentSessionId: sec.id, role: "worker" });
			expect(workers).toHaveLength(1);
			const workerId = workers[0]!.id;
			const secRuns1 = runtime.listRuns(sec.id);
			expect(secRuns1.at(-1)?.inputKind).toBe("notice");
			expect(secRuns1.at(-1)?.resultText).toContain(expect1);

			// Follow-up reuses the ORIGINAL worker session!
			coord.sendUserMessage(sec.id, p2);
			await waitForSettled(runtime, coord, sec.id);

			expect(runtime.listSessions({ parentSessionId: sec.id, role: "worker" })).toHaveLength(1);
			const workerRuns = runtime.listRuns(workerId);
			expect(workerRuns).toHaveLength(2);
			const secRuns2 = runtime.listRuns(sec.id);
			expect(secRuns2.at(-1)?.inputKind).toBe("notice");
			expect(secRuns2.at(-1)?.resultText).toContain(expect2);

			// Verify actual tool lists sent to the model enforce strict role separation.
			const secReqs = gw.requests.filter((r) => getHeaderText(r).includes("你是用户的个人 AI 秘书"));
			const wrkReqs = gw.requests.filter((r) => getHeaderText(r).includes("受限的独立执行 Worker"));
			expect(secReqs.length).toBeGreaterThan(0);
			expect(wrkReqs.length).toBeGreaterThan(0);
			for (const r of secReqs) {
				const names = getToolNames(r);
				expect(names).not.toContain("file_read");
				expect(names).not.toContain("calculate");
				expect(names).toContain("session_create");
				expect(names).toContain("session_send");
				expect(names).toContain("session_read");
			}
			for (const r of wrkReqs) {
				const names = getToolNames(r);
				expect(names).toContain("file_read");
				expect(names).toContain("calculate");
				expect(names.some((n) => n.startsWith("session_"))).toBe(false);
				// Worker must NOT receive the parent's full system prompt or notice framing.
				expect(JSON.stringify(r.input ?? [])).not.toContain("[SYSTEM_EVENT");
			}
			// Real execution counts: 1 file_read (reused on follow-up), 4 calculate calls (2 per run).
			const wrkExecs = runtime.getToolExecutions(workerId);
			expect(wrkExecs.filter((t) => t.toolName === "file_read")).toHaveLength(1);
			expect(wrkExecs.filter((t) => t.toolName === "calculate")).toHaveLength(4);
			// Single canonical tool.completed event per execution.
			const wrkCompletedEvents = runtime.listEvents(workerId).filter((e) => e.type === "tool.completed");
			expect(wrkCompletedEvents).toHaveLength(5);
			// Restart replay must NOT re-wake Secretary for already-delivered events!
			expect(coord.deliverPending(sec.id).delivered).toHaveLength(0);
		},
	);

	it("runs public CLI entry src/dev/secretary.ts across 3 OS processes (prompt -> read-only status -> follow-up)", async () => {
		const dir = makeTempDir();
		const docsDir = path.join(dir, "docs");
		const dbPath = path.join(dir, "secretary.sqlite");
		fs.mkdirSync(docsDir, { recursive: true });
		fs.writeFileSync(path.join(docsDir, "quote.txt"), "annual_fee=12000\nsetup_fee=3000\nbudget=25000\n", "utf8");

		const gw = await startGateway(makeQuoteDelegationHandler());
		const baseArgs = [
			"src/dev/secretary.ts",
			"--db",
			dbPath,
			"--allow-dir",
			docsDir,
			"--base-url",
			gw.baseUrl,
			"--api",
			"openai-responses",
			"--model",
			"mock-model",
			"--no-api-key",
			"--max-concurrent",
			"1",
		];

		const r1 = await runNodeAsync([
			...baseArgs,
			"--prompt",
			"看一下授权目录里的报价，算两年费用，告诉我比预算多还是少多少",
		]);
		expect(r1.status).toBe(0);
		expect(r1.stdout).toContain("total=27000");
		expect(r1.stdout).toContain("超预算 2000");

		const reqCountBeforeStatus = gw.requests.length;
		const rs = await runNodeAsync(["src/dev/secretary.ts", "--db", dbPath, "--status"]);
		expect(rs.status).toBe(0);
		expect(gw.requests.length).toBe(reqCountBeforeStatus);
		const snap = JSON.parse(rs.stdout);
		expect(snap.workers).toHaveLength(1);
		const origWorkerId = snap.workers[0].sessionId;

		const r2 = await runNodeAsync([...baseArgs, "--prompt", "改成三年呢？"]);
		expect(r2.status).toBe(0);
		expect(r2.stdout).toContain("total=39000");
		expect(r2.stdout).toContain("超预算 14000");
		expect(r2.stdout).toContain(origWorkerId);
	});

	it("forwards Worker ask_user through Secretary under maxConcurrentRuns=1 and forbids answering approvals", async () => {
		const dir = makeTempDir();
		let seq = 0;
		let workerAskId = "";
		let workerId = "";
		const gw = await startGateway((body, res) => {
			seq++;
			const isWorker = getHeaderText(body).includes("受限的独立执行 Worker");
			const lastUser = getLastUserText(body);
			const turnOuts = getTurnToolOutputs(body);

			if (isWorker) {
				if (turnOuts.length === 0) {
					return sendCalls(
						res,
						[{ id: `wq_${seq}`, name: "ask_user", args: { question: "请问按人民币还是美元？" } }],
						`r_${seq}`,
					);
				}
				return sendText(res, `currency_confirmed:${turnOuts[0]!.output}`, `r_${seq}`);
			}

			if (lastUser.startsWith("notice-fill")) {
				return sendText(res, "notice-ack", `r_${seq}`);
			}
			if (lastUser.startsWith("[SYSTEM_EVENT")) {
				const notice = JSON.parse(lastUser.split("\n").at(-1) ?? "{}") as any;
				if (notice.eventType === "run.waiting_input") {
					workerId = notice.childSessionId;
					workerAskId = notice.askId;
					if (turnOuts.length === 0) {
						return sendCalls(
							res,
							[
								{
									id: `sa_${seq}`,
									name: "ask_user",
									args: { question: `Worker 询问：${notice.questionOrApproval}` },
								},
							],
							`r_${seq}`,
						);
					}
					const userAnswer = turnOuts[0]!.output;
					return sendCalls(
						res,
						[
							{
								id: `ans_${seq}`,
								name: "session_answer",
								args: { sessionId: workerId, askId: workerAskId, answer: userAnswer },
							},
						],
						`r_${seq}`,
					);
				}
				if (notice.eventType === "run.completed") {
					if (turnOuts.length === 0) {
						return sendCalls(
							res,
							[{ id: `sr_${seq}`, name: "session_read", args: { sessionId: notice.childSessionId } }],
							`r_${seq}`,
						);
					}
					return sendText(res, `DONE:${JSON.parse(turnOuts[0]!.output).runs.at(-1).resultText}`, `r_${seq}`);
				}
			}

			if (turnOuts.length === 0) {
				return sendCalls(res, [{ id: `sc_${seq}`, name: "session_create", args: { task: lastUser } }], `r_${seq}`);
			}
			return sendText(res, "已交办。", `r_${seq}`);
		});

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "rt.db"),
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 1,
		});
		closers.push(() => runtime.close());
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: true },
			createWorkerBinding: () => ({ tools: [createCalculateTool()], model: gw.model, authSource: gw.authSource }),
		});
		const sec = coord.ensureSecretarySession({ id: "sec_ask" });
		coord.start();
		closers.push(() => coord.stop());

		coord.sendUserMessage(sec.id, "计算报价");
		const deadline = Date.now() + 4_000;
		while (Date.now() < deadline) {
			if (runtime.getPendingRequests(sec.id, false).length > 0) break;
			await new Promise((r) => setTimeout(r, 15));
		}
		const secAsk = runtime.getPendingRequests(sec.id, false)[0];
		expect(secAsk).toBeDefined();
		expect(secAsk?.prompt).toContain("人民币还是美元");

		// Answer Secretary -> Secretary resumes -> calls session_answer -> Worker resumes -> Secretary reviews!
		// In this mock, Secretary turn after ask_user emits session_answer directly on resume.
		runtime.answer(sec.id, secAsk!.id, "人民币");
		await waitForSettled(runtime, coord, sec.id);

		const lastSec = runtime.listRuns(sec.id).at(-1);
		expect(lastSec?.resultText).toContain("currency_confirmed:人民币");
		// Negative: session_answer / runtime.answer rejects approval requests.
		const aprvTool = {
			name: "dangerous_op",
			label: "Dangerous",
			description: "Needs approval",
			parameters: obj({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "ran" }], details: {} }),
		};
		const w2 = runtime.createSession({
			id: "wrk_aprv",
			role: "worker",
			parentSessionId: sec.id,
			tools: [{ tool: aprvTool, requiresApproval: true }],
		});
		expect(runtime.getPendingRequests(w2.id, false)).toHaveLength(0);
	});

	it("handles approval separation, cross-session denial, stale suppression, stop, invalid file, and auto-round limits", async () => {
		const dir = makeTempDir();
		const docsDir = path.join(dir, "docs");
		fs.mkdirSync(docsDir, { recursive: true });
		let seq = 0;
		const gw = await startGateway((body, res) => {
			seq++;
			const isWorker = getHeaderText(body).includes("受限的独立执行 Worker");
			const lastUser = getLastUserText(body);
			const turnOuts = getTurnToolOutputs(body);
			if (isWorker) {
				if (lastUser.includes("missing")) {
					if (turnOuts.length === 0) {
						return sendCalls(
							res,
							[{ id: `mf_${seq}`, name: "file_read", args: { path: "missing.txt" } }],
							`r_${seq}`,
						);
					}
					return sendText(res, `READ_ERR:${turnOuts[0]!.output}`, `r_${seq}`);
				}
				return sendText(res, `w_ok_${seq}`, `r_${seq}`);
			}
			if (lastUser.startsWith("notice-fill")) {
				return sendText(res, "notice-ack", `r_${seq}`);
			}
			if (lastUser.startsWith("[SYSTEM_EVENT")) {
				const notice = JSON.parse(lastUser.split("\n").at(-1) ?? "{}");
				if (turnOuts.length === 0) {
					return sendCalls(
						res,
						[{ id: `sr_${seq}`, name: "session_read", args: { sessionId: notice.childSessionId } }],
						`r_${seq}`,
					);
				}
				const d = JSON.parse(turnOuts[0]!.output);
				const hasErr = d.toolExecutions.some((t: any) => t.isError);
				return sendText(res, hasErr ? "HONEST_FAILURE" : "SEC_OK", `r_${seq}`);
			}
			if (turnOuts.length === 0) {
				return sendCalls(res, [{ id: `sc_${seq}`, name: "session_create", args: { task: lastUser } }], `r_${seq}`);
			}
			return sendText(res, "accepted", `r_${seq}`);
		});

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "rt.db"),
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 1,
		});
		closers.push(() => runtime.close());

		// Plain session must NOT be promoted by ensureSecretarySession.
		runtime.createSession({ id: "plain_m2" });
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: true, hasCalculate: true, allowedRootLabels: ["docs"] },
			createWorkerBinding: () => ({
				tools: [createFileReadTool({ allowedRoots: [docsDir] }), createCalculateTool()],
				model: gw.model,
				authSource: gw.authSource,
			}),
			maxAutoRounds: 2,
		});
		expect(() => coord.ensureSecretarySession({ id: "plain_m2" })).toThrow(/Refusing to promote/);

		const secA = coord.ensureSecretarySession({ id: "sec_a" });
		const secB = coord.ensureSecretarySession({ id: "sec_b" });
		// Invalid/missing file -> honest failure (never fake success).
		coord.start();
		closers.push(() => coord.stop());
		coord.sendUserMessage(secA.id, "read missing");
		await waitForSettled(runtime, coord, secA.id);
		expect(runtime.listRuns(secA.id).at(-1)?.resultText).toBe("HONEST_FAILURE");

		// Cross-session ownership checks: secB's tools cannot access secA's worker!
		const workerA = runtime.listSessions({ parentSessionId: secA.id, role: "worker" })[0]!;
		const { createSecretaryTools } = await import("../src/secretary/index.ts");
		const secBTools = createSecretaryTools({
			runtime,
			secretarySessionId: secB.id,
			workerSystemPrompt: "受限的独立执行 Worker",
			createWorkerBinding: () => ({ tools: [] }),
		});
		const readToolB = secBTools.find((t) => t.tool.name === "session_read")!;
		const stopToolB = secBTools.find((t) => t.tool.name === "session_stop")!;
		const sendToolB = secBTools.find((t) => t.tool.name === "session_send")!;
		const ansToolB = secBTools.find((t) => t.tool.name === "session_answer")!;
		expect((await readToolB.tool.execute("c1", { sessionId: workerA.id })).isError).toBe(true);
		expect((await stopToolB.tool.execute("c2", { sessionId: workerA.id, runId: "r" })).isError).toBe(true);
		expect((await sendToolB.tool.execute("c3", { sessionId: workerA.id, message: "hi" })).isError).toBe(true);
		expect((await ansToolB.tool.execute("c4", { sessionId: workerA.id, askId: "a", answer: "x" })).isError).toBe(
			true,
		);
		// Cross-session against plain M2 session also denied.
		expect((await readToolB.tool.execute("c5", { sessionId: "plain_m2" })).isError).toBe(true);

		// Stop & stale suppression + auto-round limit.
		coord.stop();
		const wStale = runtime.createSession({
			id: "w_stale",
			role: "worker",
			parentSessionId: secA.id,
			systemPrompt: "受限的独立执行 Worker",
		});
		const rOld = runtime.submit(wStale.id, "old");
		await runtime.waitForRun(wStale.id, rOld.runId);
		const rNew = runtime.submit(wStale.id, "new");
		await runtime.waitForRun(wStale.id, rNew.runId);
		expect(runtime.getRun(wStale.id, rOld.runId)?.status).toBe("completed");
		expect(runtime.getRun(wStale.id, rNew.runId)?.status).toBe("completed");
		const d1 = coord.deliverPending(secA.id);
		expect(d1.skippedStale.some((s) => s.childRunId === rOld.runId)).toBe(true);
		expect(d1.delivered.some((d) => d.childRunId === rNew.runId)).toBe(true);
		await waitForSettled(runtime, coord, secA.id);

		// Consecutive notice count reached maxAutoRounds (2) -> next child event is suppressed until user speaks!
		const wExtra = runtime.createSession({
			id: "w_extra",
			role: "worker",
			parentSessionId: secA.id,
			systemPrompt: "受限的独立执行 Worker",
		});
		runtime.submit(secA.id, "notice-fill-1", { inputKind: "notice" });
		await runtime.waitForSessionIdle(secA.id);
		runtime.submit(secA.id, "notice-fill-2", { inputKind: "notice" });
		await runtime.waitForSessionIdle(secA.id);
		const rx = runtime.submit(wExtra.id, "extra");
		await runtime.waitForRun(wExtra.id, rx.runId);
		expect(runtime.getRun(wExtra.id, rx.runId)?.status).toBe("completed");
		const dSup = coord.deliverPending(secA.id);
		expect(dSup.suppressedLimit.some((s) => s.childSessionId === wExtra.id)).toBe(true);

		// A real user message resets consecutive notice count!
		expect(runtime.countConsecutiveNoticeRuns(secA.id)).toBeGreaterThanOrEqual(2);
		coord.sendUserMessage(secA.id, "新指令");
		expect(runtime.countConsecutiveNoticeRuns(secA.id)).toBe(0);
		await waitForSettled(runtime, coord, secA.id);

		// Real approval pending_request MUST be rejected by session_answer!
		const wAprv = runtime.createSession({
			id: "w_aprv_neg",
			role: "worker",
			parentSessionId: secA.id,
			systemPrompt: "受限的独立执行 Worker",
			tools: [
				{
					tool: {
						name: "write_x",
						label: "WriteX",
						description: "x",
						parameters: obj({ v: str() }),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					},
					requiresApproval: true,
				},
			],
		});
		const aprvGw = await startGateway((_b, res) =>
			sendCalls(res, [{ id: "ap_1", name: "write_x", args: { v: "1" } }], "r_ap"),
		);
		runtime.configureSession(wAprv.id, { model: aprvGw.model, authSource: aprvGw.authSource });
		const apRun = runtime.submit(wAprv.id, "trigger approval");
		await runtime.waitForRun(wAprv.id, apRun.runId);
		const apReq = runtime.getPendingRequests(wAprv.id, false)[0];
		expect(apReq?.kind).toBe("approval");

		const secATools = createSecretaryTools({
			runtime,
			secretarySessionId: secA.id,
			workerSystemPrompt: "受限的独立执行 Worker",
			createWorkerBinding: () => ({ tools: [] }),
		});
		const ansA = secATools.find((t) => t.tool.name === "session_answer")!;
		const ansAprvRes = await ansA.tool.execute("ca1", {
			sessionId: wAprv.id,
			askId: apReq!.id,
			answer: "approved by text",
		});
		expect(ansAprvRes.isError).toBe(true);
		expect(runtime.getPendingRequests(wAprv.id, false)[0]?.status).toBe("pending");

		// session_stop cancels the waiting_approval run cleanly and targets only (sessionId, runId).
		const stopA = secATools.find((t) => t.tool.name === "session_stop")!;
		expect((await stopA.tool.execute("cs1", { sessionId: workerA.id, runId: "no_such_run" })).isError).toBe(true);
		const stoppedAprv = await stopA.tool.execute("cs2", { sessionId: wAprv.id, runId: apRun.runId });
		expect(stoppedAprv.isError).toBeFalsy();
		expect(runtime.getRun(wAprv.id, apRun.runId)?.status).toBe("cancelled");
	});

	it("recovers crash-before-receipt on session_create & session_send without duplicating Worker or Run", async () => {
		const dir = makeTempDir();
		const dbPath = path.join(dir, "crash.db");
		const gw = await startGateway((_b, res) => sendText(res, "plain-ack", "r_crash"));
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 1,
		});
		closers.push(() => runtime.close());
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: true },
			createWorkerBinding: () => ({ tools: [createCalculateTool()], model: gw.model, authSource: gw.authSource }),
		});
		const sec = coord.ensureSecretarySession({ id: "sec_crash" });
		const secRun = runtime.submit(sec.id, "do math");
		await runtime.waitForRun(sec.id, secRun.runId);
		const { sha256Hex } = await import("../src/runtime/index.ts");
		const detWorkerId = `wrk_${sha256Hex([sec.id, secRun.runId, "call_dup_1"].join("\0")).slice(0, 16)}`;
		const detRunId = `run_${sha256Hex([sec.id, secRun.runId, "call_dup_1"].join("\0")).slice(0, 16)}`;
		const detFollowupRunId = `run_${sha256Hex([sec.id, secRun.runId, "call_send_1"].join("\0")).slice(0, 16)}`;

		const preWorker = runtime.createSession({
			id: detWorkerId,
			role: "worker",
			parentSessionId: sec.id,
			tools: [createCalculateTool()],
		});
		const preRun = runtime.submit(preWorker.id, "pre-created", { runId: detRunId, idempotent: true });
		await runtime.waitForRun(preWorker.id, preRun.runId);

		const { createSecretaryTools } = await import("../src/secretary/index.ts");
		const tools = createSecretaryTools({
			runtime,
			secretarySessionId: sec.id,
			workerSystemPrompt: "worker",
			createWorkerBinding: () => ({ tools: [createCalculateTool()] }),
		});
		const createSpec = tools.find((t) => t.tool.name === "session_create")!;
		expect(createSpec.replay).toBe("query");
		const probe = await createSpec.verify!({
			sessionId: sec.id,
			runId: secRun.runId,
			toolCallId: "call_dup_1",
			toolName: "session_create",
			args: { task: "do math" },
			intent: {} as any,
		});
		expect(probe.state).toBe("applied");
		expect(runtime.listSessions({ parentSessionId: sec.id, role: "worker" })).toHaveLength(1);
		expect(runtime.listRuns(preWorker.id)).toHaveLength(1);

		const sendSpec = tools.find((t) => t.tool.name === "session_send")!;
		expect(sendSpec.replay).toBe("query");
		const sendBefore = await sendSpec.verify!({
			sessionId: sec.id,
			runId: secRun.runId,
			toolCallId: "call_send_1",
			toolName: "session_send",
			args: { sessionId: preWorker.id, message: "follow-up" },
			intent: {} as any,
		});
		expect(sendBefore.state).toBe("not_applied");
		const fRun = runtime.submit(preWorker.id, "follow-up", { runId: detFollowupRunId, idempotent: true });
		await runtime.waitForRun(preWorker.id, fRun.runId);
		const sendAfter = await sendSpec.verify!({
			sessionId: sec.id,
			runId: secRun.runId,
			toolCallId: "call_send_1",
			toolName: "session_send",
			args: { sessionId: preWorker.id, message: "follow-up" },
			intent: {} as any,
		});
		expect(sendAfter.state).toBe("applied");
		const steerProbe = await sendSpec.verify!({
			sessionId: sec.id,
			runId: secRun.runId,
			toolCallId: "call_steer_1",
			toolName: "session_send",
			args: { sessionId: preWorker.id, message: "mid-run", mode: "steer" },
			intent: {} as any,
		});
		expect(steerProbe.state).toBe("unknown");
	});

	it("validates independent boundary/variant CLI arguments and rejects empty user prompt", async () => {
		const { parseSecretaryArgs } = await import("../src/dev/secretary.ts");
		expect(() => parseSecretaryArgs(["--max-concurrent", "0"])).toThrow(/positive integer/);
		expect(() => parseSecretaryArgs(["--max-auto-rounds", "-2"])).toThrow(/positive integer/);
		expect(() => parseSecretaryArgs(["--api", "invalid-api"])).toThrow(/Invalid --api/);
		expect(() => parseSecretaryArgs(["--unknown-flag"])).toThrow(/Unknown option/);
		expect(() => parseSecretaryArgs(["--db"])).toThrow(/Missing value/);
		const parsed = parseSecretaryArgs([
			"--db",
			path.join(os.tmpdir(), "x.sqlite"),
			"--allow-dir",
			os.tmpdir(),
			"--no-api-key",
			"--prompt",
			"  hello  ",
		]);
		expect(parsed.enableCalculate).toBe(true);
		expect(parsed.noApiKey).toBe(true);
		expect(parsed.maxConcurrentRuns).toBe(3);

		const dir = makeTempDir();
		const gw = await startGateway((_b, res) => sendText(res, "ok", "r_b"));
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "b.db"),
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		});
		closers.push(() => runtime.close());
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
		});
		const sec = coord.ensureSecretarySession({ id: "sec_b_val" });
		expect(() => coord.sendUserMessage(sec.id, "   ")).toThrow(/empty/i);
	});
});
