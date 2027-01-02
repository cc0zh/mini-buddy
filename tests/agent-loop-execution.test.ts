import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { num, obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it, onTestFinished } from "vitest";
import { createConversationAgent, createModelRegistry } from "../src/model/index.ts";
import {
	EMPTY_RESPONSE_ERROR,
	NO_PROGRESS_ERROR,
	OUTPUT_TRUNCATED_ERROR,
	openRuntime,
	PLAN_UPDATE_TOOL_NAME,
} from "../src/runtime/index.ts";
import { makeTempDir } from "./helpers/resources.ts";

function fakeModel(overrides?: Partial<Model<"openai-completions">>): Model<"openai-completions"> {
	return {
		id: "fake-loop-model",
		name: "fake-loop-model",
		api: "openai-completions",
		provider: "fake",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 16_000,
		maxTokens: 1_024,
		...overrides,
	};
}

function asstMsg(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "fake",
		model: "fake-loop-model",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1803000000000,
	};
}

function makeCapturingStream(
	handler: (idx: number, context: { messages: readonly any[] }) => AssistantMessage | Promise<AssistantMessage>,
) {
	const requests: Array<{ messages: any[]; serialized: string }> = [];
	let idx = 0;
	const streamFn = (_model: any, context: any) => {
		const stream = createAssistantMessageEventStream();
		const callIdx = idx++;
		const msgsCopy = structuredClone(context.messages ?? []);
		requests.push({ messages: msgsCopy, serialized: JSON.stringify(msgsCopy) });
		queueMicrotask(async () => {
			const msg = await handler(callIdx, { messages: msgsCopy });
			stream.push({ type: "done", reason: msg.stopReason as never, message: msg });
		});
		return stream;
	};
	return { streamFn, requests };
}

