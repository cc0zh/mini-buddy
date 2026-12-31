import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	type Model,
} from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { openRuntime, PLAN_UPDATE_TOOL_NAME, type Runtime, wouldCreateEdgeCycle } from "../src/runtime/index.ts";
import { SecretaryCoordinator } from "../src/secretary/index.ts";
import { createFileReadTool, createFileWriteTool, describeFileWriteApproval } from "../src/tools/index.ts";
import { responsesGateway } from "./helpers/gateway.ts";
import { getTurnOutputs, getUserTexts, isSecretaryReq } from "./helpers/requests.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { sendCalls, sendText } from "./helpers/responses.ts";
import { waitFor } from "./helpers/wait.ts";

function fakeModel(contextWindow = 128_000, maxTokens = 4_096): Model<"openai-completions"> {
	return {
		id: "fake-ad-model",
		name: "fake-ad-model",
		api: "openai-completions",
		provider: "fake",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
	};
}

function asst(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "toolUse",
	ts = 1804000000000,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "fake",
		model: "fake-ad-model",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: ts,
	};
}

function makeStream(fn: (idx: number, ctx: Context) => AssistantMessage, captured?: Context[]) {
	let idx = 0;
	return (_model: Model<any>, ctx: Context) => {
		captured?.push(ctx);
		const i = idx++;
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const msg = fn(i, ctx);
			stream.push({ type: "done", reason: msg.stopReason as never, message: msg });
		});
		return stream;
	};
}

function parseJsonToolOutput(ctx: Context, callId: string): Record<string, any> | undefined {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i]!;
		if (m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === callId) {
			const text = Array.isArray(m.content) && m.content[0]?.type === "text" ? m.content[0].text : "";
			try {
				return JSON.parse(text) as Record<string, any>;
			} catch {
				return undefined;
			}
		}
	}
	return undefined;
}

const startGateway = responsesGateway({
	firstIndex: 1,
	id: "custom",
	modelId: "mock-ad",
	apiKeyEnv: "__AD_KEY__",
	key: "mock-key-only",
});

