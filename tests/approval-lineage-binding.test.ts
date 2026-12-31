import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	type Model,
} from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import type { StreamFn } from "../src/engine/index.ts";
import { APPROVAL_LINEAGE_INVALIDATED_CODE, openRuntime, type Runtime } from "../src/runtime/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";
import { createFileWriteTool, describeFileWriteApproval } from "../src/tools/index.ts";
import { waitFor } from "./helpers/wait.ts";

function makeTempDir(prefix = "mb-alb-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function fakeModel(): Model<any> {
	return {
		id: "mock-model",
		name: "mock-model",
		api: "openai-completions",
		provider: "mock",
		baseUrl: "http://127.0.0.1:1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
		maxTokens: 2_048,
	};
}

function asst(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 100,
			output: 40,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 140,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function makeStream(fn: (idx: number, ctx: Context) => AssistantMessage | Promise<AssistantMessage>): StreamFn {
	let idx = 0;
	return (_model, ctx) => {
		const s = createAssistantMessageEventStream();
		void (async () => {
			const msg = await fn(idx++, ctx);
			s.push({ type: "done", reason: (msg.stopReason as any) || "stop", message: msg });
			s.end(msg);
		})();
		return s;
	};
}

function allContextText(ctx: Context): string {
	return ctx.messages
		.map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
		.join("\n");
}

function lastUserText(ctx: Context): string {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i]!;
		if (m.role !== "user") continue;
		return typeof m.content === "string"
			? m.content
			: m.content
					.filter((b: any) => b.type === "text")
					.map((b: any) => b.text)
					.join("");
	}
	return "";
}

function parseToolJson(ctx: Context, callId: string): any {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i] as any;
		if (m.role === "toolResult" && m.toolCallId === callId) {
			return JSON.parse(m.content[0].text);
		}
	}
	return undefined;
}

function makeCountedWriteSpec(writeDir: string, counter: { count: number }) {
	const real = createFileWriteTool({ allowedWriteRoots: [writeDir] });
	return {
		tool: {
			...real,
			execute: async (id: string, args: any, signal?: AbortSignal, onUpdate?: any) => {
				counter.count++;
				return real.execute(id, args, signal, onUpdate);
			},
		},
		replay: "never" as const,
		requiresApproval: true,
		describeApproval: describeFileWriteApproval,
	};
}

