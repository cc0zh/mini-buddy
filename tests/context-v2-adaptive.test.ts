import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	attachAnchorLedgerToSummary,
	buildSummaryMessage,
	classifyMessageProvenance,
	computeOverheadBudget,
	createReadOnlyFoldStrategy,
	estimateRequestBudget,
	estimateTextTokensDetailed,
	parseSummaryStateText,
	planIncrementalCompaction,
} from "../src/context/index.ts";
import { createAuthorizedRecallReader } from "../src/runtime/history-read.ts";
import { createHistoryReadTool, openRuntime } from "../src/runtime/index.ts";
import { responsesGateway } from "./helpers/gateway.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { responses, sendHttpError } from "./helpers/responses.ts";

const startGateway = responsesGateway({
	id: "mock-ctx-v2",
	apiKeyEnv: "OPENAI_API_KEY",
	key: "sk-local-synthetic",
	contextWindow: 128_000,
	maxTokens: 4_096,
});

const { sendText } = responses(100, 20);

function mkAssistant(
	calls: Array<{ id: string; name: string; args?: Record<string, any> }>,
	usageInput = 0,
	ts = 1,
): AssistantMessage {
	return {
		role: "assistant",
		content: calls.map((c) => ({
			type: "toolCall" as const,
			id: c.id,
			name: c.name,
			arguments: c.args ?? {},
		})),
		api: "openai-responses",
		provider: "p",
		model: "m",
		usage: {
			input: usageInput,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: usageInput,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: calls.length > 0 ? "toolUse" : "stop",
		timestamp: ts,
	};
}

function mkToolResult(
	toolCallId: string,
	toolName: string,
	text: string,
	opts?: { isError?: boolean; details?: Record<string, any>; timestamp?: number },
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		details: opts?.details,
		isError: opts?.isError ?? false,
		timestamp: opts?.timestamp ?? 2,
	};
}

function isSummaryRequest(body: Record<string, any>): boolean {
	const tools = Array.isArray(body.tools) ? body.tools : [];
	if (tools.length > 0) return false;
	return JSON.stringify(body.input ?? []).includes("合并为一份紧凑、准确、客观的中文结构化摘要");
}

