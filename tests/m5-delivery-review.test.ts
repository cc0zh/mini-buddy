import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";
import { createFileWriteTool, describeFileWriteApproval } from "../src/tools/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-m5-deliv-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function waitFor<T>(fn: () => T | undefined | false, label: string, timeoutMs = 8_000): Promise<T> {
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

function sendTruncated(res: http.ServerResponse, text: string, respId: string) {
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
			status: "incomplete",
			content: [{ type: "output_text", text, annotations: [] }],
		},
	});
	sse(res, "response.incomplete", {
		type: "response.incomplete",
		response: {
			id: respId,
			status: "incomplete",
			incomplete_details: { reason: "max_output_tokens" },
			usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
		},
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

function isSecretaryReq(body: Record<string, any>): boolean {
	return Array.isArray(body.tools) && body.tools.some((t: any) => t.name === "session_create");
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
	const models = createModelRegistry({
		env: { __M5D_KEY__: "mock-key-only" },
		providers: [
			createCustomOpenAIProvider({
				id: "custom",
				baseUrl,
				modelId: "mock-m5d",
				api: "openai-responses",
				apiKeyEnv: "__M5D_KEY__",
			}),
		],
	});
	const sel = await selectConfiguredModel(models, { provider: "custom", modelId: "mock-m5d" });
	closers.push(() => new Promise<void>((r) => server.close(() => r())));
	return { baseUrl, models, model: sel.model, authSource: sel.authSource };
}

describe("M5 stale queued waiting-notice pruning, mixed outcomes, and real tool provenance", () => {
	it("prunes stale queued waiting_approval notice once resolved, keeps pending ones live, and delivers completed once across reopen", async () => {
		const outDir = makeTempDir("mini-buddy-m5-prune-out-");
		const dbPath = path.join(makeTempDir("mini-buddy-m5-prune-db-"), "p.sqlite");
		const gateSec = deferred();
		let secBusy = false;
		const seenNoticeTypes: string[] = [];

		const gw = await startGateway(async (body, res, seq) => {
			if (isSecretaryReq(body)) {
				const last = getUserTexts(body).at(-1) ?? "";
				if (last.includes("HOLD_SEC")) {
					secBusy = true;
					await gateSec.promise;
					sendText(res, "sec-released", `r_${seq}`);
					return;
				}
				if (last.includes("CHILD_SESSION_UPDATE")) {
					const jsonLine = last.split("\n").find((l) => l.startsWith("{"));
					const p = jsonLine ? JSON.parse(jsonLine) : {};
					seenNoticeTypes.push(String(p.eventType));
				}
				sendText(res, "sec-ack", `r_${seq}`);
				return;
			}
			const last = getUserTexts(body).at(-1) ?? "";
			const outs = getTurnOutputs(body);
			if (last.includes("WRITE_FILE") && outs.length === 0) {
				sendCalls(
					res,
					[{ id: "fw", name: "file_write", args: { path: "out.md", content: "verified-body" } }],
					`r_${seq}`,
				);
				return;
			}
			sendText(res, "write-done", `r_${seq}`);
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
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
			createWorkerBinding: () => ({
				tools: [
					{
						tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
						replay: "never" as const,
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
			}),
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_prune" });

		// Hold secretary busy so waiting_approval notice stays `queued`!
		const rHold = coord.sendUserMessage(sec.id, "HOLD_SEC");
		await waitFor(() => secBusy, "secretary busy");

		const w = runtime.createSession({
			id: "w_apr",
			title: "写入任务",
			role: "worker",
			parentSessionId: sec.id,
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never" as const,
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
		});
		const rw = runtime.submit(w.id, "WRITE_FILE");
		await waitFor(() => runtime.getRun(w.id, rw.runId)?.status === "waiting_approval", "waiting_approval");

		// Deliver waiting_approval notice -> queued behind HOLD_SEC.
		const d1 = coord.deliverPending(sec.id);
		expect(d1.delivered.some((d) => d.eventType === "run.waiting_approval" && d.status === "queued")).toBe(true);
		const waitingNoticeRunId = d1.delivered.find((d) => d.eventType === "run.waiting_approval")!.parentRunId;

		// While STILL pending, re-running deliverPending MUST NOT cancel the live waiting_approval notice!
		coord.deliverPending(sec.id);
		expect(runtime.getRun(sec.id, waitingNoticeRunId)?.status).toBe("queued");

		// User approves BEFORE the queued waiting_approval notice executes!
		const ask = runtime.getPendingRequests(w.id, false)[0];
		expect(runtime.decideApproval(w.id, ask.id, { approved: true }).ok).toBe(true);
		await waitFor(() => runtime.getRun(w.id, rw.runId)?.status === "completed", "worker write completed");
		expect(fs.readFileSync(path.join(outDir, "out.md"), "utf8")).toBe("verified-body");

		// Next deliverPending prunes the obsolete queued waiting_approval notice and delivers ONLY run.completed!
		const d2 = coord.deliverPending(sec.id);
		expect(runtime.getRun(sec.id, waitingNoticeRunId)?.status).toBe("cancelled");
		expect(d2.delivered.some((d) => d.eventType === "run.completed")).toBe(true);

		gateSec.resolve();
		await runtime.waitForRun(sec.id, rHold.runId);
		await waitFor(() => seenNoticeTypes.includes("run.completed"), "completed notice sent");
		expect(seenNoticeTypes).toEqual(["run.completed"]);

		// Repeat scan & SQLite reopen never re-emit the pruned waiting notice or duplicate completed notice!
		expect(coord.deliverPending(sec.id).delivered).toHaveLength(0);
		await runtime.close();
		const reopened = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 3,
			maxChildConcurrentRuns: 2,
		}).runtime;
		closers.push(() => reopened.close());
		const coord2 = new SecretaryCoordinator({
			runtime: reopened,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
			maxAutoRounds: 10,
		});
		expect(coord2.deliverPending(sec.id).delivered).toHaveLength(0);
	});

	it("delivers truthful mixed outcomes (completed + failed + cancelled + length-truncated) and tracks real tool originMessageId", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m5-mix-"), "mix.sqlite");
		const gateCancel = deferred();
		let cancelIn = false;
		const receivedNotices: Array<Record<string, any>> = [];
		let wAId = "";
		let wBId = "";

		const gw = await startGateway(async (body, res, seq) => {
			if (isSecretaryReq(body)) {
				const last = getUserTexts(body).at(-1) ?? "";
				const outs = getTurnOutputs(body);
				if (last.includes("DISPATCH_TWO") && outs.length === 0) {
					sendCalls(
						res,
						[
							{ id: "ca", name: "session_create", args: { title: "A", task: "TASK_OK" } },
							{ id: "cb", name: "session_create", args: { title: "B", task: "TASK_TRUNC" } },
						],
						`r_${seq}`,
					);
					return;
				}
				if (last.includes("DISPATCH_TWO")) {
					wAId = JSON.parse(outs.find((o) => o.call_id === "ca")!.output).sessionId;
					wBId = JSON.parse(outs.find((o) => o.call_id === "cb")!.output).sessionId;
					sendText(res, "dispatched-two", `r_${seq}`);
					return;
				}
				if (last.includes("FOLLOWUP_A") && outs.length === 0) {
					sendCalls(
						res,
						[{ id: "sa", name: "session_send", args: { sessionId: wAId, message: "TASK_FOLLOWUP" } }],
						`r_${seq}`,
					);
					return;
				}
				if (last.includes("FOLLOWUP_A")) {
					sendText(res, "followup-sent", `r_${seq}`);
					return;
				}
				if (last.includes("CHILD_SESSION_UPDATE")) {
					const jsonLine = last.split("\n").find((l) => l.startsWith("{"));
					if (jsonLine) receivedNotices.push(JSON.parse(jsonLine));
				}
				sendText(res, "sec-reviewed", `r_${seq}`);
				return;
			}
			const last = getUserTexts(body).at(-1) ?? "";
			if (last.includes("TASK_TRUNC")) {
				sendTruncated(res, "half-answer...", `r_${seq}`);
				return;
			}
			if (last.includes("TASK_FAIL")) {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "synthetic gateway 500" } }));
				return;
			}
			if (last.includes("TASK_CANCEL")) {
				cancelIn = true;
				await gateCancel.promise;
				sendText(res, "late-cancelled-reply", `r_${seq}`);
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
		closers.push(() => runtime.close());
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_mix2" });
		coord.start();

		// Real tool path: two parallel session_create calls share the same originMessageId.
		const r1 = coord.sendUserMessage(sec.id, "DISPATCH_TWO");
		await waitFor(() => Boolean(wAId && wBId), "two workers created");
		await runtime.waitForRun(sec.id, r1.runId);
		await waitFor(
			() => runtime.getLatestRun(wAId)?.status === "completed" && runtime.getLatestRun(wBId)?.status === "failed",
			"A completed & B truncated failed",
		);
		const wA = runtime.getSession(wAId)!;
		const wB = runtime.getSession(wBId)!;
		expect(wA.originMessageId).toBeDefined();
		expect(wA.originMessageId).toBe(wB.originMessageId);

		// Follow-up via real session_send gets a NEW distinct originMessageId!
		const r2 = coord.sendUserMessage(sec.id, "FOLLOWUP_A");
		await runtime.waitForRun(sec.id, r2.runId);
		await waitFor(() => runtime.listRuns(wAId).length === 2, "wA followup run created");
		const wARuns = runtime.listRuns(wAId);
		expect(wARuns[1].originMessageId).not.toBe(wARuns[0].originMessageId);

		// Also add explicit failed (500) + cancelled workers in the same batch!
		const wFail = runtime.createSession({ id: "w_fail", role: "worker", parentSessionId: sec.id });
		const wCan = runtime.createSession({ id: "w_can", role: "worker", parentSessionId: sec.id });
		const rFail = runtime.submit(wFail.id, "TASK_FAIL");
		const rCan = runtime.submit(wCan.id, "TASK_CANCEL");
		await waitFor(() => cancelIn, "cancel worker active");
		runtime.stopRun(wCan.id, rCan.runId);
		gateCancel.resolve();
		await runtime.waitForRun(wFail.id, rFail.runId);
		await runtime.waitForRun(wCan.id, rCan.runId);
		coord.deliverPending(sec.id);

		await waitFor(
			() =>
				receivedNotices.some((n) => n.childSessionId === wBId && n.eventType === "run.failed") &&
				receivedNotices.some((n) => n.childSessionId === wFail.id && n.eventType === "run.failed") &&
				receivedNotices.some((n) => n.childSessionId === wCan.id && n.eventType === "run.cancelled") &&
				receivedNotices.some((n) => n.childSessionId === wAId && n.eventType === "run.completed"),
			"all mixed outcome notices received",
		);
		const truncNotice = receivedNotices.find((n) => n.childSessionId === wBId)!;
		expect(truncNotice.status).toBe("failed");
		expect(truncNotice.errorSummary).toMatch(/truncat/i);
		const cancelNotice = receivedNotices.find((n) => n.childSessionId === wCan.id)!;
		expect(cancelNotice.status).toBe("cancelled");
		// Verify zero notices ever falsely claimed isLatest: true!
		expect(receivedNotices.every((n) => n.isLatest === undefined)).toBe(true);
	});
});