describe("approval-lineage binding", () => {
	it("revokes pending approval immediately when upstream is superseded, blocks stale write, allows fresh revision, and preserves unaffected parallel/queued work", async () => {
		const dir = makeTempDir();
		const outDir = path.join(dir, "out");
		fs.mkdirSync(outDir, { recursive: true });
		const writeCounter = { count: 0 };
		const writeSpec = makeCountedWriteSpec(outDir, writeCounter);

		let wFId = "";
		let wFRun1 = "";
		let wFRun2 = "";
		let wBId = "";
		let wBRun1 = "";
		let wBRun2 = "";
		let wUId = "";
		let wURun = "";
		let wDenyId = "";
		let wDenyRun = "";
		let secReadB1: any;
		const secNotices: string[] = [];

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "alb.db"),
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
		});
		onTestFinished(() => runtime.close());

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false, writableRootLabels: ["out"] },
			secretaryBinding: {
				streamFn: makeStream((_idx, ctx) => {
					const last = lastUserText(ctx);
					if (last.includes("CHILD_SESSION_UPDATE")) secNotices.push(last);

					if (last.includes("START_F1_U_DENY") && !parseToolJson(ctx, "cf1")) {
						return asst(
							[
								{
									type: "toolCall",
									id: "cf1",
									name: "session_create",
									arguments: { title: "F", task: "DO_F1" },
								},
								{
									type: "toolCall",
									id: "cu1",
									name: "session_create",
									arguments: { title: "U", task: "DO_U1" },
								},
								{
									type: "toolCall",
									id: "cd1",
									name: "session_create",
									arguments: { title: "D", task: "DO_DENY" },
								},
							],
							"toolUse",
						);
					}
					if (last.includes("START_F1_U_DENY")) {
						wFId = parseToolJson(ctx, "cf1").sessionId;
						wFRun1 = parseToolJson(ctx, "cf1").runId;
						wUId = parseToolJson(ctx, "cu1").sessionId;
						wURun = parseToolJson(ctx, "cu1").runId;
						wDenyId = parseToolJson(ctx, "cd1").sessionId;
						wDenyRun = parseToolJson(ctx, "cd1").runId;
						return asst([{ type: "text", text: "dispatched F1, U1, D1" }]);
					}
					if (last.includes("START_B1") && !parseToolJson(ctx, "cb1")) {
						return asst(
							[
								{
									type: "toolCall",
									id: "cb1",
									name: "session_create",
									arguments: {
										title: "B",
										task: "DO_B1",
										dependsOn: [{ sessionId: wFId, runId: wFRun1 }],
									},
								},
							],
							"toolUse",
						);
					}
					if (last.includes("START_B1")) {
						wBId = parseToolJson(ctx, "cb1").sessionId;
						wBRun1 = parseToolJson(ctx, "cb1").runId;
						return asst([{ type: "text", text: "dispatched B1" }]);
					}
					if (last.includes("SUPERSEDE_F2") && !parseToolJson(ctx, "cf2")) {
						return asst(
							[
								{
									type: "toolCall",
									id: "cf2",
									name: "session_send",
									arguments: {
										sessionId: wFId,
										message: "DO_F2",
										supersedes: [{ sessionId: wFId, runId: wFRun1 }],
									},
								},
							],
							"toolUse",
						);
					}
					if (last.includes("SUPERSEDE_F2")) {
						wFRun2 = parseToolJson(ctx, "cf2").runId;
						return asst([{ type: "text", text: "dispatched F2" }]);
					}
					if (last.includes("READ_B1") && !parseToolJson(ctx, "rb1")) {
						return asst(
							[
								{
									type: "toolCall",
									id: "rb1",
									name: "session_read",
									arguments: { sessionId: wBId, runId: wBRun1 },
								},
							],
							"toolUse",
						);
					}
					if (last.includes("READ_B1")) {
						secReadB1 = parseToolJson(ctx, "rb1");
						return asst([{ type: "text", text: "inspected B1" }]);
					}
					if (last.includes("REVISE_B2") && !parseToolJson(ctx, "cb2")) {
						return asst(
							[
								{
									type: "toolCall",
									id: "cb2",
									name: "session_send",
									arguments: {
										sessionId: wBId,
										message: "DO_B2",
										dependsOn: [{ sessionId: wFId, runId: wFRun2 }],
										supersedes: [{ sessionId: wBId, runId: wBRun1 }],
									},
								},
							],
							"toolUse",
						);
					}
					if (last.includes("REVISE_B2")) {
						const res = parseToolJson(ctx, "cb2");
						expect(res.ok).toBe(true);
						wBRun2 = res.runId;
						return asst([{ type: "text", text: "dispatched B2" }]);
					}
					return asst([{ type: "text", text: "ok" }]);
				}),
			},
			createWorkerBinding: () => ({
				tools: [writeSpec],
				streamFn: makeStream((_idx, ctx) => {
					const all = allContextText(ctx);
					const hasResult = ctx.messages.some((m: any) => m.role === "toolResult");
					if (all.includes("DO_F2")) return asst([{ type: "text", text: "FIN_V2=200" }]);
					if (all.includes("DO_F1")) return asst([{ type: "text", text: "FIN_V1=100" }]);
					if (all.includes("DO_U1") && !hasResult) {
						return asst(
							[
								{
									type: "toolCall",
									id: "wu1",
									name: "file_write",
									arguments: { path: "unrelated.md", content: "UNRELATED_OK\n" },
								},
							],
							"toolUse",
						);
					}
					if (all.includes("DO_DENY") && !hasResult) {
						return asst(
							[
								{
									type: "toolCall",
									id: "wd1",
									name: "file_write",
									arguments: { path: "denied.md", content: "SHOULD_NOT_EXIST\n" },
								},
							],
							"toolUse",
						);
					}
					if (
						all.includes("DO_B2") &&
						!ctx.messages.some((m: any) => m.role === "toolResult" && m.toolCallId === "wb2")
					) {
						return asst(
							[
								{
									type: "toolCall",
									id: "wb2",
									name: "file_write",
									arguments: { path: "brief-v2.md", content: "FRESH_BRIEF FIN_V2=200\n" },
								},
							],
							"toolUse",
						);
					}
					if (all.includes("DO_B1") && !hasResult) {
						return asst(
							[
								{
									type: "toolCall",
									id: "wb1",
									name: "file_write",
									arguments: { path: "brief-v1.md", content: "STALE_BRIEF FIN_V1=100\n" },
								},
							],
							"toolUse",
						);
					}
					if (all.includes("DO_INDEP")) {
						return asst([{ type: "text", text: "INDEP_OK" }]);
					}
					return asst([{ type: "text", text: "done" }]);
				}),
			}),
		});
		onTestFinished(() => coord.stop());
		coord.start();

		const sec = coord.ensureSecretarySession({ id: "sec_alb" });
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "START_F1_U_DENY").runId);
		await waitFor(
			() =>
				runtime.getRun(wFId, wFRun1)?.status === "completed" &&
				runtime.getRun(wUId, wURun)?.status === "waiting_approval" &&
				runtime.getRun(wDenyId, wDenyRun)?.status === "waiting_approval",
			"F1 completed, U1 & D1 waiting approval",
		);
		const aprU = runtime.getPendingRequests(wUId, false)[0]!;
		const aprD = runtime.getPendingRequests(wDenyId, false)[0]!;

		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "START_B1").runId);
		await waitFor(() => runtime.getRun(wBId, wBRun1)?.status === "waiting_approval", "B1 waiting approval");
		const aprB1 = runtime.getPendingRequests(wBId, false)[0]!;

		// Queue an unrelated independent task on the SAME Worker wBId behind B1.
		const indepQueued = runtime.submit(wBId, "DO_INDEP", { inputKind: "user" });
		expect(indepQueued.status).toBe("queued");

		// Supersede F1 -> F2 while B1 is waiting_approval.
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "SUPERSEDE_F2").runId);
		await waitFor(() => runtime.getRun(wFId, wFRun2)?.status === "completed", "F2 completed");

		// B1's stale approval is immediately revoked, B1 unblocks to failed/blocked/deliverable=false,
		// and no stale file was written.
		expect(runtime.getPendingRequests(wBId, false)).toHaveLength(0);
		const b1ReqAfter = runtime.getPendingRequests(wBId, true).find((p) => p.id === aprB1.id)!;
		expect(b1ReqAfter.status).toBe("revoked");
		expect(b1ReqAfter.decisionNote).toContain(APPROVAL_LINEAGE_INVALIDATED_CODE);

		const b1RunAfter = runtime.getRun(wBId, wBRun1)!;
		expect(b1RunAfter.status).toBe("failed");
		expect(b1RunAfter.outcome).toBe("blocked");
		expect(b1RunAfter.executionFacts?.deliverable).toBe(false);
		expect(runtime.getRunLineage(wBId, wBRun1)?.freshness).toBe("stale");

		// Attempting to approve the revoked stale request fails cleanly and writes nothing.
		const lateApprove = runtime.decideApproval(wBId, aprB1.id, { approved: true, note: "late" });
		expect(lateApprove.ok).toBe(false);
		expect(lateApprove.status).toBe("revoked");
		expect(fs.existsSync(path.join(outDir, "brief-v1.md"))).toBe(false);
		expect(writeCounter.count).toBe(0);

		// Independent queued task on the SAME Worker automatically advanced and completed!
		await waitFor(() => runtime.getRun(wBId, indepQueued.runId)?.status === "completed", "indep on same worker");
		expect(runtime.getRun(wBId, indepQueued.runId)?.resultText).toBe("INDEP_OK");
		expect(runtime.getRunLineage(wBId, indepQueued.runId)?.freshness).toBe("fresh");

		// Unrelated Worker U1 approval still works and writes cleanly once; D1 denial still works!
		expect(runtime.getPendingRequests(wUId, false)).toHaveLength(1);
		expect(runtime.decideApproval(wUId, aprU.id, { approved: true }).ok).toBe(true);
		expect(runtime.decideApproval(wDenyId, aprD.id, { approved: false, note: "no" }).ok).toBe(true);
		await waitFor(
			() =>
				runtime.getRun(wUId, wURun)?.status === "completed" &&
				runtime.getRun(wDenyId, wDenyRun)?.status === "completed",
			"U1 & D1 settled",
		);
		expect(fs.readFileSync(path.join(outDir, "unrelated.md"), "utf8")).toBe("UNRELATED_OK\n");
		expect(fs.existsSync(path.join(outDir, "denied.md"))).toBe(false);
		expect(writeCounter.count).toBe(1);

		// Secretary reads B1 and sees honest revoked/invalidated status.
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "READ_B1").runId);
		expect(secReadB1?.approvalOutcomes?.[0]?.status).toBe("revoked");
		expect(secReadB1?.approvalOutcomes?.[0]?.resultCode).toBe(APPROVAL_LINEAGE_INVALIDATED_CODE);
		expect(secNotices.some((n) => n.includes(APPROVAL_LINEAGE_INVALIDATED_CODE))).toBe(true);

		// Revise B1 -> B2 using fresh F2 and approve new write once.
		await runtime.waitForRun(sec.id, coord.sendUserMessage(sec.id, "REVISE_B2").runId);
		await waitFor(() => runtime.getRun(wBId, wBRun2)?.status === "waiting_approval", "B2 waiting approval");
		const aprB2 = runtime.getPendingRequests(wBId, false)[0]!;
		expect(runtime.decideApproval(wBId, aprB2.id, { approved: true }).ok).toBe(true);
		await waitFor(() => runtime.getRun(wBId, wBRun2)?.status === "completed", "B2 completed");
		expect(fs.readFileSync(path.join(outDir, "brief-v2.md"), "utf8")).toBe("FRESH_BRIEF FIN_V2=200\n");
		expect(fs.existsSync(path.join(outDir, "brief-v1.md"))).toBe(false);
		expect(writeCounter.count).toBe(2); // 1 unrelated + 1 fresh B2
	});

	it("blocks approved-but-not-yet-executed requests across upstream supersede and restart, and handles indirect G1->F1->B chains", async () => {
		const dir = makeTempDir();
		const outDir = path.join(dir, "out");
		fs.mkdirSync(outDir, { recursive: true });
		const dbPath = path.join(dir, "restart.db");
		const writeCounter = { count: 0 };

		const makeWorkerStream = () =>
			makeStream((_idx, ctx) => {
				const all = allContextText(ctx);
				if (all.includes("DO_G1")) return asst([{ type: "text", text: "G1" }]);
				if (all.includes("DO_G2")) return asst([{ type: "text", text: "G2" }]);
				if (all.includes("DO_F1")) return asst([{ type: "text", text: "F1" }]);
				if (all.includes("DO_B_READY") && !ctx.messages.some((m: any) => m.role === "toolResult")) {
					return asst(
						[
							{
								type: "toolCall",
								id: "w_ready",
								name: "file_write",
								arguments: { path: "ready-stale.md", content: "READY_STALE\n" },
							},
						],
						"toolUse",
					);
				}
				if (all.includes("DO_B_INDIRECT") && !ctx.messages.some((m: any) => m.role === "toolResult")) {
					return asst(
						[
							{
								type: "toolCall",
								id: "w_ind",
								name: "file_write",
								arguments: { path: "indirect-stale.md", content: "INDIRECT_STALE\n" },
							},
						],
						"toolUse",
					);
				}
				return asst([{ type: "text", text: "done" }]);
			});

		let rt: Runtime = openRuntime({ dbPath, defaultModel: fakeModel(), maxConcurrentRuns: 4 }).runtime;
		const writeSpec = makeCountedWriteSpec(outDir, writeCounter);
		const sG = rt.createSession({ id: "s_g", role: "worker", streamFn: makeWorkerStream() });
		const sF = rt.createSession({ id: "s_f", role: "worker", streamFn: makeWorkerStream() });
		const sB1 = rt.createSession({ id: "s_b1", role: "worker", tools: [writeSpec], streamFn: makeWorkerStream() });
		const sB2 = rt.createSession({ id: "s_b2", role: "worker", tools: [writeSpec], streamFn: makeWorkerStream() });

		const rG1 = await rt.waitForRun(sG.id, rt.submit(sG.id, "DO_G1").runId);
		const rF1 = await rt.waitForRun(
			sF.id,
			rt.submit(sF.id, "DO_F1", { dependsOn: [{ sessionId: sG.id, runId: rG1!.id }] }).runId,
		);
		const rB1Id = rt.submit(sB1.id, "DO_B_READY", { dependsOn: [{ sessionId: sF.id, runId: rF1!.id }] }).runId;
		const rB2Id = rt.submit(sB2.id, "DO_B_INDIRECT", { dependsOn: [{ sessionId: sF.id, runId: rF1!.id }] }).runId;
		await waitFor(
			() =>
				rt.getRun(sB1.id, rB1Id)?.status === "waiting_approval" &&
				rt.getRun(sB2.id, rB2Id)?.status === "waiting_approval",
			"both B1 and B2 waiting_approval",
		);

		// Approve B1 WITHOUT waking it yet (status='approved', consumed_at=NULL, run='ready').
		const aprB1 = rt.getPendingRequests(sB1.id, false)[0]!;
		const approveNoWake = rt.decideApproval(sB1.id, aprB1.id, { approved: true }, { wake: false });
		expect(approveNoWake.ok).toBe(true);
		expect(approveNoWake.runStatus).toBe("ready");

		// Supersede G1 -> G2 (indirect ancestor of BOTH B1 and B2!).
		const rG2 = await rt.waitForRun(
			sG.id,
			rt.submit(sG.id, "DO_G2", { supersedes: [{ sessionId: sG.id, runId: rG1!.id }] }).runId,
		);
		expect(rG2?.status).toBe("completed");

		// Both B1 (already approved, not yet executed) and B2 (still pending) are revoked & blocked!
		expect(rt.getPendingRequests(sB1.id, true).find((p) => p.id === aprB1.id)?.status).toBe("revoked");
		expect(rt.getRun(sB1.id, rB1Id)?.status).toBe("failed");
		expect(rt.getRun(sB1.id, rB1Id)?.outcome).toBe("blocked");
		expect(rt.getRun(sB1.id, rB1Id)?.executionFacts?.deliverable).toBe(false);

		expect(rt.getPendingRequests(sB2.id, false)).toHaveLength(0);
		expect(rt.getRun(sB2.id, rB2Id)?.status).toBe("failed");
		expect(rt.getRun(sB2.id, rB2Id)?.outcome).toBe("blocked");

		// Close and reopen: recover() + startPending() must still write ZERO files.
		await rt.close();
		rt = openRuntime({ dbPath, defaultModel: fakeModel(), maxConcurrentRuns: 4 }).runtime;
		onTestFinished(() => rt.close());
		rt.configureSession(sB1.id, { tools: [writeSpec], streamFn: makeWorkerStream() });
		rt.configureSession(sB2.id, { tools: [writeSpec], streamFn: makeWorkerStream() });
		rt.startPending();
		expect(fs.existsSync(path.join(outDir, "ready-stale.md"))).toBe(false);
		expect(fs.existsSync(path.join(outDir, "indirect-stale.md"))).toBe(false);
		expect(writeCounter.count).toBe(0);
	});

	it("preserves already-executed side effects and interrupted NEVER-replay intents when upstream is superseded, and blocks stale approvals injected before reopen", async () => {
		const dir = makeTempDir();
		const outDir = path.join(dir, "out");
		fs.mkdirSync(outDir, { recursive: true });
		const dbPath = path.join(dir, "effects.db");
		const writeCounter = { count: 0 };
		const writeSpec = makeCountedWriteSpec(outDir, writeCounter);

		let rt = openRuntime({ dbPath, defaultModel: fakeModel(), maxConcurrentRuns: 4 }).runtime;
		const sF = rt.createSession({
			id: "s_f",
			role: "worker",
			streamFn: makeStream(() => asst([{ type: "text", text: "F" }])),
		});
		const sB = rt.createSession({
			id: "s_b",
			role: "worker",
			tools: [writeSpec],
			streamFn: makeStream((_idx, ctx) => {
				const trs = ctx.messages.filter((m: any) => m.role === "toolResult");
				if (trs.length === 0) {
					return asst(
						[
							{
								type: "toolCall",
								id: "wp1",
								name: "file_write",
								arguments: { path: "part1.md", content: "COMMITTED_PART1\n" },
							},
						],
						"toolUse",
					);
				}
				if (trs.length === 1) {
					return asst(
						[
							{
								type: "toolCall",
								id: "wp2",
								name: "file_write",
								arguments: { path: "part2.md", content: "PENDING_PART2\n" },
							},
						],
						"toolUse",
					);
				}
				return asst([{ type: "text", text: "all done" }]);
			}),
		});

		const rF1 = await rt.waitForRun(sF.id, rt.submit(sF.id, "F1").runId);
		const rBId = rt.submit(sB.id, "DO_TWO_WRITES", { dependsOn: [{ sessionId: sF.id, runId: rF1!.id }] }).runId;
		await waitFor(() => rt.getRun(sB.id, rBId)?.status === "waiting_approval", "part1 waiting");
		const apr1 = rt.getPendingRequests(sB.id, false)[0]!;
		expect(rt.decideApproval(sB.id, apr1.id, { approved: true }).ok).toBe(true);
		// part1 commits, then B pauses waiting_approval for part2.
		await waitFor(() => rt.getPendingRequests(sB.id, false).length === 1, "part2 waiting");
		const apr2 = rt.getPendingRequests(sB.id, false)[0]!;
		expect(fs.readFileSync(path.join(outDir, "part1.md"), "utf8")).toBe("COMMITTED_PART1\n");

		// Supersede F1 -> F2: part2 must be revoked & never written, while part1 facts remain untouched!
		await rt.waitForRun(sF.id, rt.submit(sF.id, "F2", { supersedes: [{ sessionId: sF.id, runId: rF1!.id }] }).runId);
		expect(rt.getPendingRequests(sB.id, true).find((p) => p.id === apr2.id)?.status).toBe("revoked");
		expect(fs.existsSync(path.join(outDir, "part2.md"))).toBe(false);
		expect(fs.readFileSync(path.join(outDir, "part1.md"), "utf8")).toBe("COMMITTED_PART1\n");
		const bLineage = rt.getRunLineage(sB.id, rBId)!;
		expect(bLineage.freshness).toBe("stale");
		expect(
			bLineage.sideEffects.some((s) => s.toolCallId === "wp1" && s.path === "part1.md" && s.status === "completed"),
		).toBe(true);
		expect(rt.getDeliveredArtifacts(sB.id, rBId).some((a) => a.path === "part1.md")).toBe(true);
		expect(writeCounter.count).toBe(1);

		// Also verify: if an already-written `intent` (replay='never') exists alongside an unconsumed
		// approved stale request in SQLite, reopen marks the intent UNKNOWN without rolling back or re-authorizing,
		// while still revoking an unstarted stale approval via recover().
		const sC = rt.createSession({
			id: "s_c",
			role: "worker",
			tools: [writeSpec],
			streamFn: makeStream(() => asst([{ type: "text", text: "c" }])),
		});
		const rCId = rt.submit(sC.id, "C_STALE", { dependsOn: [{ sessionId: sF.id, runId: rF1!.id }] }).runId;
		await rt.close();

		const rawDb = new DatabaseSync(dbPath);
		rawDb.prepare("UPDATE runs SET status = 'ready', epoch = 1 WHERE id = ?").run(rCId);
		rawDb
			.prepare(
				`INSERT INTO pending_requests (id, session_id, run_id, epoch, kind, status, prompt, tool_call_id, tool_name, args_hash, created_at, resolved_at)
				 VALUES ('apr_db_race', ?, ?, 1, 'approval', 'approved', 'write race.md', 'wc_race', 'file_write', 'h1', 1, 2)`,
			)
			.run(sC.id, rCId);
		rawDb.close();

		rt = openRuntime({ dbPath, defaultModel: fakeModel(), maxConcurrentRuns: 4 }).runtime;
		onTestFinished(() => rt.close());
		expect(rt.getPendingRequests(sC.id, true).find((p) => p.id === "apr_db_race")?.status).toBe("revoked");
		expect(rt.getRun(sC.id, rCId)?.status).toBe("failed");
		expect(rt.getRun(sC.id, rCId)?.outcome).toBe("blocked");
		expect(fs.existsSync(path.join(outDir, "race.md"))).toBe(false);
		expect(writeCounter.count).toBe(1);

		// Now verify an already-committed `intent` on a stale interrupted run becomes UNKNOWN_EFFECT (never revoked/replayed).
		await rt.close();
		const rawDb2 = new DatabaseSync(dbPath);
		rawDb2
			.prepare(
				`INSERT INTO runs (id, session_id, epoch, status, prompt_text, max_turns, max_tool_calls, turns_used, tool_calls_used, provider_requests_used, cancel_requested, input_kind, created_at, updated_at)
				 VALUES ('run_intent_stale', ?, 1, 'running', 'intent test', 4, 4, 1, 1, 1, 0, 'user', 1, 1)`,
			)
			.run(sC.id);
		rawDb2
			.prepare(
				`INSERT INTO run_edges (from_run_id, from_session_id, to_run_id, to_session_id, kind, created_at)
				 VALUES ('run_intent_stale', ?, ?, ?, 'depends_on', 1)`,
			)
			.run(sC.id, rF1!.id, sF.id);
		rawDb2
			.prepare(
				`INSERT INTO pending_requests (id, session_id, run_id, epoch, kind, status, prompt, tool_call_id, tool_name, args_hash, created_at, resolved_at, consumed_at)
				 VALUES ('apr_intent_stale', ?, 'run_intent_stale', 1, 'approval', 'approved', 'write intent.md', 'wc_int', 'file_write', 'h2', 1, 2, 3)`,
			)
			.run(sC.id);
		rawDb2
			.prepare(
				`INSERT INTO tool_executions (id, session_id, run_id, tool_call_id, tool_name, args_hash, replay_policy, status, attempt, is_error, approval_id, retry_allowed, created_at, updated_at)
				 VALUES ('tex_intent_stale', ?, 'run_intent_stale', 'wc_int', 'file_write', 'h2', 'never', 'intent', 1, 0, 'apr_intent_stale', 0, 1, 1)`,
			)
			.run(sC.id);
		rawDb2.close();

		const reopened = openRuntime({ dbPath, defaultModel: fakeModel(), maxConcurrentRuns: 4 });
		onTestFinished(() => reopened.runtime.close());
		expect(reopened.recovery.unknownToolExecutions).toBe(1);
		expect(reopened.runtime.getRun(sC.id, "run_intent_stale")?.status).toBe("interrupted");
		expect(reopened.runtime.getToolExecutions(sC.id, "run_intent_stale")[0]?.status).toBe("unknown");
		expect(reopened.runtime.getPendingRequests(sC.id, true).find((p) => p.id === "apr_intent_stale")?.status).toBe(
			"approved",
		);
	});
});