describe("Agent Loop upgrade — completion facts, on-demand planning, progress guard, unified budget", () => {
	it("simple Q&A stays zero-overhead (no plan_update, no ephemeral views, single model call)", async () => {
		const dir = makeTempDir("mb-al-qa-");
		const stream = makeCapturingStream(() => asstMsg([{ type: "text", text: "今天是星期三。" }], "stop"));
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "qa.db"),
			defaultModel: fakeModel(),
			streamFn: stream.streamFn,
		});
		onTestFinished(() => runtime.close());

		const s = runtime.createSession({ id: "s_qa", systemPrompt: "You are concise." });
		const sub = runtime.submit(s.id, "今天星期几？");
		const run = await runtime.waitForRun(s.id, sub.runId);

		expect(stream.requests).toHaveLength(1);
		expect(stream.requests[0].serialized).not.toContain("EXECUTION_PLAN_VIEW");
		expect(stream.requests[0].serialized).not.toContain("EXECUTION_FEEDBACK");
		expect(stream.requests[0].serialized).not.toContain(PLAN_UPDATE_TOOL_NAME);
		expect(run?.status).toBe("completed");
		expect(run?.outcome).toBe("ready_for_review");
		expect(run?.executionFacts).toMatchObject({
			outcome: "ready_for_review",
			stopCause: "stop",
			hasFinalText: true,
			deliverable: true,
			completedToolCount: 0,
			failedToolCount: 0,
			truncatedTurnCount: 0,
			openGaps: [],
		});
		expect(runtime.getRunPlan(s.id, sub.runId)).toBeUndefined();
	});

	it("distinguishes valid silent notice from empty user response and meta-only stop", async () => {
		const dir = makeTempDir("mb-al-empty-");
		let mode: "notice" | "empty_user" | "empty_after_tool" | "meta_only" = "notice";
		let step = 0;
		const stream = makeCapturingStream(() => {
			const idx = step++;
			if (mode === "notice") return asstMsg([{ type: "text", text: "" }], "stop");
			if (mode === "empty_user") return asstMsg([{ type: "text", text: "   " }], "stop");
			if (mode === "empty_after_tool") {
				if (idx === 0) return asstMsg([{ type: "toolCall", id: "t1", name: "lookup", arguments: { k: "a" } }]);
				return asstMsg([{ type: "text", text: "" }], "stop");
			}
			if (idx === 0) {
				return asstMsg([
					{
						type: "toolCall",
						id: "p1",
						name: PLAN_UPDATE_TOOL_NAME,
						arguments: { goal: "g", steps: [{ title: "step 1", status: "done" }] },
					},
				]);
			}
			return asstMsg([{ type: "text", text: "" }], "stop");
		});
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "empty.db"),
			defaultModel: fakeModel(),
			streamFn: stream.streamFn,
		});
		onTestFinished(() => runtime.close());

		const lookup = {
			name: "lookup",
			label: "lookup",
			description: "lookup",
			parameters: obj({ k: str() }),
			replay: "safe" as const,
			execute: async () => ({ content: [{ type: "text" as const, text: "found" }], details: {} }),
		};
		const s = runtime.createSession({ id: "s_empty", tools: [lookup] });

		mode = "notice";
		step = 0;
		const rNotice = await runtime.waitForRun(s.id, runtime.submit(s.id, "tick", { inputKind: "notice" }).runId);
		expect(rNotice?.status).toBe("completed");
		expect(rNotice?.outcome).toBe("notice_completed");
		expect(rNotice?.executionFacts?.deliverable).toBe(true);

		mode = "empty_user";
		step = 0;
		const rEmpty = await runtime.waitForRun(s.id, runtime.submit(s.id, "answer me").runId);
		expect(rEmpty?.status).toBe("failed");
		expect(rEmpty?.errorSummary).toBe(EMPTY_RESPONSE_ERROR);
		expect(rEmpty?.outcome).toBe("failed");
		expect(rEmpty?.executionFacts?.stopCause).toBe("empty_response");
		expect(rEmpty?.executionFacts?.deliverable).toBe(false);

		mode = "empty_after_tool";
		step = 0;
		const s2 = runtime.createSession({ id: "s_empty2", tools: [lookup] });
		const rAfter = await runtime.waitForRun(s2.id, runtime.submit(s2.id, "check and report").runId);
		expect(rAfter?.status).toBe("failed");
		expect(rAfter?.outcome).toBe("partial");
		expect(rAfter?.executionFacts?.completedToolCount).toBe(1);
		expect(rAfter?.executionFacts?.deliverable).toBe(false);

		mode = "meta_only";
		step = 0;
		const s3 = runtime.createSession({ id: "s_empty3", tools: [lookup] });
		const rMeta = await runtime.waitForRun(s3.id, runtime.submit(s3.id, "plan only").runId);
		expect(rMeta?.status).toBe("failed");
		expect(rMeta?.outcome).toBe("failed");
		expect(rMeta?.executionFacts?.completedToolCount).toBe(0);
		expect(rMeta?.executionFacts?.deliverable).toBe(false);
	});

	it("on-demand plan_update persists, redacts secrets, replans across user steer, re-surfaces after compaction, and reports open gaps", async () => {
		const dir = makeTempDir("mb-al-plan-");
		const dbPath = path.join(dir, "plan.db");
		const secret = "sk-supersecret1234567890";
		let runtimeRef: any;
		let runIdRef = "";
		let steered = false;

		const stream = makeCapturingStream((idx) => {
			if (idx === 0) {
				return asstMsg([
					{
						type: "toolCall",
						id: "pl_1",
						name: PLAN_UPDATE_TOOL_NAME,
						arguments: {
							goal: `Compile report using ${secret}`,
							facts: ["source A confirmed"],
							steps: [
								{ id: "s1", title: "Read source A", status: "done" },
								{ id: "s2", title: "Export CSV", status: "in_progress" },
							],
						},
					},
				]);
			}
			if (idx === 1) {
				// Trigger steer mid-run so turn 2 sees the user change + plan view
				if (!steered) {
					steered = true;
					runtimeRef.steer("s_plan", "Switch output format to Markdown only, drop CSV.", runIdRef);
				}
				return asstMsg([{ type: "toolCall", id: "rd_1", name: "fetch_item", arguments: { id: "A" } }]);
			}
			if (idx === 2) {
				return asstMsg([
					{
						type: "toolCall",
						id: "pl_2",
						name: PLAN_UPDATE_TOOL_NAME,
						arguments: {
							goal: "Compile Markdown report",
							facts: ["source A confirmed", "item A=42"],
							steps: [
								{ id: "s1", title: "Read source A", status: "done" },
								{ id: "s2", title: "Export CSV", status: "dropped", note: "user changed to Markdown" },
								{ id: "s3", title: "Verify footnote B", status: "pending" },
							],
							openGaps: ["footnote B not yet verified"],
						},
					},
				]);
			}
			return asstMsg([{ type: "text", text: "Markdown draft prepared; footnote B pending." }], "stop");
		});

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			streamFn: stream.streamFn,
			redactSecrets: [secret],
		});
		runtimeRef = runtime;
		const fetchItem = {
			name: "fetch_item",
			label: "fetch_item",
			description: "fetch_item",
			parameters: obj({ id: str() }),
			replay: "safe" as const,
			execute: async () => ({ content: [{ type: "text" as const, text: "item A=42" }], details: {} }),
		};
		const s = runtime.createSession({ id: "s_plan", role: "worker", tools: [fetchItem] });
		const sub = runtime.submit(s.id, "Prepare report");
		runIdRef = sub.runId;
		const run = await runtime.waitForRun(s.id, sub.runId);

		expect(run?.status).toBe("completed");
		expect(run?.outcome).toBe("partial");
		expect(run?.executionFacts?.deliverable).toBe(false);
		expect(run?.executionFacts?.planRemainingSteps).toBe(1);
		expect(run?.executionFacts?.openGaps.some((g) => g.includes("footnote B"))).toBe(true);

		// Turn after steer carried the ephemeral plan view as a trailing view (not prefix, not persisted in DB!)
		const steerTurnReq = stream.requests.find((r) => r.serialized.includes("EXECUTION_PLAN_VIEW"));
		expect(steerTurnReq).toBeDefined();
		expect(steerTurnReq?.messages[1]?.content?.[0]?.text).not.toContain("EXECUTION_PLAN_VIEW");
		const planViewMsg = steerTurnReq?.messages.find((m: any) =>
			String(m?.content?.[0]?.text ?? "").includes("EXECUTION_PLAN_VIEW"),
		);
		expect(planViewMsg?.content?.[0]?.text).toContain("EXECUTION_PLAN_VIEW");
		expect(planViewMsg?.content?.[0]?.text).toContain("source A confirmed");
		expect(runtime.getHistory(s.id).some((m) => JSON.stringify(m.message).includes("EXECUTION_PLAN_VIEW"))).toBe(
			false,
		);

		const savedPlan = runtime.getRunPlan(s.id, sub.runId);
		expect(savedPlan?.revision).toBe(2);
		expect(savedPlan?.facts).toEqual(["source A confirmed", "item A=42"]);
		expect(savedPlan?.steps.find((st) => st.id === "s2")?.status).toBe("dropped");
		expect(JSON.stringify(savedPlan)).not.toContain(secret);
		await runtime.close();

		// Reopen strictly readOnly and confirm plan + facts survived!
		const ro = openRuntime({ dbPath, readOnly: true, defaultModel: fakeModel() }).runtime;
		onTestFinished(() => ro.close());
		expect(ro.getRunPlan(s.id, sub.runId)?.revision).toBe(2);
		expect(ro.getRunFacts(s.id, sub.runId)?.outcome).toBe("partial");
	});

	it("unifies turn budget across auxiliary compaction calls and main turns (never exceeds maxTurns)", async () => {
		const dir = makeTempDir("mb-al-budget-");
		let summaryCalls = 0;
		let mainCalls = 0;
		const streamFn = (_model: any, context: any) => {
			const raw = JSON.stringify(context.messages ?? []);
			const isSummary =
				!Array.isArray(context.tools) &&
				(raw.includes("合并为一份紧凑") || raw.includes("[已有摘要") || raw.includes("结构化摘要"));
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				if (isSummary) {
					summaryCalls++;
					const msg = asstMsg(
						[{ type: "text", text: "关键约束：保持报价 500 元；已读资料 msg:2；待办：继续核验。" }],
						"stop",
					);
					stream.push({ type: "done", reason: "stop", message: msg });
					return;
				}
				mainCalls++;
				const msg = asstMsg(
					[{ type: "toolCall", id: `tc_${mainCalls}`, name: "echo_big", arguments: { n: String(mainCalls) } }],
					"toolUse",
				);
				stream.push({ type: "done", reason: "toolUse", message: msg });
			});
			return stream;
		};

		const smallModel = fakeModel({ contextWindow: 1_200, maxTokens: 512 });
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "budget.db"),
			defaultModel: smallModel,
			streamFn,
		});
		onTestFinished(() => runtime.close());

		const echoBig = {
			name: "echo_big",
			label: "echo_big",
			description: "echo_big",
			parameters: obj({ n: str() }),
			replay: "safe" as const,
			execute: async (_id: string, p: { n: string }) => ({
				content: [{ type: "text" as const, text: `result-${p.n}: ${"长文本资料内容。".repeat(80)}` }],
				details: {},
			}),
		};
		const s = runtime.createSession({ id: "s_bud", tools: [echoBig], enableHistoryRead: true });
		// Seed prior long history so turn 1 triggers budget compaction on the next run!
		for (let i = 0; i < 4; i++) {
			await runtime.waitForRun(
				s.id,
				runtime.submit(s.id, `历史约束${i}：${"背景事实与要求。".repeat(50)}`, {
					limits: { maxTurns: 2, maxToolCalls: 4 },
				}).runId,
			);
		}
		summaryCalls = 0;
		mainCalls = 0;

		const r = await runtime.waitForRun(
			s.id,
			runtime.submit(s.id, `新任务：${"补充说明。".repeat(40)}`, { limits: { maxTurns: 2, maxToolCalls: 4 } }).runId,
		);
		expect(r?.turnsUsed).toBeLessThanOrEqual(2);
		expect(summaryCalls + mainCalls).toBeLessThanOrEqual(2);
		expect(r?.status).toBe("failed");
		expect(r?.limitKind).toBe("max_turns");

		// Standalone createConversationAgent (without externalBudget) still enforces maxTurns!
		let standaloneCalls = 0;
		const ag = createConversationAgent({
			models: createModelRegistry(),
			model: fakeModel(),
			limits: { maxTurns: 1, maxToolCalls: 2 },
			tools: [echoBig],
			streamFn: () => {
				standaloneCalls++;
				const st = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const m = asstMsg([{ type: "toolCall", id: "sc1", name: "echo_big", arguments: { n: "1" } }], "toolUse");
					st.push({ type: "done", reason: "toolUse", message: m });
				});
				return st;
			},
		});
		await ag.prompt("loop");
		expect(standaloneCalls).toBe(1);
	});

	it("never lets a later normal stop mask unrecovered truncated tool calls, while allowing clean recovery and halting repeated truncation", async () => {
		const dir = makeTempDir("mb-al-trunc-");
		let writeCount = 0;
		const writeTool = {
			name: "write_doc",
			label: "write_doc",
			description: "write_doc",
			parameters: obj({ path: str(), content: str() }),
			replay: "never" as const,
			execute: async () => {
				writeCount++;
				return { content: [{ type: "text" as const, text: "written" }], details: {} };
			},
		};

		// Case A: truncated tool call -> next turn falsely says "done" without re-issuing -> MUST NOT be completed/deliverable!
		const sA = makeCapturingStream((idx) => {
			if (idx === 0) {
				return asstMsg(
					[{ type: "toolCall", id: "wt_1", name: "write_doc", arguments: { path: "a.md", content: "half" } }],
					"length",
				);
			}
			return asstMsg([{ type: "text", text: "已写入完成" }], "stop");
		});
		const rtA = openRuntime({
			dbPath: path.join(dir, "ta.db"),
			defaultModel: fakeModel(),
			streamFn: sA.streamFn,
		}).runtime;
		onTestFinished(() => rtA.close());
		const sessA = rtA.createSession({ id: "sa", tools: [writeTool] });
		const rA = await rtA.waitForRun(sessA.id, rtA.submit(sessA.id, "write a.md").runId);
		expect(writeCount).toBe(0);
		expect(rA?.status).toBe("failed");
		expect(rA?.errorSummary).toContain("OUTPUT_TRUNCATED:");
		expect(rA?.executionFacts?.stopCause).toBe("length");
		expect(rA?.executionFacts?.unresolvedTruncatedTools).toEqual([
			'write_doc({"content":"[omitted:4chars]","path":"a.md"})',
		]);
		expect(rA?.executionFacts?.openGaps).toEqual([
			'Unresolved truncated tool call(s): write_doc({"content":"[omitted:4chars]","path":"a.md"})',
		]);
		expect(rA?.executionFacts?.deliverable).toBe(false);
		expect(sA.requests[1].serialized).toContain("stopReason=length");

		// Case B: truncated tool call -> re-issued cleanly on same domain-declared recovery key -> succeeds once!
		const sB = makeCapturingStream((idx) => {
			if (idx === 0) {
				return asstMsg(
					[{ type: "toolCall", id: "wt_b1", name: "write_doc", arguments: { path: "b.md", content: "cut" } }],
					"length",
				);
			}
			if (idx === 1) {
				return asstMsg(
					[{ type: "toolCall", id: "wt_b2", name: "write_doc", arguments: { path: "b.md", content: "full" } }],
					"toolUse",
				);
			}
			return asstMsg([{ type: "text", text: "b.md written cleanly" }], "stop");
		});
		const rtB = openRuntime({
			dbPath: path.join(dir, "tb.db"),
			defaultModel: fakeModel(),
			streamFn: sB.streamFn,
		}).runtime;
		onTestFinished(() => rtB.close());
		const sessB = rtB.createSession({
			id: "sb",
			tools: [{ tool: writeTool, getRecoveryKey: (a) => (a as { path?: string }).path }],
		});
		const rB = await rtB.waitForRun(sessB.id, rtB.submit(sessB.id, "write b.md").runId);
		expect(writeCount).toBe(1);
		expect(rB?.status).toBe("completed");
		expect(rB?.outcome).toBe("ready_for_review");
		expect(rB?.executionFacts?.truncatedTurnCount).toBe(1);
		expect(rB?.executionFacts?.unresolvedTruncatedTools).toEqual([]);
		expect(rB?.executionFacts?.deliverable).toBe(true);

		// Case C: consecutive truncated tool-call turns stop immediately instead of burning maxTurns!
		const sC = makeCapturingStream((idx) =>
			asstMsg(
				[{ type: "toolCall", id: `wt_c${idx}`, name: "write_doc", arguments: { path: "c.md", content: "cut" } }],
				"length",
			),
		);
		const rtC = openRuntime({
			dbPath: path.join(dir, "tc.db"),
			defaultModel: fakeModel(),
			streamFn: sC.streamFn,
		}).runtime;
		onTestFinished(() => rtC.close());
		const sessC = rtC.createSession({ id: "sc", tools: [writeTool], limits: { maxTurns: 8, maxToolCalls: 8 } });
		const rC = await rtC.waitForRun(sessC.id, rtC.submit(sessC.id, "write c.md").runId);
		expect(writeCount).toBe(1);
		expect(sC.requests.length).toBe(2);
		expect(rC?.status).toBe("failed");
		expect(rC?.errorSummary).toBe(OUTPUT_TRUNCATED_ERROR);
		expect(rC?.executionFacts?.stopCause).toBe("length");
	});

	it("blocks repeated identical errors without banning changed args, stops hammering loops cleanly, and allows pagination/external-change/recheck", async () => {
		const dir = makeTempDir("mb-al-prog-");
		let probeCalls = 0;
		const flakyTool = {
			name: "probe_api",
			label: "probe_api",
			description: "probe_api",
			parameters: obj({ target: str() }),
			replay: "never" as const,
			execute: async (_id: string, p: { target: string }) => {
				probeCalls++;
				if (p.target === "bad") {
					return {
						content: [{ type: "text" as const, text: "ERR_BAD_ENDPOINT" }],
						details: { code: "BAD" },
						isError: true,
					};
				}
				return { content: [{ type: "text" as const, text: `OK:${p.target}` }], details: {} };
			},
		};

		// 1. Repeat bad 3x -> 3rd blocked BEFORE executing -> pivot to target="good" succeeds!
		const sPivot = makeCapturingStream((idx) => {
			if (idx <= 2)
				return asstMsg([{ type: "toolCall", id: `p_${idx}`, name: "probe_api", arguments: { target: "bad" } }]);
			if (idx === 3)
				return asstMsg([{ type: "toolCall", id: "p_ok", name: "probe_api", arguments: { target: "good" } }]);
			return asstMsg([{ type: "text", text: "Recovered via good target." }], "stop");
		});
		const rt1 = openRuntime({
			dbPath: path.join(dir, "p1.db"),
			defaultModel: fakeModel(),
			streamFn: sPivot.streamFn,
		}).runtime;
		onTestFinished(() => rt1.close());
		const sess1 = rt1.createSession({ id: "sp1", tools: [flakyTool], limits: { maxTurns: 8, maxToolCalls: 12 } });
		const r1 = await rt1.waitForRun(sess1.id, rt1.submit(sess1.id, "check").runId);
		expect(probeCalls).toBe(3); // 2 bad + 1 good (3rd bad was blocked!)
		// Pivot to target="good" succeeds WITHOUT globally banning probe_api,
		// while factually preserving target="bad" as an unresolved gap for review!
		expect(r1?.status).toBe("completed");
		expect(r1?.outcome).toBe("partial");
		expect(r1?.executionFacts?.deliverable).toBe(false);
		expect(r1?.executionFacts?.unresolvedFailedTools).toEqual(['probe_api({"target":"bad"})']);
		expect(rt1.listEvents(sess1.id, r1?.id).some((e) => e.type === "progress.blocked")).toBe(true);

		// 2. Stuck hammering loop terminates cleanly as no_progress (never burns maxTurns=8)
		probeCalls = 0;
		const sStuck = makeCapturingStream((idx) =>
			asstMsg([{ type: "toolCall", id: `st_${idx}`, name: "probe_api", arguments: { target: "bad" } }]),
		);
		const rt2 = openRuntime({
			dbPath: path.join(dir, "p2.db"),
			defaultModel: fakeModel(),
			streamFn: sStuck.streamFn,
		}).runtime;
		onTestFinished(() => rt2.close());
		const sess2 = rt2.createSession({ id: "sp2", tools: [flakyTool], limits: { maxTurns: 8, maxToolCalls: 12 } });
		const r2 = await rt2.waitForRun(sess2.id, rt2.submit(sess2.id, "stuck").runId);
		expect(probeCalls).toBe(2);
		expect(r2?.status).toBe("failed");
		expect(r2?.errorSummary).toBe(NO_PROGRESS_ERROR);
		expect(r2?.outcome).toBe("blocked");
		expect(r2?.executionFacts?.stopCause).toBe("no_progress");
		expect(sStuck.requests.length).toBeLessThan(8);
		expect(rt2.listEvents(sess2.id, r2?.id).some((e) => e.type === "progress.stopped")).toBe(true);

		// 3. Pagination + external state change + recheck after mutation all pass cleanly!
		let stateIdx = 0;
		const states = ["pending", "running", "done"];
		const pageTool = {
			name: "fetch_page",
			label: "fetch_page",
			description: "fetch_page",
			parameters: obj({ offset: num() }),
			replay: "safe" as const,
			execute: async (_id: string, p: { offset: number }) => ({
				content: [{ type: "text" as const, text: `page-${p.offset}` }],
				details: {},
			}),
		};
		const statusTool = {
			name: "check_job",
			label: "check_job",
			description: "check_job",
			parameters: obj({ id: str() }),
			replay: "safe" as const,
			execute: async () => ({
				content: [{ type: "text" as const, text: states[Math.min(stateIdx++, states.length - 1)] }],
				details: {},
			}),
		};
		const writeStateTool = {
			name: "touch_state",
			label: "touch_state",
			description: "touch_state",
			parameters: obj({ id: str() }),
			replay: "never" as const,
			execute: async () => ({ content: [{ type: "text" as const, text: "updated" }], details: {} }),
		};
		const sGood = makeCapturingStream((idx) => {
			if (idx === 0) return asstMsg([{ type: "toolCall", id: "pg0", name: "fetch_page", arguments: { offset: 0 } }]);
			if (idx === 1)
				return asstMsg([{ type: "toolCall", id: "pg1", name: "fetch_page", arguments: { offset: 100 } }]);
			if (idx === 2)
				return asstMsg([{ type: "toolCall", id: "pg2", name: "fetch_page", arguments: { offset: 200 } }]);
			if (idx === 3) return asstMsg([{ type: "toolCall", id: "cj1", name: "check_job", arguments: { id: "j1" } }]);
			if (idx === 4) return asstMsg([{ type: "toolCall", id: "cj2", name: "check_job", arguments: { id: "j1" } }]);
			if (idx === 5) return asstMsg([{ type: "toolCall", id: "cj3", name: "check_job", arguments: { id: "j1" } }]);
			if (idx === 6) return asstMsg([{ type: "toolCall", id: "ws1", name: "touch_state", arguments: { id: "j1" } }]);
			if (idx === 7) return asstMsg([{ type: "toolCall", id: "cj4", name: "check_job", arguments: { id: "j1" } }]);
			return asstMsg([{ type: "text", text: "all pagination and rechecks succeeded" }], "stop");
		});
		const rt3 = openRuntime({
			dbPath: path.join(dir, "p3.db"),
			defaultModel: fakeModel(),
			streamFn: sGood.streamFn,
		}).runtime;
		onTestFinished(() => rt3.close());
		const sess3 = rt3.createSession({
			id: "sp3",
			tools: [pageTool, statusTool, writeStateTool],
			limits: { maxTurns: 12, maxToolCalls: 16 },
		});
		const r3 = await rt3.waitForRun(sess3.id, rt3.submit(sess3.id, "paginate and poll").runId);
		expect(r3?.status).toBe("completed");
		expect(r3?.outcome).toBe("ready_for_review");
		expect(r3?.executionFacts?.completedToolCount).toBe(8);
		expect(rt3.listEvents(sess3.id, r3?.id).filter((e) => e.type === "progress.blocked")).toHaveLength(0);
	});

	it("marks unresolved tool failures as partial/not-deliverable and unknown effects as blocked", async () => {
		const dir = makeTempDir("mb-al-facts-");
		const tools = [
			{
				name: "fetch_url",
				label: "fetch_url",
				description: "fetch_url",
				parameters: obj({ url: str() }),
				replay: "safe" as const,
				execute: async () => ({
					content: [{ type: "text" as const, text: "HTTP 404" }],
					details: { code: "NOT_FOUND" },
					isError: true,
				}),
			},
			{
				name: "ambig_write",
				label: "ambig_write",
				description: "ambig_write",
				parameters: obj({ id: str() }),
				replay: "never" as const,
				execute: async () => ({
					content: [{ type: "text" as const, text: "connection dropped mid-write" }],
					details: { code: "UNKNOWN_EFFECT" },
					isError: true,
				}),
			},
		];

		let mode: "fail" | "unknown" = "fail";
		let step = 0;
		const stream = makeCapturingStream(() => {
			const idx = step++;
			if (idx === 0) {
				return asstMsg([
					{
						type: "toolCall",
						id: mode === "fail" ? "f1" : "u1",
						name: mode === "fail" ? "fetch_url" : "ambig_write",
						arguments: mode === "fail" ? { url: "https://example.invalid/x" } : { id: "1" },
					},
				]);
			}
			return asstMsg([{ type: "text", text: "finished reporting status" }], "stop");
		});
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "facts.db"),
			defaultModel: fakeModel(),
			streamFn: stream.streamFn,
		});
		onTestFinished(() => runtime.close());
		const s = runtime.createSession({ id: "s_facts", tools });

		mode = "fail";
		step = 0;
		const rFail = await runtime.waitForRun(s.id, runtime.submit(s.id, "fetch x").runId);
		expect(rFail?.status).toBe("completed");
		expect(rFail?.outcome).toBe("partial");
		expect(rFail?.executionFacts?.deliverable).toBe(false);
		expect(rFail?.executionFacts?.unresolvedFailedTools).toEqual(['fetch_url({"url":"https://example.invalid/x"})']);

		mode = "unknown";
		step = 0;
		const rUnk = await runtime.waitForRun(s.id, runtime.submit(s.id, "write 1").runId);
		expect(rUnk?.status).toBe("failed");
		expect(rUnk?.outcome).toBe("blocked");
		expect(rUnk?.executionFacts?.stopCause).toBe("unknown_effect");
		expect(rUnk?.executionFacts?.deliverable).toBe(false);
		expect(rUnk?.executionFacts?.unknownToolCount).toBe(1);
	});

	it("does NOT pre-block mutable real files updated right after 2 identical reads, while stopping pure unchanged loops and resetting on steer", async () => {
		const dir = makeTempDir("mb-al-mutable-");
		const statusFile = path.join(dir, "job-status.txt");
		fs.writeFileSync(statusFile, "STATUS=PENDING\n", "utf8");

		let reads = 0;
		const readStatusFile = {
			name: "read_status",
			label: "read_status",
			description: "read mutable job status file",
			parameters: obj({ path: str() }),
			replay: "safe" as const,
			execute: async (_id: string, p: { path: string }) => {
				reads++;
				return { content: [{ type: "text" as const, text: fs.readFileSync(p.path, "utf8") }], details: {} };
			},
		};

		// (a) Real file changes on disk right between read #2 and read #3 -> 3rd read MUST execute and observe READY!
		let sMutIdx = 0;
		const sMut = makeCapturingStream(() => {
			const i = sMutIdx++;
			if (i === 2) {
				fs.writeFileSync(statusFile, "STATUS=READY\n", "utf8");
			}
			if (i <= 2) {
				return asstMsg([{ type: "toolCall", id: `m_${i}`, name: "read_status", arguments: { path: statusFile } }]);
			}
			return asstMsg([{ type: "text", text: "Observed READY on 3rd read." }], "stop");
		});
		const rtMut = openRuntime({
			dbPath: path.join(dir, "mut.db"),
			defaultModel: fakeModel(),
			streamFn: sMut.streamFn,
		}).runtime;
		onTestFinished(() => rtMut.close());
		const sm = rtMut.createSession({
			id: "s_mut",
			tools: [readStatusFile],
			limits: { maxTurns: 8, maxToolCalls: 12 },
		});
		const rm = await rtMut.waitForRun(sm.id, rtMut.submit(sm.id, "poll file").runId);
		expect(reads).toBe(3);
		expect(rm?.status).toBe("completed");
		expect(rm?.outcome).toBe("ready_for_review");
		expect(sMut.requests[3].serialized).toContain("STATUS=READY");
		expect(rtMut.listEvents(sm.id, rm?.id).filter((e) => e.type === "progress.blocked")).toHaveLength(0);

		// (b) Pure unchanged real file -> warns on #2, stops cleanly after #3 identical observation (3 reqs / 3 execs, NOT 7!)
		const staticFile = path.join(dir, "static.txt");
		fs.writeFileSync(staticFile, "STATUS=FROZEN\n", "utf8");
		reads = 0;
		let sConstIdx = 0;
		const sConst = makeCapturingStream(() => {
			const i = sConstIdx++;
			return asstMsg([{ type: "toolCall", id: `c_${i}`, name: "read_status", arguments: { path: staticFile } }]);
		});
		const rtConst = openRuntime({
			dbPath: path.join(dir, "const.db"),
			defaultModel: fakeModel(),
			streamFn: sConst.streamFn,
		}).runtime;
		onTestFinished(() => rtConst.close());
		const sc = rtConst.createSession({
			id: "s_const",
			tools: [readStatusFile],
			limits: { maxTurns: 7, maxToolCalls: 14 },
		});
		const rc = await rtConst.waitForRun(sc.id, rtConst.submit(sc.id, "poll static").runId);
		expect(reads).toBe(3);
		expect(sConst.requests).toHaveLength(3);
		expect(rc?.status).toBe("failed");
		expect(rc?.executionFacts?.stopCause).toBe("no_progress");
		expect(rc?.executionFacts?.openGaps.length).toBeGreaterThan(0);

		// (c) User steer after 2 identical reads resets the streak cleanly so read #3 does not stop
		reads = 0;
		let runtimeRef: any;
		let runIdRef = "";
		let steered = false;
		let sSteerIdx = 0;
		const sSteer = makeCapturingStream(() => {
			const i = sSteerIdx++;
			if (i === 1 && !steered) {
				steered = true;
				runtimeRef.steer("s_st", "Please re-read after my manual edit.", runIdRef);
			}
			if (i <= 2) {
				return asstMsg([{ type: "toolCall", id: `st_${i}`, name: "read_status", arguments: { path: staticFile } }]);
			}
			return asstMsg([{ type: "text", text: "Completed after steer." }], "stop");
		});
		const rtSteer = openRuntime({
			dbPath: path.join(dir, "steer.db"),
			defaultModel: fakeModel(),
			streamFn: sSteer.streamFn,
		}).runtime;
		runtimeRef = rtSteer;
		onTestFinished(() => rtSteer.close());
		const sst = rtSteer.createSession({
			id: "s_st",
			tools: [readStatusFile],
			limits: { maxTurns: 7, maxToolCalls: 12 },
		});
		const sub = rtSteer.submit(sst.id, "check");
		runIdRef = sub.runId;
		const rst = await rtSteer.waitForRun(sst.id, sub.runId);
		expect(rst?.status).toBe("completed");
		expect(rst?.outcome).toBe("ready_for_review");
		expect(reads).toBe(3);
	});

	it("preserves per-target unresolved gaps (object B success never erases object A failure or truncation)", async () => {
		const dir = makeTempDir("mb-al-targets-");
		const tools = [
			{
				name: "read_doc",
				label: "read_doc",
				description: "read doc by path",
				parameters: obj({ path: str() }),
				replay: "safe" as const,
				execute: async (_id: string, p: { path: string }) => {
					if (p.path === "missing.md") {
						return {
							content: [{ type: "text" as const, text: "NOT_FOUND" }],
							details: { code: "NOT_FOUND" },
							isError: true,
						};
					}
					return { content: [{ type: "text" as const, text: `OK:${p.path}` }], details: {} };
				},
			},
			{
				name: "write_doc",
				label: "write_doc",
				description: "write doc by path",
				parameters: obj({ path: str(), content: str() }),
				replay: "never" as const,
				execute: async (_id: string, p: { path: string }) => ({
					content: [{ type: "text" as const, text: `WROTE:${p.path}` }],
					details: {},
				}),
			},
		];

		// Fail on missing.md, succeed on other.md -> missing.md MUST stay unresolved!
		let idxA = 0;
		const sA = makeCapturingStream(() => {
			const i = idxA++;
			if (i === 0)
				return asstMsg([{ type: "toolCall", id: "r1", name: "read_doc", arguments: { path: "missing.md" } }]);
			if (i === 1)
				return asstMsg([{ type: "toolCall", id: "r2", name: "read_doc", arguments: { path: "other.md" } }]);
			return asstMsg([{ type: "text", text: "Read other.md." }], "stop");
		});
		const rtA = openRuntime({
			dbPath: path.join(dir, "ta.db"),
			defaultModel: fakeModel(),
			streamFn: sA.streamFn,
		}).runtime;
		onTestFinished(() => rtA.close());
		const sa = rtA.createSession({ id: "sa", tools });
		const ra = await rtA.waitForRun(sa.id, rtA.submit(sa.id, "read both").runId);
		expect(ra?.status).toBe("completed");
		expect(ra?.outcome).toBe("partial");
		expect(ra?.executionFacts?.deliverable).toBe(false);
		expect(ra?.executionFacts?.unresolvedFailedTools).toEqual(['read_doc({"path":"missing.md"})']);

		// Truncated write on a.md, complete write on b.md -> a.md MUST stay unresolved!
		let idxB = 0;
		const sB = makeCapturingStream(() => {
			const i = idxB++;
			if (i === 0) {
				return asstMsg(
					[{ type: "toolCall", id: "w1", name: "write_doc", arguments: { path: "a.md", content: "cut" } }],
					"length",
				);
			}
			if (i === 1) {
				return asstMsg([
					{ type: "toolCall", id: "w2", name: "write_doc", arguments: { path: "b.md", content: "ok" } },
				]);
			}
			return asstMsg([{ type: "text", text: "Wrote b.md." }], "stop");
		});
		const rtB = openRuntime({
			dbPath: path.join(dir, "tb.db"),
			defaultModel: fakeModel(),
			streamFn: sB.streamFn,
		}).runtime;
		onTestFinished(() => rtB.close());
		const sb = rtB.createSession({ id: "sb", tools });
		const rb = await rtB.waitForRun(sb.id, rtB.submit(sb.id, "write both").runId);
		expect(rb?.status).toBe("failed");
		expect(rb?.executionFacts?.stopCause).toBe("length");
		expect(rb?.executionFacts?.unresolvedTruncatedTools).toEqual([
			'write_doc({"content":"[omitted:3chars]","path":"a.md"})',
		]);
		expect(rb?.executionFacts?.deliverable).toBe(false);
	});

	it("reports exact physical providerRequestsUsed alongside logical turnsUsed across maxTurns=1/2/3 and cross-process resume", async () => {
		const dir = makeTempDir("mb-al-bill-");
		const ping = {
			name: "ping",
			label: "ping",
			description: "ping",
			parameters: obj({ n: str() }),
			replay: "safe" as const,
			execute: async () => ({ content: [{ type: "text" as const, text: "pong" }], details: {} }),
		};

		const runBudgetCase = async (maxTurns: number, finishOnRetry: boolean) => {
			let physicalReqs = 0;
			let summaryReqs = 0;
			let overflowedOnce = false;
			const streamFn = (_m: any, ctx: any) => {
				physicalReqs++;
				const raw = JSON.stringify(ctx.messages ?? []);
				const isSummary = raw.includes("合并为一份紧凑、准确、客观的中文结构化摘要");
				const st = createAssistantMessageEventStream();
				queueMicrotask(() => {
					if (isSummary) {
						summaryReqs++;
						st.push({
							type: "done",
							reason: "stop",
							message: asstMsg([{ type: "text", text: "摘要：保留前序预算约束与引用。" }], "stop"),
						});
						return;
					}
					if (!overflowedOnce) {
						overflowedOnce = true;
						st.push({
							type: "error",
							reason: "error",
							error: {
								...asstMsg([{ type: "text", text: "" }], "error"),
								errorMessage: "Your input exceeds the context window of this model",
							},
						});
						return;
					}
					if (finishOnRetry && physicalReqs >= 4) {
						st.push({
							type: "done",
							reason: "stop",
							message: asstMsg([{ type: "text", text: "recovered" }], "stop"),
						});
						return;
					}
					st.push({
						type: "done",
						reason: "toolUse",
						message: asstMsg([
							{
								type: "toolCall",
								id: `p_${physicalReqs}`,
								name: "ping",
								arguments: { n: String(physicalReqs) },
							},
						]),
					});
				});
				return st;
			};
			const dbPath = path.join(dir, `b_${maxTurns}.db`);
			const { runtime } = openRuntime({ dbPath, defaultModel: fakeModel(), streamFn });
			const s = runtime.createSession({ id: `s_${maxTurns}`, tools: [ping], enableHistoryRead: true });
			for (let i = 0; i < 6; i++) {
				overflowedOnce = true;
				await runtime.waitForRun(
					s.id,
					runtime.submit(s.id, `前序记录${i}：${"背景事实与约束。".repeat(80)}`, {
						limits: { maxTurns: 1, maxToolCalls: 2 },
					}).runId,
				);
			}
			physicalReqs = 0;
			summaryReqs = 0;
			overflowedOnce = false;
			const r = await runtime.waitForRun(
				s.id,
				runtime.submit(s.id, `最终请求：${"补充。".repeat(40)}`, { limits: { maxTurns, maxToolCalls: 4 } }).runId,
			);
			await runtime.close();
			return { r: r!, physicalReqs, summaryReqs };
		};

		// maxTurns=1: overflow on main#1 (turn 1), summary skipped (no turn budget left), no reduction -> no retry!
		// So turns=1/1 AND physical=1!
		const c1 = await runBudgetCase(1, false);
		expect(c1.summaryReqs).toBe(0);
		expect(c1.r.turnsUsed).toBe(1);
		expect(c1.r.providerRequestsUsed).toBe(c1.physicalReqs);
		expect(c1.physicalReqs).toBe(1);
		expect(c1.r.executionFacts?.providerRequestsUsed).toBe(1);
		expect(c1.r.status).toBe("failed");
		expect(c1.r.errorSummary).toContain("CONTEXT_OVERFLOW:");

		// maxTurns=2: main#1 overflow (turn 1) + summary (turn 2) + 1x overflow retry (exempted) -> stops at max_turns, turns=2/2, physical=3
		const c2 = await runBudgetCase(2, false);
		expect(c2.summaryReqs).toBe(1);
		expect(c2.r.turnsUsed).toBe(2);
		expect(c2.r.providerRequestsUsed).toBe(c2.physicalReqs);
		expect(c2.physicalReqs).toBe(3);
		expect(c2.r.status).toBe("failed");
		expect(c2.r.limitKind).toBe("max_turns");

		// maxTurns=3: main#1 overflow (turn 1) + summary (turn 2) + 1x retry(toolUse) + main#2(stop, turn 3) -> completes cleanly!
		const c3 = await runBudgetCase(3, true);
		expect(c3.summaryReqs).toBe(1);
		expect(c3.r.turnsUsed).toBe(3);
		expect(c3.r.providerRequestsUsed).toBe(c3.physicalReqs);
		expect(c3.physicalReqs).toBe(4);
		expect(c3.r.status).toBe("completed");
		expect(c3.r.outcome).toBe("ready_for_review");

		// Cross-process reopen after waiting_input preserves both turnsUsed and providerRequestsUsed
		const xDb = path.join(dir, "xproc.db");
		const xStream = (stepBox: { n: number }) => () => {
			stepBox.n++;
			const st = createAssistantMessageEventStream();
			queueMicrotask(() => {
				if (stepBox.n === 1) {
					st.push({
						type: "done",
						reason: "toolUse",
						message: asstMsg([
							{ type: "toolCall", id: "ak", name: "ask_user", arguments: { question: "which?" } },
						]),
					});
					return;
				}
				st.push({ type: "done", reason: "stop", message: asstMsg([{ type: "text", text: "confirmed" }], "stop") });
			});
			return st;
		};
		const box = { n: 0 };
		const rtX1 = openRuntime({ dbPath: xDb, defaultModel: fakeModel(), streamFn: xStream(box) }).runtime;
		const sx = rtX1.createSession({ id: "sx", tools: [ping], limits: { maxTurns: 4, maxToolCalls: 4 } });
		const subX = rtX1.submit(sx.id, "ask then finish");
		const wX = await rtX1.waitForRun(sx.id, subX.runId);
		expect(wX?.status).toBe("waiting_input");
		expect(wX?.turnsUsed).toBe(1);
		expect(wX?.providerRequestsUsed).toBe(1);
		await rtX1.close();

		const rtX2 = openRuntime({ dbPath: xDb, defaultModel: fakeModel(), streamFn: xStream(box) }).runtime;
		onTestFinished(() => rtX2.close());
		const ask = rtX2.getPendingRequests(sx.id)[0];
		rtX2.answer(sx.id, ask.id, "option-B");
		const doneX = await rtX2.waitForRun(sx.id, subX.runId);
		expect(doneX?.status).toBe("completed");
		expect(doneX?.turnsUsed).toBe(2);
		expect(doneX?.providerRequestsUsed).toBe(2);
		expect(doneX?.executionFacts?.providerRequestsUsed).toBe(2);
	});

	it("public-entry complex delegation example: plan creation -> steer replan preserving facts (positive) vs plan claiming done without tool (negative)", async () => {
		const dir = makeTempDir("mb-al-complex-");
		let checkedPrices = false;
		const fetchPrices = {
			name: "fetch_prices",
			label: "fetch_prices",
			description: "fetch vendor prices",
			parameters: obj({ vendor: str() }),
			replay: "safe" as const,
			execute: async (_id: string, p: { vendor: string }) => {
				checkedPrices = true;
				return { content: [{ type: "text" as const, text: `${p.vendor}=120` }], details: {} };
			},
		};
		const saveBrief = {
			name: "save_brief",
			label: "save_brief",
			description: "save final brief",
			parameters: obj({ path: str(), body: str() }),
			replay: "never" as const,
			execute: async (_id: string, p: { path: string }) => ({
				content: [{ type: "text" as const, text: `SAVED:${p.path}` }],
				details: {},
			}),
		};

		// Positive: stub models scripted replanning after user steer; Runtime enforces persistence, steer view, and factual completion.
		let rtPos: any;
		let runPosId = "";
		let steeredPos = false;
		let posIdx = 0;
		const sPos = makeCapturingStream(() => {
			const i = posIdx++;
			if (i === 0) {
				return asstMsg([
					{
						type: "toolCall",
						id: "p1",
						name: PLAN_UPDATE_TOOL_NAME,
						arguments: {
							goal: "Compare vendor A and export PDF + HTML",
							steps: [
								{ id: "s1", title: "Fetch vendor A price", status: "in_progress" },
								{ id: "s2", title: "Export PDF", status: "pending" },
								{ id: "s3", title: "Save HTML brief", status: "pending" },
							],
						},
					},
				]);
			}
			if (i === 1) {
				if (!steeredPos) {
					steeredPos = true;
					rtPos.steer("s_pos", "Drop PDF export; only save brief.md.", runPosId);
				}
				return asstMsg([{ type: "toolCall", id: "fp1", name: "fetch_prices", arguments: { vendor: "A" } }]);
			}
			if (i === 2) {
				return asstMsg([
					{
						type: "toolCall",
						id: "p2",
						name: PLAN_UPDATE_TOOL_NAME,
						arguments: {
							goal: "Fetch vendor A price and save brief.md",
							facts: ["vendor A=120"],
							steps: [
								{ id: "s1", title: "Fetch vendor A price", status: "done" },
								{ id: "s2", title: "Export PDF", status: "dropped", note: "removed by user steer" },
								{ id: "s3", title: "Save brief.md", status: "in_progress" },
							],
						},
					},
				]);
			}
			if (i === 3) {
				return asstMsg([
					{ type: "toolCall", id: "sb1", name: "save_brief", arguments: { path: "brief.md", body: "A=120" } },
				]);
			}
			if (i === 4) {
				return asstMsg([
					{
						type: "toolCall",
						id: "p3",
						name: PLAN_UPDATE_TOOL_NAME,
						arguments: {
							goal: "Fetch vendor A price and save brief.md",
							facts: ["vendor A=120", "brief.md saved"],
							steps: [
								{ id: "s1", title: "Fetch vendor A price", status: "done" },
								{ id: "s2", title: "Export PDF", status: "dropped", note: "removed by user steer" },
								{ id: "s3", title: "Save brief.md", status: "done" },
							],
						},
					},
				]);
			}
			return asstMsg([{ type: "text", text: "Vendor A is 120; brief.md saved; PDF skipped per request." }], "stop");
		});
		rtPos = openRuntime({
			dbPath: path.join(dir, "pos.db"),
			defaultModel: fakeModel(),
			streamFn: sPos.streamFn,
		}).runtime;
		onTestFinished(() => rtPos.close());
		const sp = rtPos.createSession({
			id: "s_pos",
			role: "worker",
			tools: [fetchPrices, saveBrief],
			limits: { maxTurns: 8, maxToolCalls: 10 },
		});
		const subP = rtPos.submit(sp.id, "Compare vendor A and export PDF + HTML");
		runPosId = subP.runId;
		const rPos = await rtPos.waitForRun(sp.id, subP.runId);
		expect(checkedPrices).toBe(true);
		expect(rPos?.status).toBe("completed");
		expect(rPos?.outcome).toBe("ready_for_review");
		expect(rPos?.executionFacts?.deliverable).toBe(true);
		expect(rPos?.executionFacts?.completedToolCount).toBe(2);
		expect(rtPos.getRunPlan(sp.id, subP.runId)?.facts).toEqual(["vendor A=120", "brief.md saved"]);
		expect(rtPos.getRunPlan(sp.id, subP.runId)?.steps.find((st: any) => st.id === "s2")?.status).toBe("dropped");

		// Negative control: stub ONLY marks plan "done" with NO business tool executed and empty text -> Runtime rejects as failed!
		let negIdx = 0;
		const sNeg = makeCapturingStream(() => {
			const i = negIdx++;
			if (i === 0) {
				return asstMsg([
					{
						type: "toolCall",
						id: "np1",
						name: PLAN_UPDATE_TOOL_NAME,
						arguments: {
							goal: "Save brief.md",
							steps: [{ id: "s1", title: "Save brief.md", status: "done" }],
						},
					},
				]);
			}
			return asstMsg([{ type: "text", text: "" }], "stop");
		});
		const rtNeg = openRuntime({
			dbPath: path.join(dir, "neg.db"),
			defaultModel: fakeModel(),
			streamFn: sNeg.streamFn,
		}).runtime;
		onTestFinished(() => rtNeg.close());
		const sn = rtNeg.createSession({ id: "s_neg", role: "worker", tools: [fetchPrices, saveBrief] });
		const rNeg = await rtNeg.waitForRun(sn.id, rtNeg.submit(sn.id, "Save brief.md").runId);
		expect(rNeg?.status).toBe("failed");
		expect(rNeg?.outcome).toBe("failed");
		expect(rNeg?.executionFacts?.completedToolCount).toBe(0);
		expect(rNeg?.executionFacts?.deliverable).toBe(false);
	});

	it("proves compaction + main call share exact maxTurns=2 cap (never runs a 3rd request)", async () => {
		const dir = makeTempDir("mb-al-bud-exact-");
		let summaryCalls = 0;
		let mainCalls = 0;
		let overflowedOnce = false;
		const streamFn = (_model: any, context: any) => {
			const msgs: any[] = context.messages ?? [];
			const raw = JSON.stringify(msgs);
			const isSummary = raw.includes("合并为一份紧凑、准确、客观的中文结构化摘要");
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				if (isSummary) {
					summaryCalls++;
					stream.push({
						type: "done",
						reason: "stop",
						message: asstMsg(
							[
								{
									type: "text",
									text: "关键约束：保持报价 500 元；已读前序背景资料（详见原引用），后续仅继续处理当前最新请求。",
								},
							],
							"stop",
						),
					});
					return;
				}
				mainCalls++;
				if (!overflowedOnce && mainCalls === 1) {
					overflowedOnce = true;
					const err = {
						...asstMsg([{ type: "text", text: "" }], "error"),
						errorMessage: "Your input exceeds the context window of this model",
					};
					stream.push({ type: "error", reason: "error", error: err });
					return;
				}
				stream.push({
					type: "done",
					reason: "toolUse",
					message: asstMsg(
						[{ type: "toolCall", id: `m_${mainCalls}`, name: "echo_x", arguments: { n: String(mainCalls) } }],
						"toolUse",
					),
				});
			});
			return stream;
		};
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "bud-exact.db"),
			defaultModel: fakeModel({ contextWindow: 128_000, maxTokens: 4_096 }),
			streamFn,
		});
		onTestFinished(() => runtime.close());
		const echoX = {
			name: "echo_x",
			label: "echo_x",
			description: "echo_x",
			parameters: obj({ n: str() }),
			replay: "safe" as const,
			execute: async (_id: string, p: { n: string }) => ({
				content: [{ type: "text" as const, text: `out-${p.n}: ok` }],
				details: {},
			}),
		};
		const s = runtime.createSession({ id: "s_be", tools: [echoX], enableHistoryRead: true });
		for (let i = 0; i < 6; i++) {
			overflowedOnce = true;
			await runtime.waitForRun(
				s.id,
				runtime.submit(s.id, `前序回合${i}：${"背景约束与事实说明。".repeat(80)}`, {
					limits: { maxTurns: 1, maxToolCalls: 2 },
				}).runId,
			);
		}
		summaryCalls = 0;
		mainCalls = 0;
		overflowedOnce = false;
		const r = await runtime.waitForRun(
			s.id,
			runtime.submit(s.id, `超限回合：${"新增约束。".repeat(40)}`, { limits: { maxTurns: 2, maxToolCalls: 4 } })
				.runId,
		);
		expect(summaryCalls).toBe(1);
		// Overflow retry shares the same logical turn slot; summary took 1 turn, main turn took 1 turn -> total 2/2!
		expect(r?.turnsUsed).toBe(2);
		expect(r?.status).toBe("failed");
		expect(r?.limitKind).toBe("max_turns");
	});

	it("re-surfaces active execution plan right after context compaction", async () => {
		const dir = makeTempDir("mb-al-plan-compact-");
		let mainIdx = 0;
		let sawPlanAfterCompact = false;
		let compactedSeen = false;
		let overflowNext = false;
		const streamFn = (_model: any, context: any) => {
			const msgs: any[] = context.messages ?? [];
			const raw = JSON.stringify(msgs);
			const isSummary = raw.includes("合并为一份紧凑、准确、客观的中文结构化摘要");
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				if (isSummary) {
					compactedSeen = true;
					stream.push({
						type: "done",
						reason: "stop",
						message: asstMsg([{ type: "text", text: "摘要：保留核心目标与引用 msg:2。" }], "stop"),
					});
					return;
				}
				if (compactedSeen && raw.includes("EXECUTION_PLAN_VIEW") && raw.includes("after_compaction")) {
					sawPlanAfterCompact = true;
				}
				const i = mainIdx++;
				if (i === 0) {
					stream.push({
						type: "done",
						reason: "toolUse",
						message: asstMsg([
							{
								type: "toolCall",
								id: "pc_1",
								name: PLAN_UPDATE_TOOL_NAME,
								arguments: {
									goal: "Analyze large docs",
									facts: ["doc1 verified"],
									steps: [{ id: "s1", title: "Finish analysis", status: "in_progress" }],
								},
							},
						]),
					});
					return;
				}
				if (i === 1 && overflowNext) {
					overflowNext = false;
					const err = {
						...asstMsg([{ type: "text", text: "" }], "error"),
						errorMessage: "Your input exceeds the context window of this model",
					};
					stream.push({ type: "error", reason: "error", error: err });
					return;
				}
				if (i === 2) {
					stream.push({
						type: "done",
						reason: "toolUse",
						message: asstMsg([{ type: "toolCall", id: "rd_1", name: "read_small", arguments: { id: "1" } }]),
					});
					return;
				}
				stream.push({
					type: "done",
					reason: "stop",
					message: asstMsg([{ type: "text", text: "done" }], "stop"),
				});
			});
			return stream;
		};
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "plan-compact.db"),
			defaultModel: fakeModel({ contextWindow: 128_000, maxTokens: 4_096 }),
			streamFn,
		});
		onTestFinished(() => runtime.close());
		const readSmall = {
			name: "read_small",
			label: "read_small",
			description: "read_small",
			parameters: obj({ id: str() }),
			replay: "safe" as const,
			execute: async (_id: string, p: { id: string }) => ({
				content: [{ type: "text" as const, text: `DOC-${p.id}: ok` }],
				details: {},
			}),
		};
		const s = runtime.createSession({ id: "s_pc", role: "worker", tools: [readSmall], enableHistoryRead: true });
		for (let i = 0; i < 4; i++) {
			overflowNext = false;
			await runtime.waitForRun(
				s.id,
				runtime.submit(s.id, `前序背景${i}：${"非可折叠约束条件。".repeat(90)}`, {
					limits: { maxTurns: 1, maxToolCalls: 2 },
				}).runId,
			);
		}
		mainIdx = 0;
		compactedSeen = false;
		sawPlanAfterCompact = false;
		overflowNext = true;
		const r = await runtime.waitForRun(
			s.id,
			runtime.submit(s.id, "Analyze", { limits: { maxTurns: 8, maxToolCalls: 8 } }).runId,
		);
		expect(compactedSeen).toBe(true);
		expect(sawPlanAfterCompact).toBe(true);
		expect(r?.executionFacts?.planRevision).toBe(1);
	});

	it("upgrades a schema v5 database cleanly in place to v6", async () => {
		const dir = makeTempDir("mb-al-mig-");
		const dbPath = path.join(dir, "v5.db");
		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO schema_meta VALUES ('schema_version', '5');
			CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, system_prompt TEXT, role TEXT, parent_session_id TEXT, origin_message_id INTEGER, origin_run_id TEXT, model_provider TEXT NOT NULL, model_id TEXT NOT NULL, model_api TEXT NOT NULL, model_base_url TEXT, active_run_id TEXT, next_seq INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
			CREATE TABLE runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, epoch INTEGER NOT NULL, status TEXT NOT NULL, prompt_text TEXT NOT NULL, result_text TEXT, error_summary TEXT, turns_used INTEGER NOT NULL DEFAULT 0, tool_calls_used INTEGER NOT NULL DEFAULT 0, max_turns INTEGER NOT NULL, max_tool_calls INTEGER NOT NULL, limit_kind TEXT, limit_used INTEGER, limit_max INTEGER, cancel_requested INTEGER NOT NULL DEFAULT 0, source_event_id INTEGER, origin_message_id INTEGER, origin_run_id TEXT, trigger_chain_id TEXT, input_kind TEXT NOT NULL DEFAULT 'user', created_at INTEGER NOT NULL, started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER);
			CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT, seq INTEGER NOT NULL, role TEXT NOT NULL, tool_call_id TEXT, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
			CREATE TABLE run_inputs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, epoch INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, consumed_at INTEGER, sent_at INTEGER, discarded_at INTEGER);
			CREATE TABLE pending_requests (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, epoch INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, prompt TEXT NOT NULL, options_json TEXT, tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, args_hash TEXT, args_summary_json TEXT, resource_version TEXT, response_text TEXT, decision_note TEXT, result_message_id INTEGER, expires_at INTEGER, created_at INTEGER NOT NULL, resolved_at INTEGER, consumed_at INTEGER);
			CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT, seq INTEGER NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
			CREATE TABLE tool_executions (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, args_hash TEXT NOT NULL, args_summary_json TEXT, replay_policy TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, is_error INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER, approval_id TEXT, result_message_id INTEGER, error_summary TEXT, recovery_note TEXT, retry_allowed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(run_id, tool_call_id));
			CREATE TABLE session_summaries (session_id TEXT PRIMARY KEY, summary_text TEXT NOT NULL, covered_up_to_message_id INTEGER NOT NULL, source_model TEXT NOT NULL, covered_refs_json TEXT NOT NULL DEFAULT '[]', revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
			INSERT INTO sessions (id, model_provider, model_id, model_api, next_seq, created_at, updated_at) VALUES ('old_s', 'fake', 'm', 'openai-completions', 2, 1, 1);
			INSERT INTO runs (id, session_id, epoch, status, prompt_text, result_text, max_turns, max_tool_calls, input_kind, created_at, updated_at) VALUES ('old_r', 'old_s', 1, 'completed', 'hi', 'hello', 8, 16, 'user', 1, 1);
		`);
		db.close();

		const { runtime } = openRuntime({ dbPath, defaultModel: fakeModel() });
		onTestFinished(() => runtime.close());
		expect(runtime.getRun("old_s", "old_r")?.resultText).toBe("hello");
		expect(runtime.getRunPlan("old_s", "old_r")).toBeUndefined();
		expect(fs.existsSync(dbPath)).toBe(true);
	});

	it("detects alternating A->B->A->B unchanged cycles (warn-only) and includes anti-persistence reminder note", async () => {
		const dir = makeTempDir("mb-al-abab-");
		const tools = [
			{
				name: "read_a",
				label: "read_a",
				description: "read a",
				parameters: obj({}),
				replay: "safe" as const,
				execute: async () => ({ content: [{ type: "text" as const, text: "CONST_A" }], details: {} }),
			},
			{
				name: "read_b",
				label: "read_b",
				description: "read b",
				parameters: obj({}),
				replay: "safe" as const,
				execute: async () => ({ content: [{ type: "text" as const, text: "CONST_B" }], details: {} }),
			},
		];
		const stream = makeCapturingStream((idx) => {
			if (idx === 0 || idx === 2)
				return asstMsg([{ type: "toolCall", id: `a_${idx}`, name: "read_a", arguments: {} }]);
			if (idx === 1 || idx === 3)
				return asstMsg([{ type: "toolCall", id: `b_${idx}`, name: "read_b", arguments: {} }]);
			return asstMsg([{ type: "text", text: "stopped alternating and summarized" }], "stop");
		});
		const { runtime } = openRuntime({
			dbPath: path.join(dir, "abab.db"),
			defaultModel: fakeModel(),
			streamFn: stream.streamFn,
		});
		onTestFinished(() => runtime.close());
		const s = runtime.createSession({ id: "s_abab", tools, limits: { maxTurns: 8, maxToolCalls: 12 } });
		const sub = runtime.submit(s.id, "inspect");
		const run = await runtime.waitForRun(s.id, sub.runId);
		expect(run?.status).toBe("completed");
		expect(run?.outcome).toBe("ready_for_review");
		const warnings = runtime.listEvents(s.id, sub.runId).filter((e) => e.type === "progress.warning");
		expect(warnings.some((w) => w.payload.reason === "abab_cycle")).toBe(true);
		expect(stream.requests[4].serialized).toContain("alternating A→B→A→B cycle");
		expect(stream.requests[4].serialized).toContain("do not save into long-term memory");
	});

	it("grants one bounded retry on empty post-tool user reply (respects maxTurns and fails on 2nd empty)", async () => {
		const dir = makeTempDir("mb-al-empty-retry-");
		const tool = {
			name: "calc_item",
			label: "calc_item",
			description: "calc",
			parameters: obj({ x: num() }),
			replay: "safe" as const,
			execute: async (_id: string, p: { x: number }) => ({
				content: [{ type: "text" as const, text: `VAL=${p.x * 2}` }],
				details: {},
			}),
		};

		// Case 1: recovers on the single bounded retry
		let s1Idx = 0;
		const sRec = makeCapturingStream(() => {
			const i = s1Idx++;
			if (i === 0) return asstMsg([{ type: "toolCall", id: "c1", name: "calc_item", arguments: { x: 21 } }]);
			if (i === 1) return asstMsg([{ type: "text", text: "" }], "stop");
			return asstMsg([{ type: "text", text: "Result is 42." }], "stop");
		});
		const rt1 = openRuntime({
			dbPath: path.join(dir, "er1.db"),
			defaultModel: fakeModel(),
			streamFn: sRec.streamFn,
		}).runtime;
		onTestFinished(() => rt1.close());
		const ss1 = rt1.createSession({ id: "ss1", tools: [tool], limits: { maxTurns: 5, maxToolCalls: 5 } });
		const r1 = await rt1.waitForRun(ss1.id, rt1.submit(ss1.id, "double 21").runId);
		expect(r1?.status).toBe("completed");
		expect(r1?.outcome).toBe("ready_for_review");
		expect(r1?.resultText).toBe("Result is 42.");
		expect(r1?.turnsUsed).toBe(3);
		expect(sRec.requests[2].serialized).toContain("Previous response was empty after tool execution completed");

		// Case 2: maxTurns=2 leaves NO room for retry -> fails immediately without exceeding budget
		let s2Idx = 0;
		const sCap = makeCapturingStream(() => {
			const i = s2Idx++;
			if (i === 0) return asstMsg([{ type: "toolCall", id: "c2", name: "calc_item", arguments: { x: 5 } }]);
			return asstMsg([{ type: "text", text: "" }], "stop");
		});
		const rt2 = openRuntime({
			dbPath: path.join(dir, "er2.db"),
			defaultModel: fakeModel(),
			streamFn: sCap.streamFn,
		}).runtime;
		onTestFinished(() => rt2.close());
		const ss2 = rt2.createSession({ id: "ss2", tools: [tool], limits: { maxTurns: 2, maxToolCalls: 5 } });
		const r2 = await rt2.waitForRun(ss2.id, rt2.submit(ss2.id, "double 5").runId);
		expect(r2?.status).toBe("failed");
		expect(r2?.outcome).toBe("partial");
		expect(r2?.executionFacts?.stopCause).toBe("empty_response");
		expect(r2?.turnsUsed).toBe(2);
		expect(sCap.requests).toHaveLength(2);
	});

	it("preserves hard max_tool_calls limit over progress guard (both 2x identical ok and 2x identical fail)", async () => {
		const dir = makeTempDir("mb-al-limprio-");
		let okExecs = 0;
		let failExecs = 0;
		const readOk = {
			name: "read_ok",
			label: "read_ok",
			description: "ok",
			parameters: obj({ p: str() }),
			replay: "safe" as const,
			execute: async () => {
				okExecs++;
				return { content: [{ type: "text" as const, text: "SAME" }], details: {} };
			},
		};
		const mutFail = {
			name: "mut_fail",
			label: "mut_fail",
			description: "fail",
			parameters: obj({ p: str() }),
			replay: "never" as const,
			execute: async () => {
				failExecs++;
				return {
					content: [{ type: "text" as const, text: "FAIL" }],
					details: { code: "PERM" },
					isError: true,
				};
			},
		};

		let iOk = 0;
		const sOk = makeCapturingStream(() =>
			asstMsg([{ type: "toolCall", id: `ok_${iOk++}`, name: "read_ok", arguments: { p: "x" } }]),
		);
		const rtOk = openRuntime({
			dbPath: path.join(dir, "lo.db"),
			defaultModel: fakeModel(),
			streamFn: sOk.streamFn,
		}).runtime;
		onTestFinished(() => rtOk.close());
		const so = rtOk.createSession({ id: "so", tools: [readOk], limits: { maxTurns: 8, maxToolCalls: 2 } });
		const ro = await rtOk.waitForRun(so.id, rtOk.submit(so.id, "read thrice").runId);
		expect(okExecs).toBe(2);
		expect(ro?.status).toBe("failed");
		expect(ro?.limitKind).toBe("max_tool_calls");
		expect(ro?.limitUsed).toBe(2);
		expect(ro?.limitMax).toBe(2);
		expect(rtOk.listEvents(so.id, ro?.id).some((e) => e.type === "run.limit_reached")).toBe(true);
		expect(rtOk.listEvents(so.id, ro?.id).some((e) => e.type === "progress.stopped")).toBe(false);

		let iFail = 0;
		const sFail = makeCapturingStream(() =>
			asstMsg([{ type: "toolCall", id: `fl_${iFail++}`, name: "mut_fail", arguments: { p: "y" } }]),
		);
		const rtFail = openRuntime({
			dbPath: path.join(dir, "lf.db"),
			defaultModel: fakeModel(),
			streamFn: sFail.streamFn,
		}).runtime;
		onTestFinished(() => rtFail.close());
		const sf = rtFail.createSession({ id: "sf", tools: [mutFail], limits: { maxTurns: 8, maxToolCalls: 2 } });
		const rf = await rtFail.waitForRun(sf.id, rtFail.submit(sf.id, "fail thrice").runId);
		expect(failExecs).toBe(2);
		expect(rf?.status).toBe("failed");
		expect(rf?.limitKind).toBe("max_tool_calls");
		expect(rf?.limitUsed).toBe(2);
		expect(rf?.limitMax).toBe(2);
		expect(rtFail.listEvents(sf.id, rf?.id).some((e) => e.type === "run.limit_reached")).toBe(true);
	});

	it("allows 3rd read after 2x NOT_FOUND when file is created externally, preserves same-batch failure gaps, and avoids hard-forcing partial on stale pre-steer plan", async () => {
		const dir = makeTempDir("mb-al-inc-");
		const lateFile = path.join(dir, "late.md");
		const presentFile = path.join(dir, "present.md");
		fs.writeFileSync(presentFile, "PRESENT_OK\n", "utf8");

		const readReal = {
			name: "read_real",
			label: "read_real",
			description: "read real file",
			parameters: obj({ path: str() }),
			replay: "safe" as const,
			execute: async (_id: string, p: { path: string }) => {
				if (!fs.existsSync(p.path)) {
					return {
						content: [{ type: "text" as const, text: "ENOENT" }],
						details: { code: "NOT_FOUND" },
						isError: true,
					};
				}
				return { content: [{ type: "text" as const, text: fs.readFileSync(p.path, "utf8") }], details: {} };
			},
		};

		// 1. 2x NOT_FOUND -> file created externally -> 3rd read succeeds and clears gap!
		let sLateIdx = 0;
		const sLate = makeCapturingStream(() => {
			const i = sLateIdx++;
			if (i === 2) {
				fs.writeFileSync(lateFile, "CREATED_ON_TIME\n", "utf8");
			}
			if (i <= 2) {
				return asstMsg([{ type: "toolCall", id: `lt_${i}`, name: "read_real", arguments: { path: lateFile } }]);
			}
			return asstMsg([{ type: "text", text: "Found CREATED_ON_TIME." }], "stop");
		});
		const rtLate = openRuntime({
			dbPath: path.join(dir, "late.db"),
			defaultModel: fakeModel(),
			streamFn: sLate.streamFn,
		}).runtime;
		onTestFinished(() => rtLate.close());
		const sl = rtLate.createSession({ id: "sl", tools: [readReal], limits: { maxTurns: 8, maxToolCalls: 8 } });
		const rl = await rtLate.waitForRun(sl.id, rtLate.submit(sl.id, "wait for late.md").runId);
		expect(rl?.status).toBe("completed");
		expect(rl?.outcome).toBe("ready_for_review");
		expect(rl?.executionFacts?.unresolvedFailedTools).toEqual([]);
		expect(sLate.requests[3].serialized).toContain("CREATED_ON_TIME");

		// 2. Same-batch parallel [missing, present] keeps missing unresolved even though present succeeded in same batch!
		let sBatchIdx = 0;
		const missingBatch = path.join(dir, "absent.md");
		const sBatch = makeCapturingStream(() => {
			const i = sBatchIdx++;
			if (i === 0) {
				return asstMsg([
					{ type: "toolCall", id: "sb_m", name: "read_real", arguments: { path: missingBatch } },
					{ type: "toolCall", id: "sb_p", name: "read_real", arguments: { path: presentFile } },
				]);
			}
			return asstMsg([{ type: "text", text: "Read present; absent missing." }], "stop");
		});
		const rtBatch = openRuntime({
			dbPath: path.join(dir, "batch.db"),
			defaultModel: fakeModel(),
			streamFn: sBatch.streamFn,
		}).runtime;
		onTestFinished(() => rtBatch.close());
		const sb = rtBatch.createSession({ id: "sb", tools: [readReal] });
		const rb = await rtBatch.waitForRun(sb.id, rtBatch.submit(sb.id, "read both").runId);
		expect(rb?.status).toBe("completed");
		expect(rb?.outcome).toBe("partial");
		expect(rb?.executionFacts?.deliverable).toBe(false);
		expect(rb?.executionFacts?.unresolvedFailedTools).toHaveLength(1);
		expect(rb?.executionFacts?.unresolvedFailedTools[0]).toContain("absent.md");

		// 3. Stale 2-step plan after user steer drops step 2 without calling plan_update again -> ready_for_review + stale-plan note!
		let rtStale: any;
		let runStaleId = "";
		let steeredStale = false;
		let stIdx = 0;
		const sStale = makeCapturingStream(() => {
			const i = stIdx++;
			if (i === 0) {
				return asstMsg([
					{
						type: "toolCall",
						id: "sp_1",
						name: PLAN_UPDATE_TOOL_NAME,
						arguments: {
							goal: "Do step 1 and step 2",
							steps: [
								{ id: "s1", title: "Read present.md", status: "done" },
								{ id: "s2", title: "Extra optional step", status: "pending" },
							],
						},
					},
				]);
			}
			if (i === 1) {
				if (!steeredStale) {
					steeredStale = true;
					rtStale.steer("s_stale", "Drop step 2; finish with present.md only.", runStaleId);
				}
				return asstMsg([{ type: "toolCall", id: "sr_1", name: "read_real", arguments: { path: presentFile } }]);
			}
			return asstMsg([{ type: "text", text: "Delivered present.md per updated steer." }], "stop");
		});
		rtStale = openRuntime({
			dbPath: path.join(dir, "stale.db"),
			defaultModel: fakeModel(),
			streamFn: sStale.streamFn,
		}).runtime;
		onTestFinished(() => rtStale.close());
		const ss = rtStale.createSession({ id: "s_stale", role: "worker", tools: [readReal] });
		const subS = rtStale.submit(ss.id, "do both");
		runStaleId = subS.runId;
		const rs = await rtStale.waitForRun(ss.id, subS.runId);
		expect(rs?.status).toBe("completed");
		expect(rs?.outcome).toBe("ready_for_review");
		expect(rs?.executionFacts?.planRemainingSteps).toBe(1);
		expect(rs?.executionFacts?.openGaps.some((g: string) => g.includes("predates latest user steer"))).toBe(true);

		// 3b. Negative control: stale plan + ACTUAL unresolved tool failure STILL stays partial / not deliverable!
		let rtStaleErr: any;
		let runStaleErrId = "";
		let steeredStaleErr = false;
		let steIdx = 0;
		const sStaleErr = makeCapturingStream(() => {
			const i = steIdx++;
			if (i === 0) {
				return asstMsg([
					{
						type: "toolCall",
						id: "spe_1",
						name: PLAN_UPDATE_TOOL_NAME,
						arguments: {
							goal: "Read absent.md",
							steps: [{ id: "s1", title: "Read absent.md", status: "pending" }],
						},
					},
				]);
			}
			if (i === 1) {
				if (!steeredStaleErr) {
					steeredStaleErr = true;
					rtStaleErr.steer("s_stale_err", "Proceed anyway with summary.", runStaleErrId);
				}
				return asstMsg([{ type: "toolCall", id: "sre_1", name: "read_real", arguments: { path: missingBatch } }]);
			}
			return asstMsg([{ type: "text", text: "absent.md failed." }], "stop");
		});
		rtStaleErr = openRuntime({
			dbPath: path.join(dir, "stale-err.db"),
			defaultModel: fakeModel(),
			streamFn: sStaleErr.streamFn,
		}).runtime;
		onTestFinished(() => rtStaleErr.close());
		const sse = rtStaleErr.createSession({ id: "s_stale_err", role: "worker", tools: [readReal] });
		const subSE = rtStaleErr.submit(sse.id, "read absent.md");
		runStaleErrId = subSE.runId;
		const rse = await rtStaleErr.waitForRun(sse.id, subSE.runId);
		expect(rse?.status).toBe("completed");
		expect(rse?.outcome).toBe("partial");
		expect(rse?.executionFacts?.deliverable).toBe(false);

		// 4. Role & inputKind empty-reply matrix: plain user, worker, and secretary internal notice
		const emptyStream = makeCapturingStream(() => asstMsg([{ type: "text", text: "" }], "stop"));
		const rtRole = openRuntime({
			dbPath: path.join(dir, "roles.db"),
			defaultModel: fakeModel(),
			streamFn: emptyStream.streamFn,
		}).runtime;
		onTestFinished(() => rtRole.close());
		const sUser = rtRole.createSession({ id: "s_u" });
		const sWrk = rtRole.createSession({ id: "s_w", role: "worker" });
		const sSec = rtRole.createSession({ id: "s_sec", role: "secretary" });

		const rUser = await rtRole.waitForRun(sUser.id, rtRole.submit(sUser.id, "hi", { inputKind: "user" }).runId);
		const rWrk = await rtRole.waitForRun(sWrk.id, rtRole.submit(sWrk.id, "task", { inputKind: "user" }).runId);
		const rSecNotice = await rtRole.waitForRun(
			sSec.id,
			rtRole.submit(sSec.id, "[SYSTEM_EVENT]", { inputKind: "notice" }).runId,
		);
		expect(rUser?.status).toBe("failed");
		expect(rUser?.executionFacts?.stopCause).toBe("empty_response");
		expect(rWrk?.status).toBe("failed");
		expect(rWrk?.executionFacts?.stopCause).toBe("empty_response");
		expect(rSecNotice?.status).toBe("completed");
		expect(rSecNotice?.outcome).toBe("notice_completed");
		expect(rSecNotice?.executionFacts?.deliverable).toBe(true);
	});

	it("uses canonical operation identity (no business field heuristic): distinct line ranges/pages never erase each other, key-order variants & real recovery resolve cleanly, and tool getRecoveryKey is respected safely", async () => {
		const dir = makeTempDir("mb-al-eq-");
		const docPath = path.join(dir, "notes.txt");
		let totalLines = 20;
		const writeDocFile = () =>
			fs.writeFileSync(docPath, Array.from({ length: totalLines }, (_, i) => `L${i + 1}`).join("\n"), "utf8");
		writeDocFile();

		const fileSlice = {
			name: "file_slice",
			label: "file_slice",
			description: "read inclusive line range from file",
			parameters: obj({ path: str(), startLine: num(), endLine: num() }),
			replay: "safe" as const,
			execute: async (_id: string, p: { path: string; startLine: number; endLine: number }) => {
				const lines = fs.readFileSync(p.path, "utf8").split("\n");
				if (p.startLine > lines.length) {
					return {
						content: [{ type: "text" as const, text: `OUT_OF_RANGE:${p.startLine}-${p.endLine}` }],
						details: { code: "OUT_OF_RANGE" },
						isError: true,
					};
				}
				return {
					content: [{ type: "text" as const, text: lines.slice(p.startLine - 1, p.endLine).join("\n") }],
					details: {},
				};
			},
		};
		const fetchPage = {
			name: "fetch_page",
			label: "fetch_page",
			description: "read numbered page of a document",
			parameters: obj({ doc: str(), page: num() }),
			replay: "safe" as const,
			execute: async (_id: string, p: { doc: string; page: number }) => {
				if (p.page === 9) {
					return {
						content: [{ type: "text" as const, text: "PAGE_MISSING" }],
						details: { code: "PAGE_MISSING" },
						isError: true,
					};
				}
				return { content: [{ type: "text" as const, text: `${p.doc}#${p.page}` }], details: {} };
			},
		};

		// 1. Cross-turn exact counter-example: read 1-10 ok -> read 500-510 fail -> re-read 1-10 ok => 500-510 MUST remain unresolved!
		let idx1 = 0;
		const s1 = makeCapturingStream(() => {
			const i = idx1++;
			if (i === 0) {
				return asstMsg([
					{
						type: "toolCall",
						id: "r_a",
						name: "file_slice",
						arguments: { path: docPath, startLine: 1, endLine: 10 },
					},
				]);
			}
			if (i === 1) {
				return asstMsg([
					{
						type: "toolCall",
						id: "r_b",
						name: "file_slice",
						arguments: { path: docPath, startLine: 500, endLine: 510 },
					},
				]);
			}
			if (i === 2) {
				return asstMsg([
					{
						type: "toolCall",
						id: "r_c",
						name: "file_slice",
						arguments: { path: docPath, startLine: 1, endLine: 10 },
					},
				]);
			}
			return asstMsg([{ type: "text", text: "Read lines 1-10 again." }], "stop");
		});
		const rt1 = openRuntime({
			dbPath: path.join(dir, "e1.db"),
			defaultModel: fakeModel(),
			streamFn: s1.streamFn,
		}).runtime;
		onTestFinished(() => rt1.close());
		const ss1 = rt1.createSession({ id: "ss1", tools: [fileSlice] });
		const r1 = await rt1.waitForRun(ss1.id, rt1.submit(ss1.id, "read ranges").runId);
		expect(r1?.status).toBe("completed");
		expect(r1?.outcome).toBe("partial");
		expect(r1?.executionFacts?.deliverable).toBe(false);
		expect(r1?.executionFacts?.unresolvedFailedTools).toHaveLength(1);
		expect(r1?.executionFacts?.unresolvedFailedTools[0]).toContain('"startLine":500');
		expect(r1?.executionFacts?.unresolvedFailedTools[0]).toContain('"endLine":510');

		// 2. Same-batch order variants: [1-10 ok, 500-510 fail] AND [500-510 fail, 1-10 ok] both keep 500-510 unresolved!
		for (const reverse of [false, true]) {
			let bIdx = 0;
			const sb = makeCapturingStream(() => {
				if (bIdx++ === 0) {
					const okCall = {
						type: "toolCall" as const,
						id: "bo",
						name: "file_slice",
						arguments: { path: docPath, startLine: 1, endLine: 10 },
					};
					const badCall = {
						type: "toolCall" as const,
						id: "bb",
						name: "file_slice",
						arguments: { path: docPath, startLine: 500, endLine: 510 },
					};
					return asstMsg(reverse ? [badCall, okCall] : [okCall, badCall]);
				}
				return asstMsg([{ type: "text", text: "partial batch" }], "stop");
			});
			const rtb = openRuntime({
				dbPath: path.join(dir, `eb_${reverse}.db`),
				defaultModel: fakeModel(),
				streamFn: sb.streamFn,
			}).runtime;
			onTestFinished(() => rtb.close());
			const ssb = rtb.createSession({ id: `ssb_${reverse}`, tools: [fileSlice] });
			const rb = await rtb.waitForRun(ssb.id, rtb.submit(ssb.id, "batch").runId);
			expect(rb?.status).toBe("completed");
			expect(rb?.outcome).toBe("partial");
			expect(rb?.executionFacts?.deliverable).toBe(false);
			expect(rb?.executionFacts?.unresolvedFailedTools[0]).toContain('"startLine":500');
		}

		// 3. Different pages on same doc: page 1 ok -> page 9 fail -> page 1 ok => page 9 stays unresolved!
		let pIdx = 0;
		const sp = makeCapturingStream(() => {
			const i = pIdx++;
			if (i === 0) {
				return asstMsg([{ type: "toolCall", id: "p1", name: "fetch_page", arguments: { doc: "spec", page: 1 } }]);
			}
			if (i === 1) {
				return asstMsg([{ type: "toolCall", id: "p9", name: "fetch_page", arguments: { doc: "spec", page: 9 } }]);
			}
			if (i === 2) {
				return asstMsg([{ type: "toolCall", id: "p1b", name: "fetch_page", arguments: { doc: "spec", page: 1 } }]);
			}
			return asstMsg([{ type: "text", text: "Read page 1." }], "stop");
		});
		const rtp = openRuntime({
			dbPath: path.join(dir, "ep.db"),
			defaultModel: fakeModel(),
			streamFn: sp.streamFn,
		}).runtime;
		onTestFinished(() => rtp.close());
		const ssp = rtp.createSession({ id: "ssp", tools: [fetchPage] });
		const rp = await rtp.waitForRun(ssp.id, rtp.submit(ssp.id, "pages").runId);
		expect(rp?.outcome).toBe("partial");
		expect(rp?.executionFacts?.deliverable).toBe(false);
		expect(rp?.executionFacts?.unresolvedFailedTools).toEqual(['fetch_page({"doc":"spec","page":9})']);

		// 4. Format variant (reordered keys + undefined omitted) + genuine same-operation recovery resolves cleanly!
		totalLines = 20;
		writeDocFile();
		let recIdx = 0;
		const sRec = makeCapturingStream(() => {
			const i = recIdx++;
			if (i === 0) {
				return asstMsg([
					{
						type: "toolCall",
						id: "rc1",
						name: "file_slice",
						arguments: { path: docPath, startLine: 500, endLine: 510 },
					},
				]);
			}
			if (i === 1) {
				totalLines = 520;
				writeDocFile();
				return asstMsg([
					{
						type: "toolCall",
						id: "rc2",
						name: "file_slice",
						arguments: { endLine: 510, startLine: 500, path: docPath },
					},
				]);
			}
			return asstMsg([{ type: "text", text: "Recovered lines 500-510." }], "stop");
		});
		const rtRec = openRuntime({
			dbPath: path.join(dir, "erec.db"),
			defaultModel: fakeModel(),
			streamFn: sRec.streamFn,
		}).runtime;
		onTestFinished(() => rtRec.close());
		const ssRec = rtRec.createSession({ id: "ssrec", tools: [fileSlice] });
		const rRec = await rtRec.waitForRun(ssRec.id, rtRec.submit(ssRec.id, "recover 500-510").runId);
		expect(rRec?.status).toBe("completed");
		expect(rRec?.outcome).toBe("ready_for_review");
		expect(rRec?.executionFacts?.deliverable).toBe(true);
		expect(rRec?.executionFacts?.unresolvedFailedTools).toEqual([]);

		// 5. Tool whose getRecoveryKey throws falls back safely to exact canonicalJson identity!
		let thIdx = 0;
		const sTh = makeCapturingStream(() => {
			const i = thIdx++;
			if (i === 0) {
				return asstMsg([{ type: "toolCall", id: "t1", name: "fetch_page", arguments: { doc: "x", page: 9 } }]);
			}
			if (i === 1) {
				return asstMsg([{ type: "toolCall", id: "t2", name: "fetch_page", arguments: { doc: "x", page: 1 } }]);
			}
			return asstMsg([{ type: "text", text: "done" }], "stop");
		});
		const rtTh = openRuntime({
			dbPath: path.join(dir, "eth.db"),
			defaultModel: fakeModel(),
			streamFn: sTh.streamFn,
		}).runtime;
		onTestFinished(() => rtTh.close());
		const ssTh = rtTh.createSession({
			id: "ssth",
			tools: [
				{
					tool: fetchPage,
					getRecoveryKey: () => {
						throw new Error("boom");
					},
				},
			],
		});
		const rTh = await rtTh.waitForRun(ssTh.id, rtTh.submit(ssTh.id, "throw fallback").runId);
		expect(rTh?.outcome).toBe("partial");
		expect(rTh?.executionFacts?.unresolvedFailedTools).toEqual(['fetch_page({"doc":"x","page":9})']);
	});
});
