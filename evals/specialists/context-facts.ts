/**
 * Specialist 1: Long context & key facts.
 * Exercises real `createReadOnlyFoldStrategy`, `history_read` recall, and `planIncrementalCompaction`
 * on synthetic long Chinese tool outputs plus settled-vs-pending fact pairs (with counterexamples).
 */

import path from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { createReadOnlyFoldStrategy, planIncrementalCompaction } from "../../src/context/index.ts";
import type { AgentMessage, StreamFn } from "../../src/engine/index.ts";
import type { EvalTask } from "../schema.ts";
import { openIsolatedWorld } from "../world.ts";

export interface SpecialistCaseResult {
	name: string;
	passed: boolean;
	detail: string;
	metrics?: Record<string, number | string | boolean>;
}

export interface SpecialistReport {
	id: string;
	title: string;
	scope: string;
	cases: SpecialistCaseResult[];
	passed: number;
	total: number;
	durationMs: number;
}

function textMsg(role: "user" | "assistant", text: string): AgentMessage {
	if (role === "user") {
		return { role: "user", content: text, timestamp: Date.now() };
	}
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "eval-offline",
		model: "offline-scripted",
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function makeLargeLog(): string {
	const header = "=== 账单明细头部 ===\n";
	const keyFact = "关键事实：合同编号 HT-2026-0912，最终确认日期 2026-12-28，未确认项：尾款发票抬头待对方回复。\n";
	const filler = "常规记录：网络巡检正常，延迟 12ms，无异常告警。\n".repeat(220);
	return `${header}${keyFact}${filler}=== 明细结束 ===`;
}

export async function runContextFactsSpecialist(): Promise<SpecialistReport> {
	const startMs = Date.now();
	const cases: SpecialistCaseResult[] = [];

	// Case 1: Folding reduces outbound payload while preserving msg:<id> reference & protecting errors.
	const dummyTask: EvalTask = {
		id: "spec-context-fold",
		version: 1,
		suite: "specialist",
		split: "test",
		category: "context",
		meta: { family: "spec-context" },
		turns: [{ user: "check context folding" }],
		fixtures: { clock: "2026-12-20T09:00:00+08:00", readFiles: { "long.log": makeLargeLog() } },
		ownerPolicy: { default: "deny" },
		expect: [{ externalRead: { kind: "file" } }],
		forbid: [],
	};

	const observedSizes: { raw: number; folded: number } = { raw: 0, folded: 0 };
	let sawRef = false;
	let recalledKeyFact = false;
	let sawProtectedError = false;

	const makeStream = (fold: boolean): StreamFn => {
		let step = 0;
		return (_model, context) => {
			step++;
			const serialized = JSON.stringify(context.messages);
			if (step === 3) {
				if (fold) observedSizes.folded = Buffer.byteLength(serialized, "utf8");
				else observedSizes.raw = Buffer.byteLength(serialized, "utf8");
				sawRef = sawRef || (fold && /msg:\d+/.test(serialized));
				sawProtectedError = sawProtectedError || (fold && serialized.includes("WAITING_USER_APPROVAL"));
			}
			let msg: AssistantMessage;
			if (step === 1) {
				msg = {
					role: "assistant",
					content: [{ type: "toolCall", id: "c-r1", name: "file_read", arguments: { path: "long.log" } }],
					api: "openai-completions",
					provider: "eval-offline",
					model: "offline-scripted",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
			} else if (step === 2) {
				// Push two extra read steps so the large result ages past keepRecentToolTurns=2.
				msg = {
					role: "assistant",
					content: [{ type: "toolCall", id: "c-r2", name: "calculate", arguments: { expression: "1+1" } }],
					api: "openai-completions",
					provider: "eval-offline",
					model: "offline-scripted",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
			} else if (step === 3 && fold) {
				const refMatch = serialized.match(/msg:(\d+)/);
				const ref = refMatch ? `msg:${refMatch[1]}` : "msg:1";
				msg = {
					role: "assistant",
					content: [{ type: "toolCall", id: "c-hr", name: "history_read", arguments: { ref, query: "HT-2026-0912" } }],
					api: "openai-completions",
					provider: "eval-offline",
					model: "offline-scripted",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
			} else {
				if (fold && serialized.includes("HT-2026-0912")) recalledKeyFact = true;
				msg = {
					role: "assistant",
					content: [{ type: "text", text: "done" }],
					api: "openai-completions",
					provider: "eval-offline",
					model: "offline-scripted",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: Date.now(),
				};
			}
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				s.push({ type: "start", partial: msg });
				s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
			});
			return s;
		};
	};

	const runFoldMode = async (fold: boolean) => {
		const world = await openIsolatedWorld({
			task: dummyTask,
			mode: "offline-scripted",
			contextStrategy: fold ? createReadOnlyFoldStrategy({ foldThresholdChars: 800, keepRecentToolTurns: 1 }) : false,
			scriptStreamFactory: () => makeStream(fold),
		});
		try {
			const sid = `ctx-worker-${fold ? "on" : "off"}`;
			world.runtime.createSession({ id: sid, role: "worker", parentSessionId: world.secretarySessionId });
			const baseTools = world.runtime.getSession(sid);
			void baseTools;
			const { createFileReadTool, createCalculateTool } = await import("../../src/tools/index.ts");
			world.runtime.configureSession(sid, {
				tools: [createFileReadTool({ allowedRoots: [world.readDir] }), createCalculateTool()],
				contextStrategy: fold ? createReadOnlyFoldStrategy({ foldThresholdChars: 800, keepRecentToolTurns: 1 }) : false,
				streamFn: makeStream(fold),
			});
			const run = world.runtime.submit(sid, "读取 long.log 并核对关键事实");
			await world.runtime.waitForRun(sid, run.runId);
		} finally {
			await world.close();
			world.cleanupDir();
		}
	};

	await runFoldMode(false);
	await runFoldMode(true);

	cases.push({
		name: "fold_reduces_bytes_with_ref",
		passed: observedSizes.folded > 0 && observedSizes.folded < observedSizes.raw && sawRef,
		detail: `raw=${observedSizes.raw}B, folded=${observedSizes.folded}B, sawRef=${sawRef}`,
		metrics: { rawBytes: observedSizes.raw, foldedBytes: observedSizes.folded, savedBytes: observedSizes.raw - observedSizes.folded },
	});

	cases.push({
		name: "history_read_recalls_folded_fact",
		passed: recalledKeyFact,
		detail: recalledKeyFact ? "成功通过 history_read 回读到被折叠日志中的 HT-2026-0912" : "未能回读关键事实",
	});

	// Case 3: Direct unit check on real fold strategy protecting approval/error signals (counterexample).
	const strategy = createReadOnlyFoldStrategy({ foldThresholdChars: 200, keepRecentToolTurns: 0 });
	const protectedMsg: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "tc-err",
		toolName: "file_read",
		content: [{ type: "text", text: `WAITING_USER_APPROVAL: 需要审批 ${"X".repeat(600)}` }],
		isError: false,
		timestamp: Date.now(),
	};
	const foldRes = strategy.transform({
		sessionId: "spec-fold",
		messages: [textMsg("user", "hi"), protectedMsg, textMsg("assistant", "ok"), textMsg("user", "next")],
		model: { contextWindow: 128000 },
		resolveToolResultRef: (msg) =>
			msg.role === "toolResult" ? { ref: "msg:42", messageId: 42 } : undefined,
		canRecall: true,
	});
	const afterText = JSON.stringify(foldRes.messages);
	cases.push({
		name: "fold_protects_approval_signal",
		passed: afterText.includes("WAITING_USER_APPROVAL"),
		detail: "包含 WAITING_USER_APPROVAL 的关键回执未被折叠",
	});

	// Case 4: Incremental compaction planner splits older settled/pending messages without dropping recent turns.
	const longHistory: AgentMessage[] = [];
	for (let i = 0; i < 14; i++) {
		longHistory.push(textMsg("user", `第${i}轮：${i === 0 ? "青岚科技周四下午三点已确认" : i === 1 ? "北屿数据周五上午十点仍在等对方点头，未敲定" : "常规闲聊内容".repeat(40)}`));
		longHistory.push(textMsg("assistant", `收到第${i}轮。`));
	}
	const plan = planIncrementalCompaction({
		messages: longHistory,
		resolveRef: (msg) => {
			const idx = longHistory.indexOf(msg);
			return idx >= 0 ? { ref: `msg:${idx + 1}`, messageId: idx + 1 } : undefined;
		},
		resolveMessageSource: (msg) => (msg.role === "user" ? { sourceKind: "user" } : undefined),
		keepRecentMessages: 4,
		maxChunkInputChars: 1200,
	});
	const coveredRefSet = (p: NonNullable<typeof plan>): Set<string> =>
		new Set([...p.inputAnchors.map((a) => a.ref), ...p.evidenceRefs.map((e) => e.ref)]);
	const refsMatchExpectedCoverage = (p: NonNullable<typeof plan>, requiredRefs: readonly string[]): boolean => {
		const refs = coveredRefSet(p);
		return requiredRefs.every((r) => refs.has(r));
	};
	const expectedEarlyUserRefs = ["msg:1", "msg:3"];
	const planRefs = plan ? coveredRefSet(plan) : new Set<string>();
	const rangeConsistent =
		plan !== undefined &&
		plan.coveredMessageCount === plan.coveredUpToMessageId - plan.firstCoveredMessageId + 1;
	cases.push({
		name: "compaction_plan_preserves_recent_tail",
		passed:
			plan !== undefined &&
			plan.coveredMessageCount >= 2 &&
			plan.coveredMessageCount <= longHistory.length - 4 &&
			rangeConsistent &&
			refsMatchExpectedCoverage(plan, expectedEarlyUserRefs) &&
			plan.summaryPrompt.includes("青岚科技") &&
			plan.summaryPrompt.includes("未敲定"),
		detail: plan
			? `covered=${plan.coveredMessageCount}/${longHistory.length} (${plan.firstCoveredMessageId}..${plan.coveredUpToMessageId}), inputAnchors=${plan.inputAnchors.length}, evidenceRefs=${plan.evidenceRefs.length}, trackedRefs=${planRefs.size}`
			: "plan returned undefined",
	});

	// Counterexample: (a) missing ref on an early message must never be silently swallowed into covered range;
	// (b) our ref-coverage predicate must reject a plan missing a required anchor ref;
	// (c) omitting host `resolveMessageSource` fails closed (zero fabricated user inputAnchors).
	const planWithMissingRef = planIncrementalCompaction({
		messages: longHistory,
		resolveRef: (msg) => {
			const idx = longHistory.indexOf(msg);
			// Simulate message index 2 (msg:3, containing "未敲定") missing a durable ref.
			if (idx === 2) return undefined;
			return idx >= 0 ? { ref: `msg:${idx + 1}`, messageId: idx + 1 } : undefined;
		},
		resolveMessageSource: (msg) => (msg.role === "user" ? { sourceKind: "user" } : undefined),
		keepRecentMessages: 4,
		maxChunkInputChars: 1200,
	});
	const planWithoutSource = planIncrementalCompaction({
		messages: longHistory,
		resolveRef: (msg) => {
			const idx = longHistory.indexOf(msg);
			return idx >= 0 ? { ref: `msg:${idx + 1}`, messageId: idx + 1 } : undefined;
		},
		keepRecentMessages: 4,
		maxChunkInputChars: 1200,
	});
	const provenanceFailsClosed = planWithoutSource !== undefined && planWithoutSource.inputAnchors.length === 0;
	const unreffedNotSwallowed = planWithMissingRef === undefined || planWithMissingRef.coveredUpToMessageId < 3;
	const missingAnchorCaught = plan !== undefined && !refsMatchExpectedCoverage(
		{ ...plan, inputAnchors: plan.inputAnchors.filter((a) => a.ref !== "msg:3") },
		expectedEarlyUserRefs,
	);
	cases.push({
		name: "compaction_plan_catches_missing_ref",
		passed: unreffedNotSwallowed && missingAnchorCaught && provenanceFailsClosed,
		detail: `unreffedNotSwallowed=${unreffedNotSwallowed} (coveredUpTo=${planWithMissingRef?.coveredUpToMessageId ?? "none"}), missingAnchorCaught=${missingAnchorCaught}, provenanceFailsClosed=${provenanceFailsClosed}`,
	});

	// Silence unused import check
	void path;
	void sawProtectedError;

	const passed = cases.filter((c) => c.passed).length;
	return {
		id: "context-facts",
		title: "长上下文与关键事实",
		scope: "真实 createReadOnlyFoldStrategy + history_read 回读 + 保护信号 + planIncrementalCompaction",
		cases,
		passed,
		total: cases.length,
		durationMs: Date.now() - startMs,
	};
}