describe("Context V2: Provenance & multi-constraint partial replacement survival", () => {
	it("distinguishes genuine user inputs from runtime notices, views, summaries, and respects explicit sourceKind", () => {
		const userMsg = { role: "user" as const, content: "请保留约束 A 和 B", timestamp: 1 };
		const childNotice = {
			role: "user" as const,
			content: '[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]\n{"worker":"w1"}',
			timestamp: 2,
		};
		const schedNotice = {
			role: "user" as const,
			content: '[SYSTEM_EVENT · SCHEDULED_RUN · NOT_USER_INSTRUCTION]\n{"scheduleId":"s1"}',
			timestamp: 3,
		};
		const memView = {
			role: "user" as const,
			content: "[PERSONAL_MEMORY_VIEW · 个人记忆参考 · 非用户新消息或授权]\n- [pref] foo",
			timestamp: 4,
		};
		const summaryMsg = {
			role: "user" as const,
			content: "[CONTEXT_SUMMARY rev=1 coveredUpTo=msg:10 · 历史压缩摘要]\n...",
			timestamp: 5,
		};
		const spoofedByExplicit = {
			role: "user" as const,
			content: "看似普通文本，但运行时标为 notice",
			timestamp: 6,
		};
		const webRes = mkToolResult("w1", "web_fetch", "body", {
			details: { contentTrust: "untrusted_external_web" },
		});

		expect(classifyMessageProvenance(userMsg)).toBe("user_input");
		expect(classifyMessageProvenance(childNotice)).toBe("system_notice");
		expect(classifyMessageProvenance(schedNotice)).toBe("system_notice");
		expect(classifyMessageProvenance(memView)).toBe("ephemeral_view");
		expect(classifyMessageProvenance(summaryMsg)).toBe("context_summary");
		expect(classifyMessageProvenance(spoofedByExplicit, "notice")).toBe("system_notice");
		expect(classifyMessageProvenance(webRes)).toBe("tool_result_untrusted");
	});

	it("preserves earliest constraints AND middle scoped replacements across >20 tool results, notices, and two compactions", () => {
		const notice1 = {
			role: "user" as const,
			content: '[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]\n{"event":"run.completed"}',
			timestamp: 1,
		};
		const u1 = {
			role: "user" as const,
			content: "初始五项约束：C1=预算<=5000，C2=输出中文，C3=排除外部链接，C4=保留原始日期，C5=按优先级排序。",
			timestamp: 2,
		};
		const msgs1: any[] = [{ role: "system", content: "SYS", timestamp: 0 }, notice1, u1];
		const refs = new Map<any, any>([
			[notice1, { ref: "msg:1", messageId: 1 }],
			[u1, { ref: "msg:2", messageId: 2 }],
		]);
		let nextId = 3;
		for (let i = 0; i < 15; i++) {
			const a = mkAssistant([{ id: `a_${i}`, name: "file_read" }], 0, nextId);
			const r = mkToolResult(`a_${i}`, "file_read", `tool_payload_${i} ${"材".repeat(180)}`, {
				timestamp: nextId + 1,
			});
			msgs1.push(a, r);
			refs.set(a, { ref: `msg:${nextId}`, messageId: nextId });
			refs.set(r, { ref: `msg:${nextId + 1}`, messageId: nextId + 1 });
			nextId += 2;
		}
		const uMid = {
			role: "user" as const,
			content: "仅替换 C3：改为允许引用官方文档链接；其余 C1/C2/C4/C5 全部保持不变。",
			timestamp: nextId,
		};
		msgs1.push(uMid);
		refs.set(uMid, { ref: `msg:${nextId}`, messageId: nextId });
		nextId++;

		const plan1 = planIncrementalCompaction({
			messages: msgs1,
			resolveRef: (m) => refs.get(m),
			keepRecentMessages: 1,
		});
		expect(plan1).toBeDefined();
		// Earliest notice MUST NOT be labeled as genuine user anchor; u1 (msg:2) MUST be preserved!
		expect(plan1!.noticeCount).toBe(1);
		expect(plan1!.userAnchors.map((a) => a.ref)).toEqual(["msg:2"]);
		expect(plan1!.coveredRefs.some((r) => r.ref === "msg:1" && r.role === "user")).toBe(false);
		expect(plan1!.coveredRefs.some((r) => r.ref === "msg:2" && r.role === "user")).toBe(true);
		// Prompt tags provenance explicitly
		expect(plan1!.summaryPrompt).toContain("[msg:1 system_notice:NOT_USER_INSTRUCTION]");
		expect(plan1!.summaryPrompt).toContain("[msg:2 user]");

		const sum1Text = attachAnchorLedgerToSummary({
			summaryBody: "初始约束：C1..C5 [msg:2]",
			userAnchors: plan1!.userAnchors,
			omittedUserCount: plan1!.omittedUserCount,
			noticeCount: plan1!.noticeCount,
			coveredSliceChars: plan1!.coveredSliceChars,
		});
		const sum1 = {
			summaryText: sum1Text,
			coveredUpToMessageId: plan1!.coveredUpToMessageId,
			sourceModel: "p/m",
			coveredRefs: plan1!.coveredRefs,
			revision: 1,
			updatedAt: 100,
		};

		// Compaction #2 covers uMid (C3 replacement) plus 15 more tool results!
		const msgs2 = [...msgs1];
		for (let i = 15; i < 30; i++) {
			const a = mkAssistant([{ id: `a_${i}`, name: "file_read" }], 0, nextId);
			const r = mkToolResult(`a_${i}`, "file_read", `more_payload_${i} ${"据".repeat(180)}`, {
				timestamp: nextId + 1,
			});
			msgs2.push(a, r);
			refs.set(a, { ref: `msg:${nextId}`, messageId: nextId });
			refs.set(r, { ref: `msg:${nextId + 1}`, messageId: nextId + 1 });
			nextId += 2;
		}
		const uFinal = { role: "user" as const, content: "现在给出最终报告", timestamp: nextId };
		msgs2.push(uFinal);
		refs.set(uFinal, { ref: `msg:${nextId}`, messageId: nextId });

		const plan2 = planIncrementalCompaction({
			messages: msgs2,
			resolveRef: (m) => refs.get(m),
			previousSummary: sum1,
			keepRecentMessages: 1,
		});
		expect(plan2).toBeDefined();
		expect(plan2!.userAnchors.map((a) => a.ref)).toEqual(["msg:2", `msg:${refs.get(uMid).messageId}`]);
		expect(plan2!.noticeCount).toBe(1);
		expect(plan2!.coveredRefs.filter((r) => r.role === "user").map((r) => r.ref)).toEqual([
			"msg:2",
			`msg:${refs.get(uMid).messageId}`,
		]);

		// Verify buildSummaryMessage does NOT duplicate msg:2 / uMid lines already in coveredRefs
		const sum2Text = attachAnchorLedgerToSummary({
			summaryBody: "初始 C1..C5 [msg:2]；仅替换 C3 为官方链接 [msg:33]",
			userAnchors: plan2!.userAnchors,
			omittedUserCount: plan2!.omittedUserCount,
			noticeCount: plan2!.noticeCount,
			coveredSliceChars: plan2!.coveredSliceChars,
		});
		const rendered = buildSummaryMessage({
			summaryText: sum2Text,
			coveredUpToMessageId: plan2!.coveredUpToMessageId,
			sourceModel: "p/m",
			coveredRefs: plan2!.coveredRefs,
			revision: 2,
			updatedAt: 200,
		});
		const renderedText = (rendered.content[0] as { type: "text"; text: string }).text;
		expect(renderedText.match(/- msg:2 /g)).toHaveLength(1);
		expect(renderedText.match(new RegExp(`- msg:${refs.get(uMid).messageId} `, "g"))).toHaveLength(1);
		expect(renderedText).toContain("system_notices_covered=1");

		// When >8 genuine user turns exist (exceeding MAX_USER_COVERED_REFS), ledger automatically
		// activates and preserves ALL middle user constraints in ascending order without duplicating coveredRefs!
		const manyUsers: any[] = [{ role: "system", content: "SYS", timestamp: 0 }];
		const manyRefs = new Map<any, any>();
		for (let i = 1; i <= 11; i++) {
			const u = {
				role: "user" as const,
				content: `第${i}项独立条件：RULE_${i}，必须严格保留本条约束直至明确替换为止（补充说明 ${i}）。`,
				timestamp: i,
			};
			const a = mkAssistant([], 0, i + 100);
			manyUsers.push(u, a);
			manyRefs.set(u, { ref: `msg:${i * 2 - 1}`, messageId: i * 2 - 1 });
			manyRefs.set(a, { ref: `msg:${i * 2}`, messageId: i * 2 });
		}
		const lastU = { role: "user" as const, content: "汇总所有规则", timestamp: 200 };
		manyUsers.push(lastU);
		manyRefs.set(lastU, { ref: "msg:99", messageId: 99 });
		const manyPlan = planIncrementalCompaction({
			messages: manyUsers,
			resolveRef: (m) => manyRefs.get(m),
			keepRecentMessages: 1,
		});
		expect(manyPlan).toBeDefined();
		expect(manyPlan!.userAnchors).toHaveLength(11);
		const manyText = attachAnchorLedgerToSummary({
			summaryBody: "已汇总 11 项独立条件",
			userAnchors: manyPlan!.userAnchors,
			omittedUserCount: 0,
			noticeCount: 0,
			coveredSliceChars: manyPlan!.coveredSliceChars,
		});
		expect(manyText).toContain("[INPUT_ANCHOR_LEDGER]");
		for (let i = 1; i <= 11; i++) {
			expect(manyText).toContain(`msg:${i * 2 - 1}`);
		}
		const manyRendered = buildSummaryMessage({
			summaryText: manyText,
			coveredUpToMessageId: manyPlan!.coveredUpToMessageId,
			sourceModel: "p/m",
			coveredRefs: manyPlan!.coveredRefs,
			revision: 3,
			updatedAt: 300,
		});
		const manyRenderedText = (manyRendered.content[0] as { type: "text"; text: string }).text;
		for (let i = 1; i <= 11; i++) {
			expect(manyRenderedText.match(new RegExp(`- msg:${i * 2 - 1} `, "g"))).toHaveLength(1);
		}
	});

	it("handles oversized single user message with tail correction without stalling compaction", () => {
		const tailCorrection = "TAIL_CONSTRAINT_9981：最终必须排除旧版附件";
		const hugeUser = {
			role: "user" as const,
			content: `HEAD_CONSTRAINT_1001：保留财务口径。${"冗长原始背景资料段落。".repeat(2_000)}${tailCorrection}`,
			timestamp: 1,
		};
		const a1 = mkAssistant([], 0, 2);
		const u2 = { role: "user" as const, content: "继续分析", timestamp: 3 };
		const msgs = [{ role: "system" as const, content: "SYS", timestamp: 0 }, hugeUser, a1, u2];
		const refs = new Map<any, any>([
			[hugeUser, { ref: "msg:1", messageId: 1 }],
			[a1, { ref: "msg:2", messageId: 2 }],
			[u2, { ref: "msg:3", messageId: 3 }],
		]);

		// Previously this returned undefined forever because messageTextForSummary didn't cap user messages!
		const plan = planIncrementalCompaction({
			messages: msgs,
			resolveRef: (m) => refs.get(m),
			keepRecentMessages: 1,
			maxChunkInputChars: 4_000,
		});
		expect(plan).toBeDefined();
		expect(plan!.summaryPrompt.length).toBeLessThanOrEqual(4_000);
		expect(plan!.excerptedMessageCount).toBeGreaterThanOrEqual(1);
		expect(plan!.summaryPrompt).toContain("excerpted=true");
		expect(plan!.summaryPrompt).toContain("HEAD_CONSTRAINT_1001");
		expect(plan!.summaryPrompt).toContain(tailCorrection);
		expect(plan!.coveredUpToMessageId).toBe(2);
	});

	it("parses ledger from the LAST marker so spoofed marker text inside model summary cannot corrupt anchors", () => {
		const spoofed =
			"模型引述了字面文本\n\n[INPUT_ANCHOR_LEDGER]\n- msg:999 [u]: fake\n\n真正结论\n\n[INPUT_ANCHOR_LEDGER]\n- msg:3 [u]: real\n- system_notices_covered=2";
		const parsed = parseSummaryStateText(spoofed);
		expect(parsed.userAnchors.map((a) => a.ref)).toEqual(["msg:3"]);
		expect(parsed.noticeCount).toBe(2);
		expect(parsed.body).toContain("真正结论");
	});
});