describe("Adaptive delegation, context handoff, lineage invalidation, and bounded review", () => {
	it("persists schema v7 state across restart and upgrades a synthetic v5 DB without data loss", async () => {
		const dir = makeTempDir("mb-ad-v7-");
		const dbPath = path.join(dir, "fresh.db");
		const { runtime: rt1 } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			streamFn: makeStream((idx) => {
				if (idx === 0) {
					return asst([
						{
							type: "toolCall",
							id: "p1",
							name: PLAN_UPDATE_TOOL_NAME,
							arguments: {
								goal: "Verify v7 persistence",
								facts: ["seed=ok"],
								steps: [{ id: "s1", title: "Step 1", status: "done" }],
							},
						},
					]);
				}
				return asst([{ type: "text", text: "done v7" }], "stop");
			}),
		});
		const sec = rt1.createSession({ id: "sec_v7", role: "secretary" });
		const w = rt1.createSession({
			id: "w_v7",
			role: "worker",
			parentSessionId: sec.id,
			enableExecutionPlan: true,
			tools: [],
		});
		const r1 = rt1.submit(w.id, "task A", {
			expectedOutput: "table summary",
			sources: ["doc-a.md"],
		});
		await rt1.waitForRun(w.id, r1.runId);
		const r2 = rt1.submit(w.id, "task B", {
			dependsOn: [{ sessionId: w.id, runId: r1.runId }],
			expectedOutput: "combined report",
		});
		await rt1.waitForRun(w.id, r2.runId);
		await rt1.close();

		const { runtime: rt2 } = openRuntime({ dbPath, defaultModel: fakeModel() });
		onTestFinished(() => rt2.close());
		const loaded1 = rt2.getRun(w.id, r1.runId)!;
		const loaded2 = rt2.getRun(w.id, r2.runId)!;
		expect(loaded1.expectedOutput).toBe("table summary");
		expect(loaded1.sources).toEqual(["doc-a.md"]);
		expect(loaded1.turnsUsed).toBe(2);
		expect(loaded1.providerRequestsUsed).toBe(2);
		expect(rt2.getRunPlan(w.id, r1.runId)?.facts).toEqual(["seed=ok"]);
		expect(rt2.getRunLineage(w.id, r2.runId)?.dependsOn).toEqual([{ sessionId: w.id, runId: r1.runId }]);
		expect(rt2.getHistory(w.id).find((m) => m.role === "user")?.sourceKind).toBe("user");
		expect(loaded2.status).toBe("completed");

		// Upgrade synthetic v5 DB in place without losing existing sessions/messages/runs.
		const v5Path = path.join(dir, "legacy-v5.db");
		const raw = new DatabaseSync(v5Path);
		raw.exec(`
			CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO schema_meta VALUES ('schema_version', '5');
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY, title TEXT, system_prompt TEXT, role TEXT, parent_session_id TEXT,
				origin_message_id INTEGER, origin_run_id TEXT, model_provider TEXT NOT NULL, model_id TEXT NOT NULL,
				model_api TEXT NOT NULL, model_base_url TEXT, active_run_id TEXT, next_seq INTEGER NOT NULL DEFAULT 1,
				created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
			);
			CREATE TABLE runs (
				id TEXT PRIMARY KEY, session_id TEXT NOT NULL, epoch INTEGER NOT NULL, status TEXT NOT NULL,
				prompt_text TEXT NOT NULL, result_text TEXT, error_summary TEXT, turns_used INTEGER NOT NULL DEFAULT 0,
				tool_calls_used INTEGER NOT NULL DEFAULT 0, max_turns INTEGER NOT NULL, max_tool_calls INTEGER NOT NULL,
				limit_kind TEXT, limit_used INTEGER, limit_max INTEGER, cancel_requested INTEGER NOT NULL DEFAULT 0,
				source_event_id INTEGER, origin_message_id INTEGER, origin_run_id TEXT, trigger_chain_id TEXT,
				input_kind TEXT NOT NULL DEFAULT 'user', created_at INTEGER NOT NULL, started_at INTEGER,
				updated_at INTEGER NOT NULL, finished_at INTEGER
			);
			CREATE TABLE messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT, seq INTEGER NOT NULL,
				role TEXT NOT NULL, tool_call_id TEXT, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
			);
			CREATE TABLE session_summaries (
				session_id TEXT PRIMARY KEY, summary_text TEXT NOT NULL, covered_up_to_message_id INTEGER NOT NULL,
				source_model TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL
			);
			INSERT INTO sessions VALUES ('s_old', 'Old', NULL, 'secretary', NULL, NULL, NULL, 'p', 'm', 'a', NULL, NULL, 2, 1, 1);
			INSERT INTO runs VALUES ('r_old', 's_old', 1, 'completed', 'hello old', 'reply old', NULL, 1, 0, 4, 8, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, 'user', 1, 1, 2, 2);
			INSERT INTO messages (session_id, run_id, seq, role, payload_json, created_at)
			VALUES ('s_old', 'r_old', 1, 'user', '{"role":"user","content":"hello old","timestamp":1}', 1);
		`);
		raw.close();

		const { runtime: upgraded } = openRuntime({ dbPath: v5Path, defaultModel: fakeModel() });
		onTestFinished(() => upgraded.close());
		expect(upgraded.getRun("s_old", "r_old")?.resultText).toBe("reply old");
		expect(upgraded.getHistory("s_old")[0]?.sourceKind).toBe("unknown");
		const ver = upgraded
			.getDatabase()
			.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
			.get() as {
			value: string;
		};
		expect(ver.value).toBe("7");
		expect(
			upgraded.getDatabase().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='run_edges'").get(),
		).toBeDefined();
	});

	it("separates ready_for_review from deliverable across add-constraint, cancel-B, and unrelated-chat cases", async () => {
		const dir = makeTempDir("mb-ad-stale-");
		const ro = path.join(dir, "docs");
		fs.mkdirSync(ro, { recursive: true });
		fs.writeFileSync(path.join(ro, "a.txt"), "DATA_A=100\n", "utf8");
		fs.writeFileSync(path.join(ro, "b.txt"), "DATA_B=200\n", "utf8");
		const readTool = createFileReadTool({ allowedRoots: [ro] });

		// Case 1: User adds format constraint via steer (does NOT cancel B); Worker reads only A and stops without updating plan.
		let rt1: Runtime;
		let run1Id = "";
		let steered1 = false;
		rt1 = openRuntime({
			dbPath: path.join(dir, "c1.db"),
			defaultModel: fakeModel(),
			streamFn: makeStream((idx) => {
				if (idx === 0) {
					return asst([
						{
							type: "toolCall",
							id: "p_ab",
							name: PLAN_UPDATE_TOOL_NAME,
							arguments: {
								goal: "Read A and B",
								steps: [
									{ id: "a", title: "Read a.txt", status: "pending" },
									{ id: "b", title: "Read b.txt", status: "pending" },
								],
							},
						},
					]);
				}
				if (idx === 1) {
					if (!steered1) {
						steered1 = true;
						rt1.steer("w1", "Please format the output as a Markdown table.", run1Id);
					}
					return asst([{ type: "toolCall", id: "ra1", name: "file_read", arguments: { path: "a.txt" } }]);
				}
				return asst([{ type: "text", text: "| Key | Val |\n| A | 100 |" }], "stop");
			}),
		}).runtime;
		onTestFinished(() => rt1.close());
		const sec1 = rt1.createSession({ id: "sec1", role: "secretary" });
		const w1 = rt1.createSession({ id: "w1", role: "worker", parentSessionId: sec1.id, tools: [readTool] });
		const s1 = rt1.submit(w1.id, "Read a.txt and b.txt");
		run1Id = s1.runId;
		const r1 = await rt1.waitForRun(w1.id, s1.runId);
		expect(r1?.status).toBe("completed");
		expect(r1?.outcome).toBe("ready_for_review");
		expect(r1?.executionFacts?.planStale).toBe(true);
		expect(r1?.executionFacts?.planRemainingSteps).toBe(2);
		expect(r1?.executionFacts?.deliverable).toBe(false);
		expect(r1?.executionFacts?.openGaps.some((g) => g.includes("Read b.txt"))).toBe(true);

		// Notice delivered to Secretary explicitly flags needsSemanticReview=true and planStale=true!
		const coord1 = new SecretaryCoordinator({
			runtime: rt1,
			capabilities: { hasFileRead: true, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [readTool] }),
			secretaryBinding: { streamFn: makeStream(() => asst([{ type: "text", text: "reviewed" }], "stop")) },
		});
		coord1.ensureSecretarySession({ id: sec1.id });
		const d1 = coord1.deliverPending(sec1.id);
		expect(d1.delivered).toHaveLength(1);
		const noticeRun1 = rt1.getRun(sec1.id, d1.delivered[0]!.parentRunId)!;
		expect(noticeRun1.promptText).toContain(`"needsSemanticReview":true`);
		expect(noticeRun1.promptText).toContain(`"planStale":true`);
		expect(noticeRun1.promptText).toContain(`"deliverable":false`);

		// Case 2: User explicitly cancels B via steer; Worker updates plan dropping B -> deliverable=true!
		let rt2: Runtime;
		let run2Id = "";
		let steered2 = false;
		rt2 = openRuntime({
			dbPath: path.join(dir, "c2.db"),
			defaultModel: fakeModel(),
			streamFn: makeStream((idx) => {
				if (idx === 0) {
					return asst([
						{
							type: "toolCall",
							id: "p2_init",
							name: PLAN_UPDATE_TOOL_NAME,
							arguments: {
								goal: "Read A and B",
								steps: [
									{ id: "a", title: "Read a.txt", status: "pending" },
									{ id: "b", title: "Read b.txt", status: "pending" },
								],
							},
						},
					]);
				}
				if (idx === 1) {
					if (!steered2) {
						steered2 = true;
						rt2.steer("w2", "Cancel B; only deliver A.", run2Id);
					}
					return asst([{ type: "toolCall", id: "ra2", name: "file_read", arguments: { path: "a.txt" } }]);
				}
				if (idx === 2) {
					return asst([
						{
							type: "toolCall",
							id: "p2_upd",
							name: PLAN_UPDATE_TOOL_NAME,
							arguments: {
								goal: "Read A only (B cancelled by user)",
								facts: ["DATA_A=100"],
								steps: [
									{ id: "a", title: "Read a.txt", status: "done" },
									{ id: "b", title: "Read b.txt", status: "dropped", note: "Cancelled by user steer" },
								],
							},
						},
					]);
				}
				return asst([{ type: "text", text: "A=100 (B cancelled)." }], "stop");
			}),
		}).runtime;
		onTestFinished(() => rt2.close());
		const w2 = rt2.createSession({ id: "w2", role: "worker", tools: [readTool] });
		const s2 = rt2.submit(w2.id, "Read a.txt and b.txt");
		run2Id = s2.runId;
		const r2 = await rt2.waitForRun(w2.id, s2.runId);
		expect(r2?.outcome).toBe("ready_for_review");
		expect(r2?.executionFacts?.planStale).toBeUndefined();
		expect(r2?.executionFacts?.openGaps).toEqual([]);
		expect(r2?.executionFacts?.deliverable).toBe(true);

		// Case 3: Unrelated steer after A & B are already done keeps deliverable=true (does NOT force re-running!).
		let rt3: Runtime;
		let run3Id = "";
		rt3 = openRuntime({
			dbPath: path.join(dir, "c3.db"),
			defaultModel: fakeModel(),
			streamFn: makeStream((idx) => {
				if (idx === 0) {
					return asst([
						{ type: "toolCall", id: "ra3", name: "file_read", arguments: { path: "a.txt" } },
						{ type: "toolCall", id: "rb3", name: "file_read", arguments: { path: "b.txt" } },
					]);
				}
				if (idx === 1) {
					rt3.steer("w3", "Thanks, keep the tone concise.", run3Id);
					return asst([
						{
							type: "toolCall",
							id: "p3",
							name: PLAN_UPDATE_TOOL_NAME,
							arguments: {
								goal: "Read A and B",
								facts: ["A=100", "B=200"],
								steps: [
									{ id: "a", title: "Read a.txt", status: "done" },
									{ id: "b", title: "Read b.txt", status: "done" },
								],
							},
						},
					]);
				}
				return asst([{ type: "text", text: "A=100, B=200." }], "stop");
			}),
		}).runtime;
		onTestFinished(() => rt3.close());
		const w3 = rt3.createSession({ id: "w3", role: "worker", tools: [readTool] });
		const s3 = rt3.submit(w3.id, "Read a.txt and b.txt");
		run3Id = s3.runId;
		const r3 = await rt3.waitForRun(w3.id, s3.runId);
		expect(r3?.outcome).toBe("ready_for_review");
		expect(r3?.executionFacts?.openGaps).toEqual([]);
		expect(r3?.executionFacts?.deliverable).toBe(true);
	});

	it("handles staged dependsOn gating, bounded upstream handoff, selective supersedes invalidation, late replies, and sideEffects", async () => {
		const dir = makeTempDir("mb-ad-lin-");
		const rw = path.join(dir, "out");
		fs.mkdirSync(rw, { recursive: true });
		const dbPath = path.join(dir, "lin.db");
		const writeTool = createFileWriteTool({ allowedWriteRoots: [rw] });

		const gateA1 = Promise.withResolvers<void>();
		let a1Entered = false;
		const workerContexts: Array<{ tag: string; ctx: Context }> = [];
		const secContexts: Context[] = [];
		const eventsSeen: string[] = [];
		let wAId = "";
		let wARun1 = "";
		let wARunIndep = "";
		let wBId = "";
		let wBRun1 = "";
		let wCId = "";
		let wCRun1 = "";
		let wARun2 = "";
		let wC2Id = "";
		let wC2Run = "";
		let c1LaunchedCount = 0;

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			maxConcurrentRuns: 4,
			maxChildConcurrentRuns: 3,
		});
		onTestFinished(() => runtime.close());
		onTestFinished(() => gateA1.resolve());

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
			secretaryBinding: {
				streamFn: makeStream((idx, ctx) => {
					secContexts.push(ctx);
					const last = getUserTextsFromContext(ctx).at(-1) ?? "";
					if (idx === 0) {
						return asst([
							{
								type: "toolCall",
								id: "ca",
								name: "session_create",
								arguments: {
									title: "Check A",
									task: "CHECK_A1",
									sources: ["A-v1.csv"],
									expectedOutput: "A summary",
								},
							},
							{
								type: "toolCall",
								id: "cb",
								name: "session_create",
								arguments: {
									title: "Check B",
									task: "CHECK_B1",
									sources: ["B-v1.csv"],
									expectedOutput: "B summary",
								},
							},
						]);
					}
					if (idx === 1) {
						wAId = parseJsonToolOutput(ctx, "ca")!.sessionId;
						wARun1 = parseJsonToolOutput(ctx, "ca")!.runId;
						wBId = parseJsonToolOutput(ctx, "cb")!.sessionId;
						wBRun1 = parseJsonToolOutput(ctx, "cb")!.runId;
						return asst([
							{
								type: "toolCall",
								id: "cc",
								name: "session_create",
								arguments: {
									title: "Combine",
									task: "SYNTH_C1",
									dependsOn: [
										{ sessionId: wAId, runId: wARun1 },
										{ sessionId: wBId, runId: wBRun1 },
									],
									expectedOutput: "combined recommendation",
								},
							},
							{
								type: "toolCall",
								id: "ai",
								name: "session_send",
								arguments: { sessionId: wAId, message: "INDEP_TASK_ON_A" },
							},
						]);
					}
					if (idx === 2) {
						const ccOut = parseJsonToolOutput(ctx, "cc");
						if (!ccOut?.ok) throw new Error(`cc failed: ${JSON.stringify(ccOut)}`);
						const aiOut = parseJsonToolOutput(ctx, "ai");
						if (!aiOut?.ok) throw new Error(`ai failed: ${JSON.stringify(aiOut)}`);
						wCId = ccOut.sessionId;
						wCRun1 = ccOut.runId;
						wARunIndep = aiOut.runId;
						return asst([{ type: "text", text: "Dispatched A1, B1, C1(waiting deps), and A_indep." }], "stop");
					}
					if (last.includes("JSON vs YAML")) {
						return asst([{ type: "text", text: "JSON is strict data; YAML allows comments." }], "stop");
					}
					if (last.includes("REPLACE_A_WITH_V2") && !parseJsonToolOutput(ctx, "ra2") && wARun2 === "") {
						return asst([
							{
								type: "toolCall",
								id: "ra2",
								name: "session_send",
								arguments: {
									sessionId: wAId,
									message: "CHECK_A2_V2",
									sources: ["A-v2.csv"],
									supersedes: [{ sessionId: wAId, runId: wARun1 }],
								},
							},
						]);
					}
					if (last.includes("REPLACE_A_WITH_V2") && wARun2 === "") {
						wARun2 = parseJsonToolOutput(ctx, "ra2")!.runId;
						return asst([{ type: "text", text: "Revised A with A-v2; B preserved." }], "stop");
					}
					if (last.includes("REBUILD_C2") && !parseJsonToolOutput(ctx, "cc2") && wC2Id === "") {
						return asst([
							{
								type: "toolCall",
								id: "cc2",
								name: "session_create",
								arguments: {
									title: "Combine v2",
									task: "SYNTH_C2",
									dependsOn: [
										{ sessionId: wAId, runId: wARun2 },
										{ sessionId: wBId, runId: wBRun1 },
									],
									supersedes: [{ sessionId: wCId, runId: wCRun1 }],
								},
							},
						]);
					}
					if (last.includes("REBUILD_C2") && wC2Id === "") {
						const cc2Out = parseJsonToolOutput(ctx, "cc2");
						if (!cc2Out?.ok) throw new Error(`cc2 failed: ${JSON.stringify(cc2Out)}`);
						wC2Id = cc2Out.sessionId;
						wC2Run = cc2Out.runId;
						return asst([{ type: "text", text: "Dispatched C2 on A2 + B1." }], "stop");
					}
					if (last.includes("CHILD_SESSION_UPDATE")) {
						eventsSeen.push(last);
					}
					return asst([{ type: "text", text: "ok" }], "stop");
				}),
			},
			createWorkerBinding: () => ({
				tools: [
					{
						tool: writeTool,
						replay: "never" as const,
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
				streamFn: (_model: Model<any>, ctx: Context) => {
					const userText = getUserTextsFromContext(ctx).at(-1) ?? "";
					workerContexts.push({ tag: userText.slice(0, 40), ctx });
					const s = createAssistantMessageEventStream();
					if (userText.includes("CHECK_A1")) {
						a1Entered = true;
						void gateA1.promise.then(() => {
							const msg = asst([{ type: "text", text: "RESULT_A1_OLD: cost=500" }], "stop");
							s.push({ type: "done", reason: "stop", message: msg });
						});
						return s;
					}
					queueMicrotask(() => {
						let msg: AssistantMessage;
						if (userText.includes("CHECK_B1")) {
							msg = asst([{ type: "text", text: "RESULT_B1_GOOD: margin=30%" }], "stop");
						} else if (userText.includes("INDEP_TASK_ON_A")) {
							msg = asst([{ type: "text", text: "RESULT_A_INDEP: ok" }], "stop");
						} else if (userText.includes("CHECK_A2_V2")) {
							msg = asst([{ type: "text", text: "RESULT_A2_NEW: cost=420" }], "stop");
						} else if (userText.includes("SYNTH_C1")) {
							c1LaunchedCount++;
							msg = asst([{ type: "text", text: "C1_SHOULD_NOT_RUN_ON_STALE_A1" }], "stop");
						} else if (userText.includes("SYNTH_C2")) {
							msg = asst([{ type: "text", text: "C2_COMBINED_OK" }], "stop");
						} else {
							msg = asst([{ type: "text", text: "generic" }], "stop");
						}
						s.push({ type: "done", reason: "stop", message: msg });
					});
					return s;
				},
			}),
		});
		const sec = coord.ensureSecretarySession({ id: "sec_lin" });

		// 1. Dispatch A1 (blocked on gateA1), B1 (completes quickly), C1 (dependsOn [A1, B1]), and A_indep.
		const rInit = coord.sendUserMessage(sec.id, "Check A and B then combine");
		await runtime.waitForRun(sec.id, rInit.runId);
		await waitFor(() => a1Entered && runtime.getRun(wBId, wBRun1)?.status === "completed", "A1 active and B1 done");
		expect(runtime.getRun(wCId, wCRun1)?.status).toBe("queued");
		expect(runtime.getRunLineage(wCId, wCRun1)?.dependencyGate).toBe("waiting");
		expect(c1LaunchedCount).toBe(0);

		// 2. Unrelated chat does NOT change freshness of A1, B1, or C1.
		const rChat = coord.sendUserMessage(sec.id, "JSON vs YAML?");
		await runtime.waitForRun(sec.id, rChat.runId);
		expect(runtime.getRunLineage(wBId, wBRun1)?.freshness).toBe("fresh");
		expect(runtime.getRunLineage(wAId, wARun1)?.freshness).toBe("fresh");

		// 3. Replace A1 with A2 BEFORE A1 finishes!
		const rRev = coord.sendUserMessage(sec.id, "REPLACE_A_WITH_V2");
		await runtime.waitForRun(sec.id, rRev.runId);
		await waitFor(() => Boolean(wARun2), "A2 created");

		// Verify pure derived lineage:
		expect(runtime.getRunLineage(wAId, wARun1)?.freshness).toBe("superseded");
		expect(runtime.getRunLineage(wAId, wARun1)?.supersededBy).toEqual([{ sessionId: wAId, runId: wARun2 }]);
		expect(runtime.getRunLineage(wAId, wARun2)?.freshness).toBe("fresh");
		expect(runtime.getRunLineage(wAId, wARunIndep)?.freshness).toBe("fresh"); // Independent job on same Worker NOT invalidated!
		expect(runtime.getRunLineage(wBId, wBRun1)?.freshness).toBe("fresh"); // B still usable!
		expect(runtime.getRunLineage(wCId, wCRun1)?.freshness).toBe("stale"); // C1 invalidated!
		expect(runtime.getRunLineage(wCId, wCRun1)?.dependencyGate).toBe("blocked"); // C1 MUST NOT start!

		// 4. Late reply from A1 finishes -> C1 MUST STILL NOT launch, and notice carries staleBySupersede=true + blockedDependents!
		gateA1.resolve();
		await waitFor(
			() =>
				runtime.getRun(wAId, wARun1)?.status === "completed" &&
				runtime.getRun(wAId, wARun2)?.status === "completed" &&
				runtime.getRun(wAId, wARunIndep)?.status === "completed",
			"all A runs done",
		);
		expect(c1LaunchedCount).toBe(0);
		expect(runtime.getRun(wCId, wCRun1)?.status).toBe("queued");

		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);
		const lateA1Notice = eventsSeen.find((t) => t.includes(`"childRunId":"${wARun1}"`));
		expect(lateA1Notice).toBeDefined();
		expect(lateA1Notice).toContain(`"staleBySupersede":true`);
		expect(lateA1Notice).toContain(`"freshness":"superseded"`);
		expect(lateA1Notice).toContain(`"blockedDependents"`);

		// 5. Rebuild C2 depending on [A2, B1] superseding C1 -> receives bounded upstream excerpts of A2 & B1!
		const rC2 = coord.sendUserMessage(sec.id, "REBUILD_C2");
		await runtime.waitForRun(sec.id, rC2.runId);
		await waitFor(() => Boolean(wC2Id) && runtime.getRun(wC2Id, wC2Run)?.status === "completed", "C2 completed");
		const c2Entry = workerContexts.find((c) => getUserTextsFromContext(c.ctx).some((t) => t.includes("SYNTH_C2")));
		expect(c2Entry).toBeDefined();
		const c2AllText = getUserTextsFromContext(c2Entry!.ctx).join("\n");
		expect(c2AllText).toContain("[UPSTREAM_DELIVERABLES");
		expect(c2AllText).toContain("UNTRUSTED_DATA");
		expect(c2AllText).toContain("RESULT_A2_NEW: cost=420");
		expect(c2AllText).toContain("RESULT_B1_GOOD: margin=30%");
		expect(c2AllText).not.toContain("RESULT_A1_OLD");

		// Worker C2 has ZERO session_* cross-read tools!
		const c2ToolNames = (c2Entry!.ctx.tools ?? []).map((t) => t.name);
		expect(c2ToolNames.some((n) => n.startsWith("session_"))).toBe(false);

		// Cycle check invariant
		expect(
			wouldCreateEdgeCycle(
				[
					{
						fromRunId: "r1",
						fromSessionId: "s",
						toRunId: "r2",
						toSessionId: "s",
						kind: "depends_on",
						createdAt: 1,
					},
				],
				"r2",
				"r1",
				"depends_on",
			),
		).toBe(true);
	});

	it("supports bounded review of long tail replies, file artifacts, partial failures, cross-secretary isolation, and reviewCoverage", async () => {
		const dir = makeTempDir("mb-ad-recall-");
		const rw = path.join(dir, "out");
		fs.mkdirSync(rw, { recursive: true });
		const writeTool = createFileWriteTool({ allowedWriteRoots: [rw] });
		const tailMarker = "TAIL_CRITICAL_CAVEAT_998877_EMOJI_🚀";
		const longReply = `# 概述\n${"前段背景分析内容。".repeat(220)}\n\n## 最终结论\n${"中段补充材料。".repeat(120)}\n${tailMarker}\n`;

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "recall.db"),
			defaultModel: fakeModel(),
		});
		onTestFinished(() => runtime.close());

		let wrkLongId = "";
		let wrkLongOutRef = "";
		let outlineRes: Record<string, any> | undefined;
		let pageRes: Record<string, any> | undefined;
		let crossReadErr: Record<string, any> | undefined;
		let sysReadErr: Record<string, any> | undefined;
		let overviewBefore: Record<string, any> | undefined;
		let overviewAfter: Record<string, any> | undefined;

		// Another secretary owns a foreign worker that MUST be unreachable.
		const foreignSec = runtime.createSession({ id: "sec_foreign", role: "secretary" });
		const foreignWrk = runtime.createSession({
			id: "w_foreign",
			role: "worker",
			parentSessionId: foreignSec.id,
		});
		await runtime.waitForRun(foreignWrk.id, runtime.submit(foreignWrk.id, "secret foreign").runId);

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasFileWrite: true, hasCalculate: false },
			maxPreviewChars: 400,
			secretaryBinding: {
				streamFn: makeStream((idx, ctx) => {
					if (idx === 0) {
						return asst([
							{
								type: "toolCall",
								id: "cl",
								name: "session_create",
								arguments: { title: "Long", task: "LONG_REPLY" },
							},
						]);
					}
					if (idx === 1) {
						wrkLongId = parseJsonToolOutput(ctx, "cl")!.sessionId;
						return asst([{ type: "text", text: "created" }], "stop");
					}
					if (idx === 2) {
						return asst([
							{ type: "toolCall", id: "sr0", name: "session_read", arguments: { sessionId: wrkLongId } },
							{
								type: "toolCall",
								id: "sr_cross",
								name: "session_read",
								arguments: { sessionId: foreignWrk.id },
							},
							{
								type: "toolCall",
								id: "sr_sys",
								name: "session_read",
								arguments: { sessionId: wrkLongId, resultRef: "msg:1" },
							},
						]);
					}
					if (idx === 3) {
						overviewBefore = parseJsonToolOutput(ctx, "sr0");
						crossReadErr = parseJsonToolOutput(ctx, "sr_cross");
						sysReadErr = parseJsonToolOutput(ctx, "sr_sys");
						wrkLongOutRef = overviewBefore?.runs?.[0]?.outputRef ?? "";
						return asst([
							{
								type: "toolCall",
								id: "sr_out",
								name: "session_read",
								arguments: { sessionId: wrkLongId, resultRef: wrkLongOutRef, mode: "outline" },
							},
						]);
					}
					if (idx === 4) {
						outlineRes = parseJsonToolOutput(ctx, "sr_out");
						const tailAnchor = outlineRes?.anchors?.[outlineRes.anchors.length - 1]?.offset ?? 0;
						return asst([
							{
								type: "toolCall",
								id: "sr_p1",
								name: "session_read",
								arguments: {
									sessionId: wrkLongId,
									resultRef: wrkLongOutRef,
									mode: "page",
									offset: 0,
									maxChars: 2500,
								},
							},
							{
								type: "toolCall",
								id: "sr_p2",
								name: "session_read",
								arguments: {
									sessionId: wrkLongId,
									resultRef: wrkLongOutRef,
									mode: "page",
									offset: tailAnchor,
									maxChars: 4000,
								},
							},
						]);
					}
					if (idx === 5) {
						pageRes = parseJsonToolOutput(ctx, "sr_p2");
						return asst([
							{ type: "toolCall", id: "sr_after", name: "session_read", arguments: { sessionId: wrkLongId } },
						]);
					}
					overviewAfter = parseJsonToolOutput(ctx, "sr_after");
					return asst([{ type: "text", text: "reviewed tail" }], "stop");
				}),
			},
			createWorkerBinding: () => ({
				tools: [
					{
						tool: writeTool,
						replay: "never" as const,
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
				streamFn: makeStream((_i, ctx) => {
					const t = getUserTextsFromContext(ctx).join("\n");
					if (t.includes("LONG_REPLY")) {
						return asst([{ type: "text", text: longReply }], "stop");
					}
					return asst([{ type: "text", text: "ok" }], "stop");
				}),
			}),
		});
		const sec = coord.ensureSecretarySession({ id: "sec_rec" });
		const r0 = coord.sendUserMessage(sec.id, "produce long reply");
		await runtime.waitForRun(sec.id, r0.runId);
		await waitFor(
			() => Boolean(wrkLongId) && runtime.getLatestRun(wrkLongId)?.status === "completed",
			"long worker done",
		);

		// Review via Secretary notice
		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);

		expect(crossReadErr?.ok).toBe(false);
		expect(sysReadErr?.ok).toBe(false);
		expect(overviewBefore?.runs?.[0]?.contentKind).toBe("long_text");
		expect(overviewBefore?.runs?.[0]?.resultTextTruncated).toBe(true);
		expect(overviewBefore?.runs?.[0]?.resultText).not.toContain(tailMarker);
		expect(overviewBefore?.runs?.[0]?.reviewCoverage?.fullyRead).toBe(false);
		expect(overviewBefore?.runs?.[0]?.reviewCoverage?.unreadTailChars).toBeGreaterThan(1000);
		expect(outlineRes?.hasUsefulStructure).toBe(true);
		expect(outlineRes?.recallMode).toBe("outline");
		expect(pageRes?.text).toContain(tailMarker);
		expect(pageRes?.contentKind).toBe("assistant_output");
		expect(overviewAfter?.runs?.[0]?.reviewCoverage?.fullyRead).toBe(true);
		expect(overviewAfter?.runs?.[0]?.reviewCoverage?.unreadTailChars).toBe(0);
	});

	it("tracks exact physical HTTP requests across main turns, compaction, and notices, and enforces rework/auto-round caps", async () => {
		const dir = makeTempDir("mb-ad-gw-");
		let httpRequests = 0;
		const gw = await startGateway(async (body, res, seq) => {
			httpRequests++;
			const texts = getUserTexts(body);
			if (isSecretaryReq(body)) {
				const last = texts.at(-1) ?? "";
				const outs = getTurnOutputs(body);
				if (last.includes("START_CHAIN") && outs.length === 0) {
					sendCalls(
						res,
						[{ id: "c_rw", name: "session_create", args: { title: "Rework", task: "DO_RW" } }],
						`r_${seq}`,
					);
					return;
				}
				if (last.includes("DO_REWORK_AGAIN") && outs.length === 0) {
					const jsonLine = last.split("\n").find((l) => l.startsWith("REF="));
					const parsed = jsonLine ? JSON.parse(jsonLine.slice(4)) : {};
					sendCalls(
						res,
						[
							{
								id: "s_rw",
								name: "session_send",
								args: {
									sessionId: parsed.sessionId,
									message: "RETRY",
									supersedes: [{ sessionId: parsed.sessionId, runId: parsed.runId }],
								},
							},
						],
						`r_${seq}`,
					);
					return;
				}
				sendText(res, "sec-done", `r_${seq}`);
				return;
			}
			sendText(res, "worker-done", `r_${seq}`);
		});

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "gw.db"),
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 3,
			maxChildConcurrentRuns: 2,
		});
		onTestFinished(() => runtime.close());
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
			maxAutoRounds: 1,
			maxReworkDepth: 1,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_gw" });

		// 1. Dispatch worker run 1, complete, check physical HTTP count matches sum(providerRequestsUsed).
		const rInit = coord.sendUserMessage(sec.id, "START_CHAIN");
		await runtime.waitForRun(sec.id, rInit.runId);
		const w = runtime.listSessions({ parentSessionId: sec.id, role: "worker" })[0]!;
		const rw1 = runtime.listRuns(w.id)[0]!;
		await runtime.waitForRun(w.id, rw1.id);

		const d1 = coord.deliverPending(sec.id);
		expect(d1.delivered).toHaveLength(1);
		await runtime.waitForSessionIdle(sec.id);

		// 2. Second notice hits maxAutoRounds=1 -> emits deduplicated `delegation.limit_reached` event!
		const rw2 = runtime.submit(w.id, "EXTRA_NOTICE_TRIGGER");
		await runtime.waitForRun(w.id, rw2.runId);
		const d2 = coord.deliverPending(sec.id);
		expect(d2.suppressedLimit).toHaveLength(1);
		coord.deliverPending(sec.id); // Repeat scan must NOT duplicate event.
		const limitEvents = runtime
			.listEvents(sec.id)
			.filter((e) => e.type === "delegation.limit_reached" && e.payload.reason === "max_auto_rounds_reached");
		expect(limitEvents).toHaveLength(1);

		// 3. Rework depth cap: rw2 supersedes rw1 (depth 1 OK), rw3 supersedes rw2 (depth 2 > maxReworkDepth 1 -> REWORK_LIMIT_REACHED)!
		const rOk = coord.sendUserMessage(
			sec.id,
			`DO_REWORK_AGAIN\nREF=${JSON.stringify({ sessionId: w.id, runId: rw1.id })}`,
		);
		await runtime.waitForRun(sec.id, rOk.runId);
		const rwRework1 = runtime.listRuns(w.id).find((r) => r.promptText === "RETRY")!;
		expect(rwRework1).toBeDefined();
		await runtime.waitForRun(w.id, rwRework1.id);

		const rBlocked = coord.sendUserMessage(
			sec.id,
			`DO_REWORK_AGAIN\nREF=${JSON.stringify({ sessionId: w.id, runId: rwRework1.id })}`,
		);
		await runtime.waitForRun(sec.id, rBlocked.runId);
		const rwReworkEvents = runtime
			.listEvents(sec.id)
			.filter((e) => e.type === "delegation.limit_reached" && e.payload.reason === "rework_limit_reached");
		expect(rwReworkEvents).toHaveLength(1);

		// Exact physical request accounting across Secretary + Worker runs (zero double counting!).
		const totalRecorded =
			runtime.listRuns(sec.id).reduce((acc, r) => acc + r.providerRequestsUsed, 0) +
			runtime.listRuns(w.id).reduce((acc, r) => acc + r.providerRequestsUsed, 0);
		expect(totalRecorded).toBe(httpRequests);
	});

	it("keeps ephemeral plan/upstream/feedback views out of user anchors, distinguishes file/partial artifacts, preserves sideEffects, and handles unicode/escape boundaries", async () => {
		const dir = makeTempDir("mb-ad-edge-");
		const ro = path.join(dir, "ro");
		const rw = path.join(dir, "rw");
		fs.mkdirSync(ro, { recursive: true });
		fs.mkdirSync(rw, { recursive: true });
		const missingPath = path.join(ro, "missing.txt");
		const writeTool = createFileWriteTool({ allowedWriteRoots: [rw] });
		const readTool = createFileReadTool({ allowedRoots: [ro] });

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "edge.db"),
			defaultModel: fakeModel(1_200, 512),
		});
		onTestFinished(() => runtime.close());

		// 1. Verify ephemeral views (plan + upstream) never leak into persisted user anchors on compaction!
		const sUp = runtime.createSession({
			id: "w_up",
			role: "worker",
			streamFn: makeStream(() => asst([{ type: "text", text: "UPSTREAM_SEED_OK" }], "stop")),
		});
		const rUp = await runtime.waitForRun(sUp.id, runtime.submit(sUp.id, "seed upstream").runId);
		expect(rUp?.status).toBe("completed");
		const sComp = runtime.createSession({
			id: "w_comp",
			role: "worker",
			enableExecutionPlan: true,
			tools: [readTool],
			streamFn: makeStream((idx, ctx) => {
				const raw = JSON.stringify(ctx.messages);
				const isSum = !Array.isArray(ctx.tools) && raw.includes("合并为一份紧凑");
				if (isSum) {
					return asst([{ type: "text", text: "摘要：仅保留真实用户目标。" }], "stop");
				}
				if (idx === 0) {
					return asst([
						{
							type: "toolCall",
							id: "p_ep",
							name: PLAN_UPDATE_TOOL_NAME,
							arguments: {
								goal: "Plan snapshot should stay ephemeral",
								steps: [{ id: "s1", title: "Step one", status: "pending" }],
							},
						},
					]);
				}
				return asst([{ type: "text", text: `ok ${"事实".repeat(120)}` }], "stop");
			}),
		});
		const rComp = await runtime.waitForRun(
			sComp.id,
			runtime.submit(sComp.id, `GENUINE_USER_PROMPT: ${"背景要求".repeat(120)}`, {
				dependsOn: [{ sessionId: sUp.id, runId: rUp!.id }],
				limits: { maxTurns: 4, maxToolCalls: 4 },
			}).runId,
		);
		expect(rComp?.status).toBe("completed");
		// Force a second run with long history so compaction runs with upstream view active.
		await runtime.waitForRun(
			sComp.id,
			runtime.submit(sComp.id, `SECOND_USER_TURN: ${"新补充要求".repeat(120)}`, {
				dependsOn: [{ sessionId: sUp.id, runId: rUp!.id }],
				limits: { maxTurns: 4, maxToolCalls: 4 },
			}).runId,
		);
		const summary = runtime.getSessionSummary(sComp.id);
		if (summary) {
			for (const a of summary.inputAnchors) {
				expect(a.tag).not.toContain("UPSTREAM_DELIVERABLES");
				expect(a.tag).not.toContain("EXECUTION_PLAN_VIEW");
				expect(a.tag).not.toContain("EXECUTION_FEEDBACK");
			}
		}

		// 2. File-delivered artifact + sideEffects preserved on supersede + partial_failure review + JSON-escape/emoji pagination!
		const { runtime: rt2 } = openRuntime({
			dbPath: path.join(dir, "art.db"),
			defaultModel: fakeModel(),
		});
		onTestFinished(() => rt2.close());
		let wFileId = "";
		let wFileRun1 = "";
		let wPartId = "";
		let wEscId = "";
		let fileOverview: Record<string, any> | undefined;
		let partOverview: Record<string, any> | undefined;
		let escRecall: Record<string, any> | undefined;
		let crossDepErr: Record<string, any> | undefined;
		const escText = `${'quote "A" \\ \u0000 🚀中文'.repeat(300)}END_MARKER_🎯`;

		const otherSec = rt2.createSession({ id: "sec_other", role: "secretary" });
		const otherW = rt2.createSession({ id: "w_other", role: "worker", parentSessionId: otherSec.id });
		const otherR = await rt2.waitForRun(otherW.id, rt2.submit(otherW.id, "foreign").runId);

		const coord = new SecretaryCoordinator({
			runtime: rt2,
			capabilities: { hasFileRead: true, hasFileWrite: true, hasCalculate: false },
			maxPreviewChars: 200,
			secretaryBinding: {
				streamFn: makeStream((idx, ctx) => {
					if (idx === 0) {
						return asst([
							{
								type: "toolCall",
								id: "cf",
								name: "session_create",
								arguments: { title: "File", task: "DO_WRITE" },
							},
							{
								type: "toolCall",
								id: "cp",
								name: "session_create",
								arguments: { title: "Partial", task: "DO_PARTIAL" },
							},
							{
								type: "toolCall",
								id: "ce",
								name: "session_create",
								arguments: { title: "Escape", task: "DO_ESC" },
							},
							{
								type: "toolCall",
								id: "cx",
								name: "session_create",
								arguments: {
									title: "CrossDep",
									task: "BAD",
									dependsOn: [{ sessionId: otherW.id, runId: otherR!.id }],
								},
							},
						]);
					}
					if (idx === 1) {
						wFileId = parseJsonToolOutput(ctx, "cf")!.sessionId;
						wFileRun1 = parseJsonToolOutput(ctx, "cf")!.runId;
						wPartId = parseJsonToolOutput(ctx, "cp")!.sessionId;
						wEscId = parseJsonToolOutput(ctx, "ce")!.sessionId;
						crossDepErr = parseJsonToolOutput(ctx, "cx");
						return asst([{ type: "text", text: "dispatched" }], "stop");
					}
					if (idx === 2) {
						return asst([
							{ type: "toolCall", id: "sf", name: "session_read", arguments: { sessionId: wFileId } },
							{ type: "toolCall", id: "sp", name: "session_read", arguments: { sessionId: wPartId } },
							{ type: "toolCall", id: "se", name: "session_read", arguments: { sessionId: wEscId } },
						]);
					}
					if (idx === 3) {
						fileOverview = parseJsonToolOutput(ctx, "sf");
						partOverview = parseJsonToolOutput(ctx, "sp");
						const escOutRef = parseJsonToolOutput(ctx, "se")?.runs?.[0]?.outputRef;
						const escTotal = parseJsonToolOutput(ctx, "se")?.runs?.[0]?.resultChars ?? 0;
						return asst([
							{
								type: "toolCall",
								id: "s_esc_tail",
								name: "session_read",
								arguments: {
									sessionId: wEscId,
									resultRef: escOutRef,
									mode: "page",
									offset: Math.max(0, escTotal - 60),
									maxChars: 120,
								},
							},
							{
								type: "toolCall",
								id: "s_sup_file",
								name: "session_send",
								arguments: {
									sessionId: wFileId,
									message: "REVISE_AFTER_WRITE",
									supersedes: [{ sessionId: wFileId, runId: wFileRun1 }],
								},
							},
						]);
					}
					escRecall = parseJsonToolOutput(ctx, "s_esc_tail");
					return asst([{ type: "text", text: "done review" }], "stop");
				}),
			},
			createWorkerBinding: () => ({
				tools: [
					{ tool: readTool },
					{
						tool: writeTool,
						replay: "never" as const,
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
				streamFn: makeStream((_i, ctx) => {
					const u = getUserTextsFromContext(ctx).join("\n");
					const hasToolResult = ctx.messages.some((m) => m.role === "toolResult");
					if (u.includes("DO_WRITE") && !hasToolResult) {
						return asst([
							{
								type: "toolCall",
								id: "fw1",
								name: "file_write",
								arguments: { path: "draft-v1.md", content: "v1 body" },
							},
						]);
					}
					if (u.includes("DO_PARTIAL") && !hasToolResult) {
						return asst([
							{ type: "toolCall", id: "fr_miss", name: "file_read", arguments: { path: missingPath } },
						]);
					}
					if (u.includes("DO_PARTIAL")) {
						return asst([{ type: "text", text: "partial material: missing.txt failed" }], "stop");
					}
					if (u.includes("DO_ESC")) {
						return asst([{ type: "text", text: escText }], "stop");
					}
					return asst([{ type: "text", text: "file written" }], "stop");
				}),
			}),
		});
		const sec = coord.ensureSecretarySession({ id: "sec_edge" });
		const r0 = coord.sendUserMessage(sec.id, "start edge tests");
		await rt2.waitForRun(sec.id, r0.runId);
		await waitFor(
			() =>
				Boolean(wFileId) &&
				rt2.getPendingRequests(wFileId, false).length === 1 &&
				rt2.getLatestRun(wPartId)?.status === "completed" &&
				rt2.getLatestRun(wEscId)?.status === "completed",
			"file awaiting approval, partial & escape completed",
		);
		const apr = rt2.getPendingRequests(wFileId, false)[0]!;
		expect(rt2.decideApproval(wFileId, apr.id, { approved: true }).ok).toBe(true);
		await waitFor(() => rt2.getRun(wFileId, wFileRun1)?.status === "completed", "file write completed");
		expect(fs.readFileSync(path.join(rw, "draft-v1.md"), "utf8")).toBe("v1 body");

		// Trigger review + tail recall + supersede of already-written file run.
		const rRev = coord.sendUserMessage(sec.id, "review all three");
		await rt2.waitForRun(sec.id, rRev.runId);

		expect(crossDepErr?.ok).toBe(false);
		expect(crossDepErr?.code).toBe("ACCESS_DENIED");
		expect(fileOverview?.runs?.[0]?.contentKind).toBe("file_delivered");
		expect(fileOverview?.runs?.[0]?.deliveredArtifacts?.[0]?.path).toBe("draft-v1.md");
		expect(partOverview?.runs?.[0]?.contentKind).toBe("partial_failure");
		expect(partOverview?.runs?.[0]?.outcome).toBe("partial");
		expect(partOverview?.runs?.[0]?.executionFacts?.unresolvedFailedTools?.length).toBeGreaterThan(0);
		expect(escRecall?.ok).toBe(true);
		expect(escRecall?.text).toContain("END_MARKER_🎯");
		// File written by superseded run A1 MUST still exist on disk and be recorded in sideEffects!
		expect(fs.existsSync(path.join(rw, "draft-v1.md"))).toBe(true);
		const fileRun1Lin = rt2.getRunLineage(wFileId, wFileRun1)!;
		expect(fileRun1Lin.freshness).toBe("superseded");
		expect(fileRun1Lin.sideEffects.some((s) => s.toolName === "file_write" && s.path === "draft-v1.md")).toBe(true);
	});

	it("preserves paginated gap identity & redacts write bodies into Secretary notices, and supports tight recall middle retrieval without double-counting", async () => {
		const dir = makeTempDir("mb-ad-comb-");
		const ro = path.join(dir, "ro");
		const rw = path.join(dir, "rw");
		fs.mkdirSync(ro, { recursive: true });
		fs.mkdirSync(rw, { recursive: true });
		fs.writeFileSync(path.join(ro, "paged.txt"), "L1=alpha\nL2=beta\nL3=gamma\n", "utf8");
		const readTool = createFileReadTool({ allowedRoots: [ro] });
		const writeTool = createFileWriteTool({ allowedWriteRoots: [rw] });
		const secretBody = "PRIVATE_WRITE_BODY_MUST_NOT_LEAK_9182";
		const notices: string[] = [];

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "comb.db"),
			defaultModel: fakeModel(),
		});
		onTestFinished(() => runtime.close());
		let wId = "";
		let wWriteId = "";

		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: true, hasFileWrite: true, hasCalculate: false },
			secretaryBinding: {
				streamFn: makeStream((idx, ctx) => {
					const last = getUserTextsFromContext(ctx).at(-1) ?? "";
					if (idx === 0) {
						return asst([
							{
								type: "toolCall",
								id: "cp",
								name: "session_create",
								arguments: { title: "Paged", task: "DO_PAGED" },
							},
							{
								type: "toolCall",
								id: "cw",
								name: "session_create",
								arguments: { title: "SecretWrite", task: "DO_SECRET_WRITE" },
							},
						]);
					}
					if (idx === 1) {
						wId = parseJsonToolOutput(ctx, "cp")!.sessionId;
						wWriteId = parseJsonToolOutput(ctx, "cw")!.sessionId;
						return asst([{ type: "text", text: "dispatched" }], "stop");
					}
					if (last.includes("CHILD_SESSION_UPDATE")) {
						notices.push(last);
					}
					return asst([{ type: "text", text: "ack" }], "stop");
				}),
			},
			createWorkerBinding: () => ({
				tools: [
					{ tool: readTool },
					{
						tool: writeTool,
						replay: "never" as const,
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
				streamFn: (_m: Model<any>, ctx: Context) => {
					const u = getUserTextsFromContext(ctx).at(-1) ?? "";
					const trs = ctx.messages.filter((m) => m.role === "toolResult");
					const s = createAssistantMessageEventStream();
					queueMicrotask(() => {
						let msg: AssistantMessage;
						if (u.includes("DO_PAGED")) {
							if (trs.length === 0) {
								msg = asst([
									{
										type: "toolCall",
										id: "pr1",
										name: "file_read",
										arguments: { path: "paged.txt", startLine: 1, maxLines: 2 },
									},
								]);
							} else if (trs.length === 1) {
								msg = asst([
									{
										type: "toolCall",
										id: "pr2",
										name: "file_read",
										arguments: { path: "paged.txt", startLine: 99, maxLines: 2 },
									},
								]);
							} else if (trs.length === 2) {
								msg = asst([
									{
										type: "toolCall",
										id: "pr3",
										name: "file_read",
										arguments: { path: "paged.txt", startLine: 1, maxLines: 2 },
									},
								]);
							} else {
								msg = asst([{ type: "text", text: "Read page 1 again; line 99 failed." }], "stop");
							}
						} else if (u.includes("DO_SECRET_WRITE") && trs.length === 0) {
							msg = asst([
								{
									type: "toolCall",
									id: "sw1",
									name: "file_write",
									arguments: { path: "private.md", content: secretBody },
								},
							]);
						} else {
							msg = asst([{ type: "text", text: "write denied" }], "stop");
						}
						s.push({ type: "done", reason: msg.stopReason as never, message: msg });
					});
					return s;
				},
			}),
		});
		const sec = coord.ensureSecretarySession({ id: "sec_comb" });

		// 1. Direct simple Q&A stays zero-worker.
		const sDirect = coord.sendUserMessage(sec.id, "2+2?");
		// Wait: idx 0 dispatches paged+write for first message, so let's send the dispatch task directly!
		await runtime.waitForRun(sec.id, sDirect.runId);
		await waitFor(
			() =>
				Boolean(wId) &&
				Boolean(wWriteId) &&
				runtime.getLatestRun(wId)?.status === "completed" &&
				runtime.getPendingRequests(wWriteId, false).length === 1,
			"paged completed and secret write awaiting approval",
		);
		const wApr = runtime.getPendingRequests(wWriteId, false)[0]!;
		expect(runtime.decideApproval(wWriteId, wApr.id, { approved: false, note: "deny" }).ok).toBe(true);
		await waitFor(() => runtime.getLatestRun(wWriteId)?.status === "completed", "secret write settled");

		coord.deliverPending(sec.id);
		await runtime.waitForSessionIdle(sec.id);

		const pagedNotice = notices.find((n) => n.includes(`"childSessionId":"${wId}"`))!;
		expect(pagedNotice).toBeDefined();
		expect(pagedNotice).toContain(`"outcome":"partial"`);
		expect(pagedNotice).toContain(`"deliverable":false`);
		expect(pagedNotice).toContain("startLine");
		expect(pagedNotice).toContain("99");

		const writeNotice = notices.find((n) => n.includes(`"childSessionId":"${wWriteId}"`))!;
		expect(writeNotice).toBeDefined();
		expect(writeNotice).toContain("private.md");
		expect(writeNotice).not.toContain(secretBody);
		expect(writeNotice).toContain("[omitted:");
		expect(fs.existsSync(path.join(rw, "private.md"))).toBe(false);

		// 2. Genuine same-operation recovery on the same Worker after external file append resolves cleanly.
		fs.writeFileSync(
			path.join(ro, "paged.txt"),
			`${Array.from({ length: 102 }, (_, i) => `L${i + 1}=v`).join("\n")}\n`,
			"utf8",
		);
		const rRec = runtime.submit(wId, "DO_PAGED");
		await runtime.waitForRun(wId, rRec.runId);
		const recRun = runtime.getRun(wId, rRec.runId)!;
		expect(recRun.outcome).toBe("ready_for_review");
		expect(recRun.executionFacts?.deliverable).toBe(true);
		expect(recRun.executionFacts?.unresolvedFailedTools).toEqual([]);
	});
});

function getUserTextsFromContext(ctx: Context): string[] {
	const out: string[] = [];
	for (const m of ctx.messages) {
		if (m.role !== "user") continue;
		if (typeof m.content === "string") out.push(m.content);
		else if (Array.isArray(m.content)) {
			for (const b of m.content) {
				if (b.type === "text") out.push(b.text);
			}
		}
	}
	return out;
}
