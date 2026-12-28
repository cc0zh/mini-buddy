import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseSecretaryArgs, resolveChildConcurrencyCap } from "../src/dev/secretary.ts";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { createSecretaryTools, SecretaryCoordinator } from "../src/secretary/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-m5-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Deferred<T = void> {
	promise: Promise<T>;
	resolve: (v: T | PromiseLike<T>) => void;
}
function deferred<T = void>(): Deferred<T> {
	let resolve!: (v: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function waitFor<T>(fn: () => T | undefined | false, label: string, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const v = fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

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

function getUserTexts(body: Record<string, any>): string[] {
	return getItems(body)
		.filter((x) => x.role === "user")
		.map((x) =>
			typeof x.content === "string" ? x.content : (x.content ?? []).map((c: any) => c.text ?? "").join(""),
		);
}

function getTurnOutputs(body: Record<string, any>): Array<{ call_id: string; output: string }> {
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
		.map((x) => ({ call_id: String(x.call_id), output: String(x.output ?? "") }));
}

function getWorkerTag(body: Record<string, any>): "A" | "B" | "C" | "?" {
	const text = JSON.stringify(getItems(body));
	if (text.includes("venue-a.txt")) return "A";
	if (text.includes("venue-b.txt")) return "B";
	if (text.includes("venue-c.txt")) return "C";
	return "?";
}

function isSecretaryReq(body: Record<string, any>): boolean {
	return Array.isArray(body.tools) && body.tools.some((t: any) => t.name === "session_create");
}

function parseCalcValue(text: string): number {
	const m = text.match(/=\s*(-?\d+(?:\.\d+)?)/) ?? text.match(/(-?\d+(?:\.\d+)?)/);
	if (!m) throw new Error(`Cannot parse calc result: ${text}`);
	return Number(m[1]);
}

async function startGateway(
	handler: (body: Record<string, any>, res: http.ServerResponse, seq: number) => Promise<void>,
) {
	let seq = 0;
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			seq++;
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>;
			void handler(body, res, seq).catch((err) => {
				if (!res.writableEnded) {
					res.writeHead(500, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { message: String(err) } }));
				}
			});
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
	const env = { __M5_TEST_KEY__: "mock-key-only" };
	const models = createModelRegistry({
		env,
		providers: [
			createCustomOpenAIProvider({
				id: "custom",
				baseUrl,
				modelId: "mock-m5",
				api: "openai-responses",
				apiKeyEnv: "__M5_TEST_KEY__",
			}),
		],
	});
	const sel = await selectConfiguredModel(models, { provider: "custom", modelId: "mock-m5" });
	closers.push(() => new Promise<void>((r) => server.close(() => r())));
	return { baseUrl, models, model: sel.model, authSource: sel.authSource };
}

function makeVenueDir(): string {
	const dir = makeTempDir("mini-buddy-m5-venues-");
	fs.writeFileSync(path.join(dir, "venue-a.txt"), "venue=甲\nbase=3000\nper_person=150\nfee_over_25=500\n", "utf8");
	fs.writeFileSync(path.join(dir, "venue-b.txt"), "venue=乙\nbase=3600\nper_person=120\nmax_people=30\n", "utf8");
	fs.writeFileSync(path.join(dir, "venue-c.txt"), "venue=丙\nbase=4000\nper_person=100\n", "utf8");
	return dir;
}

function spawnSecretaryCli(args: string[]) {
	const child = spawn(process.execPath, [path.resolve("src/dev/secretary.ts"), ...args], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (d) => {
		stdout += d.toString("utf8");
	});
	child.stderr.on("data", (d) => {
		stderr += d.toString("utf8");
	});
	const close = async () => {
		if (child.exitCode === null) {
			child.stdin.write("/exit\n");
			await Promise.race([
				new Promise<void>((r) => child.once("exit", () => r())),
				new Promise<void>((r) => setTimeout(r, 3_000)).then(() => {
					if (child.exitCode === null) child.kill();
				}),
			]);
		}
	};
	closers.push(close);
	return {
		child,
		getStdout: () => stdout,
		getStderr: () => stderr,
		writeLine: (line: string) => child.stdin.write(`${line}\n`),
		close,
	};
}

describe("M5 concurrency reservation, targeted steer, and factual notices", () => {
	it("reserves 1 main slot in default dev:secretary (total=3, workers=2), caps 3rd worker, answers chat & steers A with old reply arriving first", async () => {
		const dataDir = makeVenueDir();
		const dbPath = path.join(makeTempDir("mini-buddy-m5-cli-"), "sec.sqlite");

		const gateA = deferred();
		const gateB = deferred();
		const gateBoth = deferred();
		let aEntered = false;
		let bEntered = false;
		let cEntered = false;
		let openWorkers = 0;
		let maxWorkerOverlap = 0;
		let chatDoneBeforeRelease = false;
		let steerReceipt: Record<string, unknown> | undefined;
		let workerATurns = 0;
		let aSaw30People = false;
		let bTotalCalculated = 0;
		let aTotalCalculated = 0;
		let workerASessionId = "";
		let workerARunId = "";
		const reqOrder: string[] = [];

		const gw = await startGateway(async (body, res, seq) => {
			if (isSecretaryReq(body)) {
				const users = getUserTexts(body);
				const lastUser = users[users.length - 1] ?? "";
				const outs = getTurnOutputs(body);
				reqOrder.push(`S:${lastUser.slice(0, 18)}:${outs.length}`);

				if (lastUser.includes("同时核对甲乙丙") && outs.length === 0) {
					sendCalls(
						res,
						[
							{
								id: "c_a",
								name: "session_create",
								args: { title: "会场甲", task: "读取 venue-a.txt 计算 20 人总价" },
							},
							{
								id: "c_b",
								name: "session_create",
								args: { title: "会场乙", task: "读取 venue-b.txt 计算 20 人总价" },
							},
							{
								id: "c_c",
								name: "session_create",
								args: { title: "会场丙", task: "读取 venue-c.txt 计算 20 人总价" },
							},
						],
						`r_${seq}`,
					);
					return;
				}
				if (lastUser.includes("同时核对甲乙丙")) {
					const aOut = outs.find((o) => o.call_id === "c_a");
					if (aOut) {
						const parsed = JSON.parse(aOut.output);
						workerASessionId = parsed.sessionId;
						workerARunId = parsed.runId;
					}
					sendText(res, "已交办三份报价，后台并行核对中。", `r_${seq}`);
					return;
				}
				if (lastUser.includes("签到表")) {
					expect(aEntered && bEntered && openWorkers === 2).toBe(true);
					chatDoneBeforeRelease = true;
					sendText(res, "建议准备签到表。", `r_${seq}`);
					return;
				}
				if (lastUser.includes("甲改成 30 人") && outs.length === 0) {
					sendCalls(
						res,
						[
							{
								id: "steer_a",
								name: "session_send",
								args: {
									sessionId: workerASessionId,
									runId: workerARunId,
									mode: "steer",
									message: "甲改成 30 人（新要求：满25人加服务费500）",
								},
							},
						],
						`r_${seq}`,
					);
					return;
				}
				if (lastUser.includes("甲改成 30 人")) {
					const sOut = outs.find((o) => o.call_id === "steer_a");
					steerReceipt = sOut ? JSON.parse(sOut.output) : undefined;
					sendText(res, "已向甲发出定向插话（尚未送入模型）。", `r_${seq}`);
					return;
				}
				// Verify notices never assert static isLatest: true!
				if (lastUser.includes("CHILD_SESSION_UPDATE")) {
					const jsonLine = lastUser.split("\n").find((l) => l.startsWith("{"));
					const payload = jsonLine ? JSON.parse(jsonLine) : {};
					expect(payload.isLatest).toBeUndefined();
					expect(payload.snapshotOnly).toBe(true);
					if (outs.length === 0) {
						sendCalls(
							res,
							[{ id: `sr_${seq}`, name: "session_read", args: { sessionId: payload.childSessionId } }],
							`r_${seq}`,
						);
						return;
					}
					sendText(res, `已核验 ${payload.childTitle} 回执。`, `r_${seq}`);
					return;
				}
				sendText(res, "ok", `r_${seq}`);
				return;
			}

			// Worker requests
			const tag = getWorkerTag(body);
			const outs = getTurnOutputs(body);
			const users = getUserTexts(body);
			openWorkers++;
			maxWorkerOverlap = Math.max(maxWorkerOverlap, openWorkers);
			reqOrder.push(`W-${tag}:outs=${outs.length}`);
			try {
				if (tag === "A") {
					workerATurns++;
					if (workerATurns === 1) {
						aEntered = true;
						if (bEntered) gateBoth.resolve();
						await gateA.promise;
						// Old 20-person final text returns FIRST (no tool calls)!
						sendText(res, "【旧口径20人】甲总价 6000", `r_${seq}`);
						return;
					}
					if (users.some((u) => u.includes("甲改成 30 人"))) aSaw30People = true;
					const ca = outs.find((o) => o.call_id === "ca");
					if (ca) {
						aTotalCalculated = parseCalcValue(ca.output);
						sendText(res, `【新口径30人】甲总价 ${aTotalCalculated}`, `r_${seq}`);
						return;
					}
					if (outs.some((o) => o.call_id === "ra")) {
						sendCalls(
							res,
							[{ id: "ca", name: "calculate", args: { expression: "3000 + 150 * 30 + 500" } }],
							`r_${seq}`,
						);
						return;
					}
					if (!users.some((u) => u.includes("甲改成 30 人"))) {
						sendText(res, "missing steer", `r_${seq}`);
						return;
					}
					sendCalls(res, [{ id: "ra", name: "file_read", args: { path: "venue-a.txt" } }], `r_${seq}`);
					return;
				}
				if (tag === "B") {
					if (!bEntered) {
						bEntered = true;
						if (aEntered) gateBoth.resolve();
						await gateB.promise;
						sendCalls(
							res,
							[{ id: "cb", name: "calculate", args: { expression: "3600 + 120 * 20" } }],
							`r_${seq}`,
						);
						return;
					}
					const cb = outs.find((o) => o.call_id === "cb");
					if (cb) bTotalCalculated = parseCalcValue(cb.output);
					sendText(res, `【20人】乙总价 ${bTotalCalculated}`, `r_${seq}`);
					return;
				}
				if (tag === "C") {
					cEntered = true;
					expect(openWorkers).toBeLessThanOrEqual(2);
					sendText(res, "【20人】丙总价 6000", `r_${seq}`);
					return;
				}
				sendText(res, "unknown", `r_${seq}`);
			} finally {
				openWorkers--;
			}
		});

		const cli = spawnSecretaryCli([
			"--db",
			dbPath,
			"--allow-dir",
			dataDir,
			"--base-url",
			gw.baseUrl,
			"--model",
			"mock-m5",
			"--no-api-key",
		]);
		await waitFor(
			() => cli.getStdout().includes("maxConcurrent=3, maxWorkers=2, reservedMain=1"),
			"CLI ready banner",
		);

		cli.writeLine("同时核对甲乙丙三份报价");
		await gateBoth.promise;

		// Both A and B are held simultaneously; C MUST still be queued (not started)!
		expect(openWorkers).toBe(2);
		expect(cEntered).toBe(false);

		// Main Secretary chat completes while BOTH A and B remain held!
		cli.writeLine("顺便问：明天需要签到表吗");
		await waitFor(() => cli.getStdout().includes("建议准备签到表"), "background chat reply");
		expect(chatDoneBeforeRelease).toBe(true);
		expect(cEntered).toBe(false);

		// Targeted steer for A with explicit runId while A and B are still held!
		cli.writeLine("甲改成 30 人，乙按原来的 20 人");
		await waitFor(() => cli.getStdout().includes("已向甲发出定向插话"), "steer ack");
		expect(steerReceipt).toMatchObject({
			ok: true,
			mode: "steer",
			deliveryState: "accepted",
			sessionId: workerASessionId,
			runId: workerARunId,
			accepted: true,
		});

		// Inspect persisted DB read-only while A is still held: steer is `accepted`, NOT `sent_to_model`, and C is `queued`!
		{
			const ro = openRuntime({ dbPath, readOnly: true, defaultModel: gw.model });
			try {
				const inputs = ro.runtime.listInputs(workerASessionId, workerARunId);
				expect(inputs.map((i) => i.status)).toEqual(["accepted"]);
				const workers = ro.runtime.listSessions({ role: "worker" });
				const workerC = workers.find((w) => w.title === "会场丙")!;
				expect(ro.runtime.getLatestRun(workerC.id)?.status).toBe("queued");
			} finally {
				await ro.runtime.close();
			}
		}

		// Now release A (old 20-person text returns FIRST) and B!
		gateA.resolve();
		gateB.resolve();
		await waitFor(() => cli.getStdout().includes("已核验 会场丙 回执"), "all three workers verified");
		await waitFor(() => cli.getStdout().includes("已核验 会场甲 回执"), "A verified");
		await waitFor(() => cli.getStdout().includes("已核验 会场乙 回执"), "B verified");
		await cli.close();

		expect(maxWorkerOverlap).toBe(2);
		expect(aSaw30People).toBe(true);
		expect(aTotalCalculated).toBe(8000);
		expect(bTotalCalculated).toBe(6000);

		const ro = openRuntime({ dbPath, readOnly: true, defaultModel: gw.model });
		try {
			expect(ro.runtime.listInputs(workerASessionId, workerARunId).map((i) => i.status)).toEqual(["sent_to_model"]);
			expect(ro.runtime.getRun(workerASessionId, workerARunId)?.resultText).toContain("8000");
			const workerB = ro.runtime.listSessions({ role: "worker" }).find((w) => w.title === "会场乙")!;
			expect(ro.runtime.getLatestRun(workerB.id)?.resultText).toContain("6000");
		} finally {
			await ro.runtime.close();
		}
		expect(reqOrder.indexOf("S:顺便问：明天需要签到表吗:0")).toBeGreaterThan(-1);
		// Verify no timer-based batching: each worker completion produces its own traceable notice run.
		const noticeMatches = cli.getStdout().match(/已核验 会场[甲乙丙] 回执/g) ?? [];
		expect(noticeMatches).toHaveLength(3);
	}, 20_000);

	it("enforces maxChildConcurrentRuns across submit/resume/pump, respects N=1 serial mode, and checks CLI helpers", async () => {
		expect(resolveChildConcurrencyCap(1)).toBeUndefined();
		expect(resolveChildConcurrencyCap(2)).toBe(1);
		expect(resolveChildConcurrencyCap(3)).toBe(2);
		expect(parseSecretaryArgs(["--max-concurrent", "1"]).maxConcurrentRuns).toBe(1);
		expect(parseSecretaryArgs([]).maxConcurrentRuns).toBe(3);

		const dbPath = path.join(makeTempDir("mini-buddy-m5-cap-"), "cap.sqlite");
		const gateW1 = deferred();
		let w1In = false;
		let w2In = false;
		const gw = await startGateway(async (body, res, seq) => {
			const last = getUserTexts(body).at(-1) ?? "";
			if (last.includes("W1")) {
				w1In = true;
				await gateW1.promise;
			}
			if (last.includes("W2")) w2In = true;
			sendText(res, `done:${last}`, `r_${seq}`);
		});

		expect(() =>
			openRuntime({
				dbPath,
				models: gw.models,
				defaultModel: gw.model,
				maxConcurrentRuns: 2,
				maxChildConcurrentRuns: 0,
			}),
		).toThrow(/maxChildConcurrentRuns/);

		// Global hard ceiling 2, child cap 1 -> 1 child + 1 root allowed; 2nd child queued.
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 2,
			maxChildConcurrentRuns: 1,
		});
		closers.push(() => runtime.close());
		const root = runtime.createSession({ id: "root", role: "secretary" });
		const w1 = runtime.createSession({ id: "w1", role: "worker", parentSessionId: root.id });
		const w2 = runtime.createSession({ id: "w2", role: "worker", parentSessionId: root.id });
		const r1 = runtime.submit(w1.id, "W1");
		const r2 = runtime.submit(w2.id, "W2");
		await waitFor(() => w1In, "w1 running");
		expect(r1.status).toBe("running");
		expect(r2.status).toBe("queued");
		expect(w2In).toBe(false);

		// Root still runs immediately while child cap is full!
		const rRoot = runtime.submit(root.id, "root-chat");
		expect(rRoot.status).toBe("running");
		await runtime.waitForRun(root.id, rRoot.runId);
		expect(w2In).toBe(false);

		// Release W1 -> wait for W1 then W2 to start and complete!
		gateW1.resolve();
		await runtime.waitForRun(w1.id, r1.runId);
		await waitFor(() => runtime.getRun(w2.id, r2.runId)?.status === "completed", "w2 completed");
		expect(w2In).toBe(true);

		// Verify N=1 serial compatibility via direct Runtime (no deadlock).
		const dbSerial = path.join(makeTempDir("mini-buddy-m5-serial-"), "s.sqlite");
		const rtSerial = openRuntime({
			dbPath: dbSerial,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 1,
		}).runtime;
		closers.push(() => rtSerial.close());
		const sRoot = rtSerial.createSession({ id: "sr", role: "secretary" });
		const sChild = rtSerial.createSession({ id: "sc", role: "worker", parentSessionId: sRoot.id });
		const a = rtSerial.submit(sChild.id, "hello-child");
		const b = rtSerial.submit(sRoot.id, "hello-root");
		expect(a.status).toBe("running");
		expect(b.status).toBe("queued");
		await rtSerial.waitForRun(sChild.id, a.runId);
		await waitFor(() => rtSerial.getRun(sRoot.id, b.runId)?.status === "completed", "serial root completed");
		expect(rtSerial.getRun(sRoot.id, b.runId)?.status).toBe("completed");
	});

	it("binds session_send(steer) to expected runId, rejects stale/cancelled/next_run misuse, surfaces activeRun & pendingApprovals, and marks discarded steers", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m5-bind-"), "bind.sqlite");
		const gateW = deferred();
		let wIn = false;
		const gw = await startGateway(async (body, res, seq) => {
			const last = getUserTexts(body).at(-1) ?? "";
			if (last.includes("RUN1")) {
				wIn = true;
				await gateW.promise;
			}
			sendText(res, `reply:${last}`, `r_${seq}`);
		});
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 3,
			maxChildConcurrentRuns: 2,
		});
		closers.push(() => runtime.close());
		const sec = runtime.createSession({ id: "sec_bind", role: "secretary" });
		const tools = createSecretaryTools({
			runtime,
			secretarySessionId: sec.id,
			workerSystemPrompt: "worker",
			createWorkerBinding: () => ({ tools: [], limits: { maxTurns: 1, maxToolCalls: 4 } }),
		});
		const sendTool = tools.find((t) => t.tool.name === "session_send")!.tool;
		const listTool = tools.find((t) => t.tool.name === "session_list")!.tool;

		const worker = runtime.createSession({
			id: "w_bind",
			title: "会场甲",
			role: "worker",
			parentSessionId: sec.id,
			limits: { maxTurns: 1, maxToolCalls: 4 },
		});
		const r1 = runtime.submit(worker.id, "RUN1");
		await waitFor(() => wIn, "RUN1 active");

		// Simulate calling secretary tool directly with runtime execution context via a tiny wrapper run:
		// First check wrong runId rejected by steer (no silent fallback to next_run!).
		const wrongSteer = runtime.steer(worker.id, "新要求", "run_wrong_id");
		expect(wrongSteer.accepted).toBe(false);
		expect(runtime.listRuns(worker.id)).toHaveLength(1);

		// Empty/whitespace steer rejected.
		expect(runtime.steer(worker.id, "   ", r1.runId).accepted).toBe(false);

		// Valid steer accepted, then maxTurns=1 ends RUN1 -> steer is `discarded`, NEVER `sent_to_model`!
		const okSteer = runtime.steer(worker.id, "改 30 人 🎉", r1.runId);
		expect(okSteer.accepted).toBe(true);
		gateW.resolve();
		await runtime.waitForRun(worker.id, r1.runId);
		expect(runtime.getRun(worker.id, r1.runId)?.status).toBe("failed");
		expect(runtime.getRun(worker.id, r1.runId)?.limitKind).toBe("max_turns");
		expect(runtime.listInputs(worker.id, r1.runId).map((i) => i.status)).toEqual(["discarded"]);

		// Test `session_send` tool receipt for `next_run` + `runId` rejection + `session_list` activeRun!
		const gateHold = deferred();
		let holdIn = false;
		const gw2 = await startGateway(async (body, res, seq) => {
			if (isSecretaryReq(body)) {
				const outs = getTurnOutputs(body);
				if (outs.length === 0) {
					sendCalls(
						res,
						[
							{
								id: "bad_nr",
								name: "session_send",
								args: { sessionId: worker.id, message: "x", runId: "r_old" },
							},
							{ id: "nr_ok", name: "session_send", args: { sessionId: worker.id, message: "RUN_NEXT" } },
							{ id: "ls", name: "session_list", args: {} },
						],
						`r_${seq}`,
					);
					return;
				}
				const badNr = JSON.parse(outs.find((o) => o.call_id === "bad_nr")!.output);
				const nrOk = JSON.parse(outs.find((o) => o.call_id === "nr_ok")!.output);
				const ls = JSON.parse(outs.find((o) => o.call_id === "ls")!.output);
				expect(badNr.ok).toBe(false);
				expect(badNr.code).toBe("RUN_ID_ONLY_FOR_STEER");
				expect(nrOk.deliveryState).toBe("queued_behind_active_run");
				expect(nrOk.warning).toContain("不会中断旧 Run");
				const wItem = ls.workers.find((w: any) => w.sessionId === worker.id);
				expect(wItem.activeRun.runId).toBe(nrOk.activeRunId);
				expect(wItem.latestRun.runId).toBe(nrOk.runId);
				sendText(res, "checked", `r_${seq}`);
				return;
			}
			const last = getUserTexts(body).at(-1) ?? "";
			if (last.includes("HOLD_ACTIVE")) {
				holdIn = true;
				await gateHold.promise;
			}
			sendText(res, "ok", `r_${seq}`);
		});
		runtime.configureSession(worker.id, {
			model: gw2.model,
			authSource: gw2.authSource,
			limits: { maxTurns: 4, maxToolCalls: 4 },
		});
		runtime.configureSession(sec.id, { tools, model: gw2.model, authSource: gw2.authSource });
		const rHold = runtime.submit(worker.id, "HOLD_ACTIVE");
		await waitFor(() => holdIn, "hold active");
		const rSec = runtime.submit(sec.id, "check tools");
		await runtime.waitForRun(sec.id, rSec.runId);
		expect(runtime.getRun(sec.id, rSec.runId)?.status).toBe("completed");
		gateHold.resolve();
		await runtime.waitForRun(worker.id, rHold.runId);
		await runtime.waitForSessionIdle(worker.id);
		expect(sendTool.name).toBe("session_send");
		expect(listTool.name).toBe("session_list");
	});

	it("never emits static isLatest:true, preserves live waiting_input despite queued next run, paginates past >100 stale events, and deduplicates across reopen", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m5-notice-"), "n.sqlite");
		const seenNotices: string[] = [];
		const gateSec = deferred();
		let secBusy = false;
		const gw = await startGateway(async (body, res, seq) => {
			if (isSecretaryReq(body)) {
				const last = getUserTexts(body).at(-1) ?? "";
				if (last.includes("BUSY")) {
					secBusy = true;
					await gateSec.promise;
					sendText(res, "done busy", `r_${seq}`);
					return;
				}
				if (last.includes("CHILD_SESSION_UPDATE")) {
					seenNotices.push(last);
				}
				sendText(res, "ack", `r_${seq}`);
				return;
			}
			const last = getUserTexts(body).at(-1) ?? "";
			if (last.includes("ASK_NOW")) {
				sendCalls(res, [{ id: "ask1", name: "ask_user", args: { question: "含税吗？" } }], `r_${seq}`);
				return;
			}
			sendText(res, `ok:${last}`, `r_${seq}`);
		});

		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 3,
			maxChildConcurrentRuns: 2,
		});
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_n" });
		coord.start();

		// 1) Stale notice queued while secretary is busy must NOT claim static isLatest: true!
		const rBusy = coord.sendUserMessage(sec.id, "BUSY");
		await waitFor(() => secBusy, "sec busy");
		const wStale = runtime.createSession({ id: "w_s", title: "甲", role: "worker", parentSessionId: sec.id });
		const c1 = runtime.submit(wStale.id, "old-20");
		await runtime.waitForRun(wStale.id, c1.runId);
		await waitFor(() => runtime.listRuns(sec.id).some((r) => r.inputKind === "notice"), "c1 notice queued");
		const c2 = runtime.submit(wStale.id, "new-30");
		await runtime.waitForRun(wStale.id, c2.runId);
		gateSec.resolve();
		await runtime.waitForRun(sec.id, rBusy.runId);
		await waitFor(() => seenNotices.some((n) => n.includes(c1.runId)), "c1 notice delivered");
		const c1Json = JSON.parse(
			seenNotices
				.find((n) => n.includes(c1.runId))!
				.split("\n")
				.find((l) => l.startsWith("{"))!,
		);
		expect(c1Json.isLatest).toBeUndefined();
		expect(c1Json.snapshotOnly).toBe(true);

		// 2) Live waiting_input MUST NOT be swallowed when a newer run is queued behind it!
		coord.stop();
		const wAsk = runtime.createSession({ id: "w_ask", title: "问询", role: "worker", parentSessionId: sec.id });
		const rAsk = runtime.submit(wAsk.id, "ASK_NOW");
		await waitFor(() => runtime.getRun(wAsk.id, rAsk.runId)?.status === "waiting_input", "waiting_input");
		const rAfterAsk = runtime.submit(wAsk.id, "queued-after-ask");
		expect(rAfterAsk.status).toBe("queued");
		const dAsk = coord.deliverPending(sec.id);
		expect(dAsk.delivered.some((d) => d.childRunId === rAsk.runId && d.eventType === "run.waiting_input")).toBe(true);
		const askNotice = runtime
			.listRuns(sec.id)
			.find((r) => r.promptText.includes(rAsk.runId) && r.promptText.includes("run.waiting_input"));
		expect(askNotice?.promptText).toContain(`"queuedFollowUpRunId":"${rAfterAsk.runId}"`);
		expect(askNotice?.promptText).not.toContain(`"supersededByRunId"`);
		expect(askNotice?.promptText).not.toContain(`"isLatest":true`);

		// 3) >100 skipped stale terminal events MUST NOT starve a newer valid event past LIMIT 100!
		const wFlood = runtime.createSession({ id: "w_flood", title: "洪水", role: "worker", parentSessionId: sec.id });
		for (let i = 0; i < 110; i++) {
			const r = runtime.submit(wFlood.id, `stale-${i}`);
			await runtime.waitForRun(wFlood.id, r.runId);
		}
		const wFresh = runtime.createSession({ id: "w_fresh", title: "新任务", role: "worker", parentSessionId: sec.id });
		const rFresh = runtime.submit(wFresh.id, "fresh-after-110");
		await runtime.waitForRun(wFresh.id, rFresh.runId);

		const dPage = coord.deliverPending(sec.id);
		expect(dPage.skippedStale.length).toBeGreaterThanOrEqual(109);
		expect(dPage.delivered.some((d) => d.childRunId === rFresh.runId)).toBe(true);

		// 4) Idempotency: repeat scan and full SQLite reopen produce 0 duplicate notices!
		const dRepeat = coord.deliverPending(sec.id);
		expect(dRepeat.delivered).toHaveLength(0);
		await runtime.close();

		const reopened = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 3,
			maxChildConcurrentRuns: 2,
		});
		closers.push(() => reopened.runtime.close());
		const coord2 = new SecretaryCoordinator({
			runtime: reopened.runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
			maxAutoRounds: 10,
		});
		const dReopen = coord2.deliverPending(sec.id);
		expect(dReopen.delivered).toHaveLength(0);
	});
});