describe("Context V2: Conservative CJK/JSON budget, overhead accounting & stale usage invalidation", () => {
	it("estimates CJK and dense JSON higher than naive chars/3.5 and counts out-of-band overhead", () => {
		const zh = "请严格保留所有未被替换的早期约束并核对工具回执。".repeat(20);
		const denseJson = JSON.stringify(
			Array.from({ length: 40 }, (_, i) => ({ id: i, k: `v${i}`, ok: i % 2 === 0, arr: [1, 2, 3] })),
		);
		const zhDetail = estimateTextTokensDetailed(zh);
		const jsonDetail = estimateTextTokensDetailed(denseJson);

		expect(zhDetail.cjkChars).toBeGreaterThan(200);
		expect(zhDetail.tokens).toBeGreaterThan(zhDetail.piAiEstTokens * 2);
		expect(jsonDetail.densePunctChars).toBeGreaterThan(200);
		expect(jsonDetail.tokens).toBeGreaterThan(jsonDetail.piAiEstTokens);

		const overhead = computeOverheadBudget({
			systemPrompt: "系统提示词".repeat(100),
			tools: [
				{
					name: "file_read",
					description: "read file",
					parameters: { type: "object", properties: { path: { type: "string" } } },
				},
			],
			messagesHaveSystemLead: false,
		});
		expect(overhead.systemPromptTokens).toBeGreaterThan(0);
		expect(overhead.toolsTokens).toBeGreaterThan(0);

		const report = estimateRequestBudget(
			[{ role: "user", content: "短问题", timestamp: 1 }],
			{ contextWindow: 16_000, maxTokens: 2_000 },
			{ foldedCount: 0, nonFoldableToolResults: 0, level: "normal", overhead },
		);
		expect(report.systemAndToolsTokens).toBe((overhead.systemPromptTokens ?? 0) + (overhead.toolsTokens ?? 0));
		expect(report.estimatedInputTokens).toBeGreaterThan(report.systemAndToolsTokens!);
	});

	it("invalidates stale provider usage anchor when summary/view/tools/projection changes", async () => {
		const u1 = { role: "user" as const, content: "hi", timestamp: 1 };
		const a1 = mkAssistant([], 800, 2);
		const u2 = { role: "user" as const, content: "next", timestamp: 3 };

		const valid = estimateRequestBudget(
			[u1, a1, u2],
			{ contextWindow: 32_000, maxTokens: 2_000 },
			{
				foldedCount: 0,
				nonFoldableToolResults: 0,
				level: "normal",
			},
		);
		expect(valid.estimateSource).toBe("usage_anchored");

		for (const reason of [
			"summary_applied",
			"summary_changed",
			"view_changed",
			"tools_changed",
			"projected",
		] as const) {
			const invalid = estimateRequestBudget(
				[u1, a1, u2],
				{ contextWindow: 32_000, maxTokens: 2_000 },
				{
					foldedCount: 0,
					nonFoldableToolResults: 0,
					level: "normal",
					prefixInvalidationReason: reason,
				},
			);
			expect(invalid.estimateSource).toBe("local_estimate");
			expect(invalid.usageAnchorInvalidatedReason).toBe(reason);
			expect(invalid.anchoredUsageTokens).toBeUndefined();
		}
	});
});

