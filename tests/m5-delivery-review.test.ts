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

	it("Bug 1: excludes unstarted cancelled notices from countConsecutiveNoticeRuns without weakening real maxAutoRounds cap", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m5-b1-"), "b1.sqlite");
		const gateSec = deferred();
		let secBusy = false;
		const gateMid = deferred();
		let midBusy = false;
		const gw = await startGateway(async (body, res, seq) => {
			if (isSecretaryReq(body)) {
				const last = getUserTexts(body).at(-1) ?? "";
				if (last.includes("HOLD_SEC")) {
					secBusy = true;
					await gateSec.promise;
					sendText(res, "released", `r_${seq}`);
					return;
				}
				if (last.includes("HOLD_MID")) {
					midBusy = true;
					await gateMid.promise;
					sendText(res, "mid-released", `r_${seq}`);
					return;
				}
				sendText(res, "sec-ok", `r_${seq}`);
				return;
			}
			const last = getUserTexts(body).at(-1) ?? "";
			const outs = getTurnOutputs(body);
			if (last.includes("ASK_Q") && outs.length === 0) {
				sendCalls(res, [{ id: `q_${seq}`, name: "ask_user", args: { question: "选哪项？" } }], `r_${seq}`);
				return;
			}
			sendText(res, `done:${last}`, `r_${seq}`);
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
			maxAutoRounds: 2,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_b1" });

		// Hold secretary busy with maxAutoRounds=2; enqueue 2 waiting_input notices.
		coord.sendUserMessage(sec.id, "HOLD_SEC");
		await waitFor(() => secBusy, "sec busy");
		const w1 = runtime.createSession({ id: "w1", title: "甲", role: "worker", parentSessionId: sec.id });
		const w2 = runtime.createSession({ id: "w2", title: "乙", role: "worker", parentSessionId: sec.id });
		const rw1 = runtime.submit(w1.id, "ASK_Q");
		const rw2 = runtime.submit(w2.id, "ASK_Q");
		await waitFor(
			() =>
				runtime.getRun(w1.id, rw1.runId)?.status === "waiting_input" &&
				runtime.getRun(w2.id, rw2.runId)?.status === "waiting_input",
			"both waiting_input",
		);
		const dWait = coord.deliverPending(sec.id);
		expect(dWait.delivered).toHaveLength(2);
		// While still queued (not cancelled), reservations MUST count as 2!
		expect(runtime.countConsecutiveNoticeRuns(sec.id, 10)).toBe(2);

		// User answers both directly -> both complete -> pruned waiting notices MUST NOT consume maxAutoRounds!
		const a1 = runtime.getPendingRequests(w1.id, false)[0];
		const a2 = runtime.getPendingRequests(w2.id, false)[0];
		expect(runtime.answer(w1.id, a1.id, "方案A").ok).toBe(true);
		expect(runtime.answer(w2.id, a2.id, "方案B").ok).toBe(true);
		await waitFor(
			() =>
				runtime.getRun(w1.id, rw1.runId)?.status === "completed" &&
				runtime.getRun(w2.id, rw2.runId)?.status === "completed",
			"both completed",
		);
		const dDone = coord.deliverPending(sec.id);
		expect(dDone.suppressedLimit).toHaveLength(0);
		expect(dDone.delivered).toHaveLength(2);
		expect(dDone.delivered.every((x) => x.eventType === "run.completed")).toBe(true);
		expect(runtime.countConsecutiveNoticeRuns(sec.id, 10)).toBe(2);

		// Repeat scan & reopen preserve dedup and real count.
		expect(coord.deliverPending(sec.id).delivered).toHaveLength(0);
		gateSec.resolve();
		await runtime.waitForSessionIdle(sec.id);
		await runtime.close();

		const rt2 = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 3,
			maxChildConcurrentRuns: 2,
		}).runtime;
		closers.push(() => rt2.close());
		const coord2 = new SecretaryCoordinator({
			runtime: rt2,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
			maxAutoRounds: 2,
		});
		coord2.ensureSecretarySession({ id: sec.id });
		// Real cap STILL triggers: sandwich an unstarted cancelled notice between 2 executed notices -> still 2!
		const w3 = rt2.createSession({ id: "w3", title: "丙", role: "worker", parentSessionId: sec.id });
		const r3 = rt2.submit(w3.id, "EXTRA");
		await rt2.waitForRun(w3.id, r3.runId);
		const dSup = coord2.deliverPending(sec.id);
		expect(dSup.suppressedLimit.some((x) => x.childSessionId === w3.id)).toBe(true);
		// User turn resets consecutive count to 0.
		coord2.sendUserMessage(sec.id, "继续");
		await rt2.waitForSessionIdle(sec.id);
		expect(rt2.countConsecutiveNoticeRuns(sec.id, 10)).toBe(0);

		// Sandwiched unstarted cancelled notice between 2 REAL executed notices MUST still count as 2!
		const midHold = rt2.submit(sec.id, "HOLD_MID", { inputKind: "notice" });
		await waitFor(() => midBusy, "mid busy");
		const nUnstarted = rt2.submit(sec.id, "queued-then-cancelled", { inputKind: "notice" });
		expect(rt2.stopRun(sec.id, nUnstarted.runId).cancelled).toBe(true);
		const nAfter = rt2.submit(sec.id, "exec-after-cancelled", { inputKind: "notice" });
		gateMid.resolve();
		await rt2.waitForRun(sec.id, midHold.runId);
		await waitFor(() => rt2.getRun(sec.id, nAfter.runId)?.status === "completed", "nAfter completed");
		expect(rt2.getRun(sec.id, nUnstarted.runId)?.startedAt).toBeUndefined();
		expect(rt2.getRun(sec.id, nUnstarted.runId)?.status).toBe("cancelled");
		// Sequence: [user("继续"), HOLD_MID(completed), nUnstarted(cancelled, unstarted), nAfter(completed)] => 2!
		expect(rt2.countConsecutiveNoticeRuns(sec.id, 10)).toBe(2);
	});

	it("Bug 2: traces originMessageId/originRunId through notice lineage instead of notice prompt or unrelated chat", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m5-b2-"), "b2.sqlite");
		let w1Id = "";
		let w2Id = "";
		const gw = await startGateway(async (body, res, seq) => {
			if (isSecretaryReq(body)) {
				const last = getUserTexts(body).at(-1) ?? "";
				const outs = getTurnOutputs(body);
				if (last.includes("FIRST_USER_DELEGATE") && outs.length === 0) {
					sendCalls(
						res,
						[{ id: "c1", name: "session_create", args: { title: "第一路", task: "FIRST_WORKER" } }],
						`r_${seq}`,
					);
					return;
				}
				if (last.includes("FIRST_USER_DELEGATE")) {
					w1Id = JSON.parse(outs.find((o) => o.call_id === "c1")!.output).sessionId;
					sendText(res, "first-dispatched", `r_${seq}`);
					return;
				}
				if (last.includes("CHILD_SESSION_UPDATE") && last.includes(w1Id) && outs.length === 0) {
					sendCalls(
						res,
						[
							{ id: "c2", name: "session_create", args: { title: "后续路", task: "SECOND_WORKER" } },
							{ id: "s1", name: "session_send", args: { sessionId: w1Id, message: "FOLLOWUP_ON_W1" } },
						],
						`r_${seq}`,
					);
					return;
				}
				if (last.includes("CHILD_SESSION_UPDATE") && last.includes(w1Id)) {
					w2Id = JSON.parse(outs.find((o) => o.call_id === "c2")!.output).sessionId;
					sendText(res, "chained-done", `r_${seq}`);
					return;
				}
				sendText(res, "ok", `r_${seq}`);
				return;
			}
			sendText(res, "w-done", `r_${seq}`);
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
		const sec = coord.ensureSecretarySession({ id: "sec_b2" });

		// User message 1 dispatches Worker 1.
		const rUser1 = coord.sendUserMessage(sec.id, "FIRST_USER_DELEGATE");
		await runtime.waitForRun(sec.id, rUser1.runId);
		await waitFor(() => Boolean(w1Id) && runtime.getLatestRun(w1Id)?.status === "completed", "w1 done");
		const origMsgId = runtime.getSession(w1Id)!.originMessageId!;
		expect(origMsgId).toBeDefined();

		// Interleave an UNRELATED user chat before delivering W1's completion notice!
		const rChat = coord.sendUserMessage(sec.id, "UNRELATED_WEATHER_CHAT");
		await runtime.waitForRun(sec.id, rChat.runId);
		const unrelatedMsgId = runtime.getLastUserMessageId(sec.id, rChat.runId)!;
		expect(unrelatedMsgId).not.toBe(origMsgId);

		// Deliver notice -> Secretary dispatches W2 and follow-up on W1 from inside the notice turn!
		coord.deliverPending(sec.id);
		await waitFor(() => Boolean(w2Id), "w2 created from notice turn");
		await runtime.waitForSessionIdle(sec.id);

		const w2 = runtime.getSession(w2Id)!;
		const w1Runs = runtime.listRuns(w1Id);
		// MUST trace back to User Message 1 (origMsgId / rUser1.runId), NOT notice msg and NOT unrelated chat!
		expect(w2.originMessageId).toBe(origMsgId);
		expect(w2.originRunId).toBe(rUser1.runId);
		expect(w1Runs[1].originMessageId).toBe(origMsgId);
		expect(w1Runs[1].originRunId).toBe(rUser1.runId);
	});

	it("Bug 3: delivers both independent session_send(next_run) runs sharing one originMessageId and reports activeSameOriginRuns", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m5-b3-"), "b3.sqlite");
		const gateB = deferred();
		let bIn = false;
		let wAId = "";
		let wBId = "";
		const gw = await startGateway(async (body, res, seq) => {
			if (isSecretaryReq(body)) {
				const last = getUserTexts(body).at(-1) ?? "";
				const outs = getTurnOutputs(body);
				if (last.includes("DO_TWO_NEXT") && outs.length === 0) {
					sendCalls(
						res,
						[
							{ id: "ca", name: "session_create", args: { title: "主Worker", task: "FIRST_JOB" } },
							{ id: "cb", name: "session_create", args: { title: "并行Worker", task: "HOLD_B" } },
						],
						`r_${seq}`,
					);
					return;
				}
				if (last.includes("DO_TWO_NEXT") && outs.length === 2 && !outs.some((o) => o.call_id === "sa2")) {
					wAId = JSON.parse(outs.find((o) => o.call_id === "ca")!.output).sessionId;
					wBId = JSON.parse(outs.find((o) => o.call_id === "cb")!.output).sessionId;
					sendCalls(
						res,
						[
							{ id: "sa1", name: "session_send", args: { sessionId: wAId, message: "INDEP_1" } },
							{ id: "sa2", name: "session_send", args: { sessionId: wAId, message: "INDEP_2" } },
						],
						`r_${seq}`,
					);
					return;
				}
				sendText(res, "ok", `r_${seq}`);
				return;
			}
			const last = getUserTexts(body).at(-1) ?? "";
			if (last.includes("HOLD_B")) {
				bIn = true;
				await gateB.promise;
			}
			sendText(res, `res:${last}`, `r_${seq}`);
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
		const sec = coord.ensureSecretarySession({ id: "sec_b3" });

		const rUser = coord.sendUserMessage(sec.id, "DO_TWO_NEXT");
		await runtime.waitForRun(sec.id, rUser.runId);
		await waitFor(() => bIn && Boolean(wAId) && runtime.listRuns(wAId).length === 3, "wA 3 runs ready");
		await waitFor(() => runtime.listRuns(wAId).every((r) => r.status === "completed"), "all wA runs completed");

		const d = coord.deliverPending(sec.id);
		const wARunIds = runtime.listRuns(wAId).map((r) => r.id);
		// ALL 3 distinct same-origin runs on wA must be delivered while wB is still active!
		for (const rid of wARunIds) {
			expect(d.delivered.some((x) => x.childRunId === rid)).toBe(true);
		}
		const firstNotice = runtime.listRuns(sec.id).find((r) => r.promptText.includes(wARunIds[0]));
		expect(firstNotice?.promptText).toContain(`"activeSameOriginRuns"`);
		expect(firstNotice?.promptText).toContain(wBId);
		expect(firstNotice?.promptText).not.toContain(`"isLatest":true`);

		gateB.resolve();
		await runtime.waitForSessionIdle(wBId);
		const d2 = coord.deliverPending(sec.id);
		expect(d2.delivered.some((x) => x.childSessionId === wBId)).toBe(true);
		expect(coord.deliverPending(sec.id).delivered).toHaveLength(0);
	});

	it("Bug 4: cancels stale Secretary relay waiting_input when user answers or withdraws Worker Q directly, leaving unrelated Secretary ask intact", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m5-b4-"), "b4.sqlite");
		const gw = await startGateway(async (body, res, seq) => {
			if (isSecretaryReq(body)) {
				const last = getUserTexts(body).at(-1) ?? "";
				const outs = getTurnOutputs(body);
				if (last.includes("CHILD_SESSION_UPDATE") && last.includes("run.waiting_input") && outs.length === 0) {
					const jsonLine = last.split("\n").find((l) => l.startsWith("{"));
					const payload = jsonLine ? JSON.parse(jsonLine) : {};
					sendCalls(
						res,
						[
							{
								id: "relay_q",
								name: "ask_user",
								args: { question: "转问：选 A 还是 B？", relayForAskId: payload.askId },
							},
						],
						`r_${seq}`,
					);
					return;
				}
				if (last.includes("USER_OWN_ASK") && outs.length === 0) {
					sendCalls(
						res,
						[{ id: "own_q", name: "ask_user", args: { question: "秘书自己的独立问题" } }],
						`r_${seq}`,
					);
					return;
				}
				sendText(res, "sec-final", `r_${seq}`);
				return;
			}
			const last = getUserTexts(body).at(-1) ?? "";
			const outs = getTurnOutputs(body);
			if (last.includes("WORKER_ASK") && outs.length === 0) {
				sendCalls(res, [{ id: "wq", name: "ask_user", args: { question: "选 A 还是 B？" } }], `r_${seq}`);
				return;
			}
			sendText(res, "worker-after-answer", `r_${seq}`);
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
		const sec = coord.ensureSecretarySession({ id: "sec_b4" });
		const wQ = runtime.createSession({ id: "w_q4", title: "问询Q", role: "worker", parentSessionId: sec.id });
		const rwQ = runtime.submit(wQ.id, "WORKER_ASK");
		await waitFor(() => runtime.getRun(wQ.id, rwQ.runId)?.status === "waiting_input", "wQ waiting");

		// Deliver waiting_input -> Secretary enters waiting_input relay!
		const dWait = coord.deliverPending(sec.id);
		const relayRunId = dWait.delivered[0].parentRunId;
		await waitFor(() => runtime.getRun(sec.id, relayRunId)?.status === "waiting_input", "sec relay waiting");

		// User answers Worker Q directly -> Q finishes -> deliverPending cancels stale relay & delivers completed!
		const askQ = runtime.getPendingRequests(wQ.id, false)[0];
		expect(runtime.answer(wQ.id, askQ.id, "选 A").ok).toBe(true);
		await waitFor(() => runtime.getRun(wQ.id, rwQ.runId)?.status === "completed", "wQ completed");

		const dAfter = coord.deliverPending(sec.id);
		expect(runtime.getRun(sec.id, relayRunId)?.status).toBe("cancelled");
		expect(dAfter.delivered.some((x) => x.childRunId === rwQ.runId && x.eventType === "run.completed")).toBe(true);
		await runtime.waitForSessionIdle(sec.id);

		// Unrelated Secretary user-turn waiting_input MUST remain untouched!
		const rOwn = coord.sendUserMessage(sec.id, "USER_OWN_ASK");
		await waitFor(() => runtime.getRun(sec.id, rOwn.runId)?.status === "waiting_input", "sec own ask waiting");
		coord.deliverPending(sec.id);
		expect(runtime.getRun(sec.id, rOwn.runId)?.status).toBe("waiting_input");
		expect(runtime.getPendingRequests(sec.id, false)).toHaveLength(1);

		// Reopen keeps state clean and idempotent.
		await runtime.close();
		const rt2 = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 3,
			maxChildConcurrentRuns: 2,
		}).runtime;
		closers.push(() => rt2.close());
		expect(rt2.getRun(sec.id, rOwn.runId)?.status).toBe("waiting_input");
		const coord2 = new SecretaryCoordinator({
			runtime: rt2,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
			maxAutoRounds: 10,
		});
		coord2.ensureSecretarySession({ id: sec.id });
		expect(coord2.deliverPending(sec.id).delivered).toHaveLength(0);
		// Withdrawal variant: stopping Worker Q while Secretary is relaying Q's question also unblocks Secretary!
		const wQ2 = rt2.createSession({ id: "w_q5", title: "问询Q2", role: "worker", parentSessionId: sec.id });
		const rwQ2 = rt2.submit(wQ2.id, "WORKER_ASK");
		await waitFor(() => rt2.getRun(wQ2.id, rwQ2.runId)?.status === "waiting_input", "wQ2 waiting");
		// Answer secretary's own ask first so secretary can run wQ2's relay.
		const ownAsk = rt2.getPendingRequests(sec.id, false)[0];
		expect(rt2.answer(sec.id, ownAsk.id, "继续").ok).toBe(true);
		await waitFor(() => rt2.getRun(sec.id, rOwn.runId)?.status === "completed", "rOwn completed");
		const dWait2 = coord2.deliverPending(sec.id);
		const relay2Id = dWait2.delivered.find((x) => x.childSessionId === wQ2.id)!.parentRunId;
		await waitFor(() => rt2.getRun(sec.id, relay2Id)?.status === "waiting_input", "relay2 waiting");
		expect(rt2.stopRun(wQ2.id, rwQ2.runId).cancelled).toBe(true);
		const dWithdraw = coord2.deliverPending(sec.id);
		expect(rt2.getRun(sec.id, relay2Id)?.status).toBe("cancelled");
		expect(dWithdraw.delivered.some((x) => x.childRunId === rwQ2.runId && x.eventType === "run.cancelled")).toBe(
			true,
		);
	});

	it("preserves B-relay and unbound preference ask_user woken by A's notice, and rejects invalid/cross/approval relayForAskId", async () => {
		const outDir = makeTempDir("mini-buddy-m5-rel-out-");
		const dbPath = path.join(makeTempDir("mini-buddy-m5-rel-db-"), "rel.sqlite");
		let askBId = "";
		let askAprId = "";
		const invalidResults: Record<string, any> = {};
		let mode: "relay_b" | "unbound_pref" | "reject_invalid" | "long_relay_a" = "relay_b";
		let askAId = "";
		let seenAskSchemaHasRelay = false;

		const gw = await startGateway(async (body, res, seq) => {
			if (isSecretaryReq(body)) {
				const askTool = (body.tools ?? []).find((t: any) => t.name === "ask_user");
				if (askTool?.parameters?.properties?.relayForAskId) seenAskSchemaHasRelay = true;
				const last = getUserTexts(body).at(-1) ?? "";
				const outs = getTurnOutputs(body);
				if (last.includes("CHILD_SESSION_UPDATE") && last.includes("run.waiting_input") && outs.length === 0) {
					if (mode === "relay_b") {
						if (!last.includes('"childSessionId":"w_a"')) {
							sendText(res, "skip-b-notice", `r_${seq}`);
							return;
						}
						sendCalls(
							res,
							[{ id: "rb", name: "ask_user", args: { question: "转问B", relayForAskId: askBId } }],
							`r_${seq}`,
						);
						return;
					}
					if (mode === "unbound_pref") {
						sendCalls(
							res,
							[{ id: "up", name: "ask_user", args: { question: "偏好：简体还是繁体？" } }],
							`r_${seq}`,
						);
						return;
					}
					if (mode === "long_relay_a") {
						sendCalls(
							res,
							[
								{
									id: "la",
									name: "ask_user",
									args: { question: `长问题:${"甲".repeat(1600)}`, relayForAskId: askAId },
								},
							],
							`r_${seq}`,
						);
						return;
					}
				}
				if (last.includes("CHECK_INVALID") && outs.length === 0) {
					sendCalls(
						res,
						[{ id: "inv_miss", name: "ask_user", args: { question: "bad1", relayForAskId: "ask_nonexistent" } }],
						`r_${seq}`,
					);
					return;
				}
				if (
					last.includes("CHECK_INVALID") &&
					outs.some((o) => o.call_id === "inv_miss") &&
					!outs.some((o) => o.call_id === "inv_ws")
				) {
					invalidResults.miss = JSON.parse(JSON.stringify(outs.find((o) => o.call_id === "inv_miss")));
					sendCalls(
						res,
						[{ id: "inv_ws", name: "ask_user", args: { question: "bad2", relayForAskId: "   " } }],
						`r_${seq}`,
					);
					return;
				}
				if (
					last.includes("CHECK_INVALID") &&
					outs.some((o) => o.call_id === "inv_ws") &&
					!outs.some((o) => o.call_id === "inv_apr")
				) {
					invalidResults.ws = JSON.parse(JSON.stringify(outs.find((o) => o.call_id === "inv_ws")));
					sendCalls(
						res,
						[{ id: "inv_apr", name: "ask_user", args: { question: "bad3", relayForAskId: askAprId } }],
						`r_${seq}`,
					);
					return;
				}
				if (last.includes("CHECK_INVALID") && outs.some((o) => o.call_id === "inv_apr")) {
					invalidResults.apr = JSON.parse(JSON.stringify(outs.find((o) => o.call_id === "inv_apr")));
					sendText(res, "invalid-checked", `r_${seq}`);
					return;
				}
				sendText(res, "sec-ok", `r_${seq}`);
				return;
			}
			const last = getUserTexts(body).at(-1) ?? "";
			const outs = getTurnOutputs(body);
			if (last.includes("DO_ASK") && outs.length === 0) {
				sendCalls(res, [{ id: `q_${seq}`, name: "ask_user", args: { question: "请确认" } }], `r_${seq}`);
				return;
			}
			if (last.includes("DO_APR") && outs.length === 0) {
				sendCalls(
					res,
					[{ id: `fw_${seq}`, name: "file_write", args: { path: "x.md", content: "no-write" } }],
					`r_${seq}`,
				);
				return;
			}
			sendText(res, "worker-done", `r_${seq}`);
		});

		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 4,
			maxChildConcurrentRuns: 3,
		});
		closers.push(() => runtime.close());
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_rel" });
		const otherSec = coord.ensureSecretarySession({ id: "sec_other" });
		const wOther = runtime.createSession({ id: "w_other", role: "worker", parentSessionId: otherSec.id });
		const rOther = runtime.submit(wOther.id, "DO_ASK");
		await waitFor(() => runtime.getRun(wOther.id, rOther.runId)?.status === "waiting_input", "other ask");
		const crossAskId = runtime.getPendingRequests(wOther.id, false)[0].id;

		// Case 1: A wakes Secretary -> Secretary relays B -> user answers A directly -> B's relay MUST stay waiting_input!
		const wA = runtime.createSession({ id: "w_a", title: "甲", role: "worker", parentSessionId: sec.id });
		const wB = runtime.createSession({ id: "w_b", title: "乙", role: "worker", parentSessionId: sec.id });
		const rA = runtime.submit(wA.id, "DO_ASK");
		const rB = runtime.submit(wB.id, "DO_ASK");
		await waitFor(
			() =>
				runtime.getRun(wA.id, rA.runId)?.status === "waiting_input" &&
				runtime.getRun(wB.id, rB.runId)?.status === "waiting_input",
			"A and B waiting",
		);
		askAId = runtime.getPendingRequests(wA.id, false)[0].id;
		askBId = runtime.getPendingRequests(wB.id, false)[0].id;
		mode = "relay_b";
		const d1 = coord.deliverPending(sec.id);
		const secRunBRelay = d1.delivered.find((x) => x.childSessionId === wA.id)!.parentRunId;
		await waitFor(() => runtime.getRun(sec.id, secRunBRelay)?.status === "waiting_input", "sec relaying B");
		expect(seenAskSchemaHasRelay).toBe(true);

		// Answer A directly -> B's relay MUST stay alive and answerable!
		expect(runtime.answer(wA.id, askAId, "A答案").ok).toBe(true);
		await waitFor(() => runtime.getRun(wA.id, rA.runId)?.status === "completed", "A completed");
		coord.deliverPending(sec.id);
		expect(runtime.getRun(sec.id, secRunBRelay)?.status).toBe("waiting_input");
		expect(runtime.getPendingRequests(sec.id, false)).toHaveLength(1);
		// Answering B directly THEN unblocks B's relay!
		expect(runtime.answer(wB.id, askBId, "B答案").ok).toBe(true);
		await waitFor(() => runtime.getRun(wB.id, rB.runId)?.status === "completed", "B completed");
		coord.deliverPending(sec.id);
		expect(runtime.getRun(sec.id, secRunBRelay)?.status).toBe("cancelled");
		await runtime.waitForSessionIdle(sec.id);

		// Case 2: A2 wakes Secretary -> Secretary asks UNBOUND preference -> user answers A2 -> preference MUST stay waiting_input!
		const rA2 = runtime.submit(wA.id, "DO_ASK");
		await waitFor(() => runtime.getRun(wA.id, rA2.runId)?.status === "waiting_input", "A2 waiting");
		const askA2Id = runtime.getPendingRequests(wA.id, false)[0].id;
		mode = "unbound_pref";
		const d2 = coord.deliverPending(sec.id);
		const secRunPref = d2.delivered.find((x) => x.childRunId === rA2.runId)!.parentRunId;
		await waitFor(() => runtime.getRun(sec.id, secRunPref)?.status === "waiting_input", "sec pref waiting");
		expect(runtime.answer(wA.id, askA2Id, "A2答案").ok).toBe(true);
		await waitFor(() => runtime.getRun(wA.id, rA2.runId)?.status === "completed", "A2 completed");
		coord.deliverPending(sec.id);
		expect(runtime.getRun(sec.id, secRunPref)?.status).toBe("waiting_input");
		const prefAsk = runtime.getPendingRequests(sec.id, false)[0];
		expect(runtime.answer(sec.id, prefAsk.id, "简体").ok).toBe(true);
		await waitFor(() => runtime.getRun(sec.id, secRunPref)?.status === "completed", "pref answered");
		await runtime.waitForSessionIdle(sec.id);

		// Case 3: Negative validation (missing, whitespace, approval, cross-owner) never silently binds!
		const wApr = runtime.createSession({
			id: "w_apr_rel",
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
		const rApr = runtime.submit(wApr.id, "DO_APR");
		await waitFor(() => runtime.getRun(wApr.id, rApr.runId)?.status === "waiting_approval", "approval waiting");
		askAprId = runtime.getPendingRequests(wApr.id, false)[0].id;
		mode = "reject_invalid";
		const rInv = coord.sendUserMessage(sec.id, "CHECK_INVALID");
		await runtime.waitForRun(sec.id, rInv.runId);
		expect(runtime.getRun(sec.id, rInv.runId)?.status).toBe("completed");
		expect(invalidResults.miss.output).toMatch(/does not belong|not found|owned/i);
		expect(invalidResults.ws.output).toMatch(/non-empty/i);
		expect(invalidResults.apr.output).toMatch(/approval/i);
		expect(runtime.getPendingRequests(sec.id, false)).toHaveLength(0);
		expect(fs.existsSync(path.join(outDir, "x.md"))).toBe(false);
		// Cross-owner check via verifyPermission directly:
		const secTools = (await import("../src/secretary/index.ts")).createSecretaryTools({
			runtime,
			secretarySessionId: sec.id,
			workerSystemPrompt: "w",
			createWorkerBinding: () => ({ tools: [] }),
		});
		const askSpec = secTools.find((t) => t.tool.name === "ask_user")!;
		expect(await askSpec.verifyPermission?.({ question: "x", relayForAskId: crossAskId })).not.toBe(true);
		expect(await askSpec.verifyPermission?.({ question: "x", relayForAskId: askA2Id })).not.toBe(true);

		// Case 4: Boundary — >1500 char question preserves relayForAskId in argsSummary and still unblocks cleanly!
		const rA3 = runtime.submit(wA.id, "DO_ASK");
		await waitFor(() => runtime.getRun(wA.id, rA3.runId)?.status === "waiting_input", "A3 waiting");
		askAId = runtime.getPendingRequests(wA.id, false)[0].id;
		mode = "long_relay_a";
		const d3 = coord.deliverPending(sec.id);
		const secRunLong = d3.delivered.find((x) => x.childRunId === rA3.runId)!.parentRunId;
		await waitFor(() => runtime.getRun(sec.id, secRunLong)?.status === "waiting_input", "long relay waiting");
		expect((runtime.getPendingRequests(sec.id, false)[0].argsSummary as any)?.relayForAskId).toBe(askAId);
		expect(runtime.answer(wA.id, askAId, "A3答案").ok).toBe(true);
		await waitFor(() => runtime.getRun(wA.id, rA3.runId)?.status === "completed", "A3 completed");
		coord.deliverPending(sec.id);
		expect(runtime.getRun(sec.id, secRunLong)?.status).toBe("cancelled");
	});
});