describe("Context V2: Adaptive selection, snapshot superseding, anti-thrashing & outline recall", () => {
	it("marks superseded file_read snapshots (by newer read or write), keeps recently recalled refs sticky, and emits outline hints", () => {
		const docText = [
			"# 架构总览",
			"第一段内容。".repeat(350),
			"## 预算细节",
			"第二段内容。".repeat(350),
			"## 风险清单",
			"第三段内容。".repeat(350),
		].join("\n");
		const bigA = `[file_read] path=arch.md lines=1-60 truncated=false\n${docText}`;
		const bigB = `[file_read] path=notes.md lines=1-60 truncated=false\n${docText}`;

		const msgs = [
			{ role: "system" as const, content: "SYS", timestamp: 0 },
			{ role: "user" as const, content: "梳理文档", timestamp: 1 },
			mkAssistant([{ id: "r_old", name: "file_read", args: { path: "arch.md" } }], 0, 2),
			mkToolResult("r_old", "file_read", bigA, {
				details: { path: "arch.md", startLine: 1, endLine: 60, truncated: false },
			}),
			mkAssistant([{ id: "r_notes", name: "file_read", args: { path: "notes.md" } }], 0, 3),
			mkToolResult("r_notes", "file_read", bigB, {
				details: { path: "notes.md", startLine: 1, endLine: 60, truncated: false },
			}),
			// Write invalidates r_old snapshot of arch.md!
			mkAssistant([{ id: "w_arch", name: "file_write", args: { path: "arch.md" } }], 0, 4),
			mkToolResult("w_arch", "file_write", "Wrote arch.md", { details: { path: "arch.md" } }),
			// Recall r_notes via history_read -> should become sticky under normal pressure!
			mkAssistant([{ id: "hr_notes", name: "history_read", args: { ref: "msg:20" } }], 0, 5),
			mkToolResult("hr_notes", "history_read", "recalled slice", { details: { ref: "msg:20" } }),
			// Push 2 more short turns so both r_old & r_notes leave keepRecentToolTurns=2
			mkAssistant([{ id: "t1", name: "calculate" }], 0, 6),
			mkToolResult("t1", "calculate", "1"),
			mkAssistant([{ id: "t2", name: "calculate" }], 0, 7),
			mkToolResult("t2", "calculate", "2"),
		];
		const refs = new Map<any, any>([
			[msgs[3], { ref: "msg:10", messageId: 10 }],
			[msgs[5], { ref: "msg:20", messageId: 20 }],
			[msgs[7], { ref: "msg:30", messageId: 30 }],
			[msgs[9], { ref: "msg:40", messageId: 40 }],
		]);

		// Use explicit foldThresholdChars so bounded file retention doesn't mask selection decisions
		const strat = createReadOnlyFoldStrategy({ foldThresholdChars: 1_000, keepRecentToolTurns: 2 });
		const out = strat.transform({
			sessionId: "w1",
			role: "worker",
			messages: msgs,
			model: { contextWindow: 128_000, maxTokens: 4_096 },
			canRecall: true,
			resolveToolResultRef: (m) => refs.get(m),
		});

		const rOldText = (out.messages[3] as ToolResultMessage).content[0] as { type: "text"; text: string };
		const rNotesText = (out.messages[5] as ToolResultMessage).content[0] as { type: "text"; text: string };
		expect(rOldText.text).toContain('supersededBy="msg:30"');
		expect(rNotesText.text).toBe(bigB); // sticky_reused prevented refolding!
		expect(out.decisions?.find((d) => d.toolCallId === "r_old")?.reason).toBe("superseded_snapshot");
		expect(out.decisions?.find((d) => d.toolCallId === "r_notes")?.reason).toBe("sticky_reused");

		// Under tight pressure, stickiness yields and outline excerpts are dropped to maximize savings!
		const tightOut = strat.transform({
			sessionId: "w1",
			role: "worker",
			messages: msgs,
			model: { contextWindow: 128_000, maxTokens: 4_096 },
			pressureOverride: "tight",
			canRecall: true,
			resolveToolResultRef: (m) => refs.get(m),
		});
		const tightNotes = (tightOut.messages[5] as ToolResultMessage).content[0] as { type: "text"; text: string };
		expect(tightNotes.text).toContain("[folded_tool_result");
		expect(tightNotes.text).not.toContain("[outline ");
		expect(tightOut.decisions?.find((d) => d.toolCallId === "r_notes")?.action).toBe("fold_stub");
	});

	it("emits compact outline offset anchors under normal fold and supports 1-hop history_read outline->page jump with emoji safety", async () => {
		const dir = makeTempDir("mb-ctx-v2-outline-");
		const dbPath = path.join(dir, "outline.sqlite");
		const gw = await startGateway((_b, res) => sendText(res, "ok", "r"));
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			redactSecrets: ["SECRET_VAL_42"],
		});
		onTestFinished(() => runtime.close());
		const sec = runtime.createSession({ id: "sec_o", role: "secretary" });
		const wrk = runtime.createSession({ id: "wrk_o", role: "worker", parentSessionId: sec.id });
		const otherSec = runtime.createSession({ id: "sec_other", role: "secretary" });

		const rawDb = new DatabaseSync(dbPath);
		rawDb
			.prepare(
				"INSERT INTO runs (id, session_id, epoch, status, prompt_text, max_turns, max_tool_calls, input_kind, created_at, updated_at) VALUES ('run_o', ?, 1, 'completed', 'p', 8, 16, 'user', 1, 1)",
			)
			.run(wrk.id);
		rawDb.close();

		const docWithEmoji = [
			"# 概览 🚀🎉",
			"前导说明内容 ".repeat(180),
			"## 核心结论 ✅",
			"EXACT_TARGET_VALUE=778899 SECRET_VAL_42",
			"补充说明 ".repeat(120),
		].join("\n");
		const stored = (runtime as any).store.appendMessage(
			wrk.id,
			mkToolResult("tc_o", "file_read", docWithEmoji, { details: { path: "spec.md", truncated: false } }),
			"run_o",
		);

		// 1) Self-scoped history_read(mode="outline") returns exact code-point offsets
		const hr = createHistoryReadTool({
			sessionId: wrk.id,
			readToolResult: (sid, q, p) => runtime.readStoredToolResult(sid, q, p),
		});
		const outlineRes = await hr.tool.execute("hr_1", { ref: `msg:${stored.id}`, mode: "outline" });
		expect(outlineRes.isError).toBeFalsy();
		const anchors = (outlineRes.details as any).anchors as Array<{ offset: number; label: string }>;
		const targetAnchor = anchors.find((a) => a.label.includes("核心结论"));
		expect(targetAnchor).toBeDefined();

		// 2) Jumping directly to that anchor offset returns the exact section redacted!
		const pageRes = await hr.tool.execute("hr_2", {
			ref: `msg:${stored.id}`,
			mode: "page",
			offset: targetAnchor!.offset,
			maxChars: 200,
		});
		const pageText = (pageRes.content[0] as { type: "text"; text: string }).text;
		expect(pageText).toContain("## 核心结论 ✅");
		expect(pageText).toContain("EXACT_TARGET_VALUE=778899");
		expect(pageText).not.toContain("SECRET_VAL_42");
		expect(pageText).toContain("[REDACTED]");

		// 3) Integration helper createAuthorizedRecallReader enforces caller ownership check
		const reader = createAuthorizedRecallReader({
			isAuthorized: (callerId, targetId) => runtime.getSession(targetId)?.parentSessionId === callerId,
			readStoredToolResult: (sid, q, p) => runtime.readStoredToolResult(sid, q, p),
		});
		const denied = reader.read({
			callerSessionId: otherSec.id,
			targetSessionId: wrk.id,
			query: { ref: `msg:${stored.id}` },
			paging: { mode: "outline" },
		});
		expect(denied.ok).toBe(false);
		const allowed = reader.read({
			callerSessionId: sec.id,
			targetSessionId: wrk.id,
			query: { ref: `msg:${stored.id}` },
			paging: { mode: "page", offset: targetAnchor!.offset, maxChars: 120 },
		});
		expect(allowed.ok).toBe(true);
		if (allowed.ok) {
			expect(allowed.view.text).toContain("EXACT_TARGET_VALUE=778899");
			expect(allowed.view.text).not.toContain("SECRET_VAL_42");
		}
	});
});

describe("Context V2: End-to-end bounded compaction on oversized input + restart", () => {
	it("compacts an oversized single user message via overflow path, preserves tail anchor after SQLite reopen, and keeps recall intact", async () => {
		const dir = makeTempDir("mb-ctx-v2-e2e-");
		const dbPath = path.join(dir, "oversized.sqlite");
		const headToken = "HEAD_RULE_3141";
		const tailToken = "TAIL_REPLACE_2718";
		const seenSummaryPrompts: string[] = [];

		const gw = await startGateway((body, res, _idx, raw) => {
			if (isSummaryRequest(body)) {
				const txt = JSON.stringify(body.input ?? []);
				seenSummaryPrompts.push(txt);
				expect(body.tools).toBeUndefined();
				return sendText(res, `摘要：初始规则 ${headToken}；结尾更正 ${tailToken} [msg:1]。`, "sum_ok");
			}
			// Enforce simulated cap so raw 9,000-char user msg must be compacted before turn 2 finishes.
			if (raw.length > 3_500) {
				return sendHttpError(res, 400, "Your input exceeds the context window of this model");
			}
			return sendText(res, "ok_after_compact", "m_ok");
		});

		const rt1 = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		}).runtime;
		let closed = false;
		onTestFinished(async () => {
			if (!closed) {
				closed = true;
				await rt1.close();
			}
		});
		const s = rt1.createSession({ id: "s_big", role: "secretary", enableHistoryRead: true });
		const bigPrompt = `${headToken}：最初五条限制。${"填充背景段落文字，用于构造超长单条用户输入。".repeat(300)}${tailToken}`;
		const r1 = rt1.submit(s.id, bigPrompt);
		await rt1.waitForRun(s.id, r1.runId);
		const r2 = rt1.submit(s.id, "第二轮短追问");
		await rt1.waitForRun(s.id, r2.runId);
		expect(seenSummaryPrompts.length).toBeGreaterThanOrEqual(1);
		expect(seenSummaryPrompts[0]).toContain("excerpted=true");
		expect(seenSummaryPrompts[0]).toContain(headToken);
		expect(seenSummaryPrompts[0]).toContain(tailToken);
		const sum = rt1.getSessionSummary(s.id);
		expect(sum).toBeDefined();
		expect(sum!.summaryText).toContain(headToken);
		expect(sum!.summaryText).toContain(tailToken);

		closed = true;
		await rt1.close();

		const rt2 = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
		}).runtime;
		onTestFinished(() => rt2.close());
		const reopenedSum = rt2.getSessionSummary(s.id);
		expect(reopenedSum?.summaryText).toContain(tailToken);
		// Original verbatim message still readable via history_read!
		const firstMsg = rt2.getHistory(s.id).find((m) => m.role === "user")!;
		const recall = rt2.readStoredToolResult(s.id, { ref: `msg:${firstMsg.id}` }, { mode: "outline" });
		expect(recall.ok).toBe(true);
		if (recall.ok) {
			expect(recall.view.text).toContain(headToken);
			expect(recall.view.text).toContain(tailToken);
		}
	});
});
