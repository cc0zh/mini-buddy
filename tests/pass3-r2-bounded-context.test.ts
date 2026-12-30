import fs from "node:fs";
import path from "node:path";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	type Model,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	createReadOnlyFoldStrategy,
	DEFAULT_FOLD_THRESHOLD_CHARS,
	DEFAULT_KEEP_RECENT_TOOL_TURNS,
	DEFAULT_WORKER_FILE_MAX_ITEM_BYTES,
	DEFAULT_WORKER_FILE_TOTAL_BUDGET_BYTES,
} from "../src/context/index.ts";
import type { AgentMessage } from "../src/engine/index.ts";
import { Runtime } from "../src/runtime/index.ts";
import { createFileReadTool } from "../src/tools/index.ts";
import { makeTempDir } from "./helpers/resources.ts";

function fakeModel(contextWindow = 128_000): Model<"openai-completions"> {
	return {
		id: "fake-ctx-model",
		name: "fake-ctx-model",
		api: "openai-completions",
		provider: "fake",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 4_096,
	};
}

function asst(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "toolUse",
	inputUsage = 0,
	timestamp = 1,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "fake",
		model: "fake-ctx-model",
		usage: {
			input: inputUsage,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: inputUsage + 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp,
	};
}

function mkTurn(
	id: string,
	toolName: string,
	pathArg: string,
	text: string,
	opts?: { isError?: boolean; details?: Record<string, string | number | boolean | null>; timestamp?: number },
): AgentMessage[] {
	const ts = opts?.timestamp ?? 1;
	return [
		asst([{ type: "toolCall", id, name: toolName, arguments: { path: pathArg } }], "toolUse", 0, ts),
		{
			role: "toolResult",
			toolCallId: id,
			toolName,
			content: [{ type: "text", text }],
			details: opts?.details,
			isError: opts?.isError ?? false,
			timestamp: ts,
		},
	];
}

function mkFile(name: string, bodyChars: number, truncated = false): string {
	return `[file_read] path=${name} lines=1-80 totalLines=80 truncated=${truncated} version=v1\n${"条目-金额2400 ".repeat(Math.ceil(bodyChars / 10)).slice(0, bodyChars)}`;
}

function run(
	strat: ReturnType<typeof createReadOnlyFoldStrategy>,
	opts: {
		role?: string;
		contextWindow?: number;
		pressureOverride?: "pressure" | "tight";
		canRecall?: boolean;
		messages: AgentMessage[];
	},
) {
	return strat.transform({
		sessionId: opts.role === "worker" ? "wrk_t" : "sec_t",
		role: opts.role ?? "worker",
		messages: opts.messages,
		model: { contextWindow: opts.contextWindow ?? 128_000, maxTokens: 4_096 },
		pressureOverride: opts.pressureOverride,
		canRecall: opts.canRecall ?? true,
		resolveToolResultRef: (msg) => {
			if (msg.role !== "toolResult") return undefined;
			return { ref: `msg:${msg.toolCallId}`, messageId: 1, toolCallId: msg.toolCallId };
		},
	});
}

describe("Bounded low-pressure Worker file_read retention", () => {
	const bounded = createReadOnlyFoldStrategy();
	// Explicit foldThresholdChars disables the default low-pressure retention extension.
	const strict = createReadOnlyFoldStrategy({
		foldThresholdChars: DEFAULT_FOLD_THRESHOLD_CHARS,
		keepRecentToolTurns: DEFAULT_KEEP_RECENT_TOOL_TURNS,
	});

	it("handles 4,000 / 4,001 boundary, empty text, and mixed ZH/EN contiguous byte caps", () => {
		const m4000: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("f1", "file_read", "b.txt", "a".repeat(4_000)),
			...mkTurn("e1", "file_read", "empty.txt", ""),
			...mkTurn("c1", "calculate", "x", "1"),
			...mkTurn("c2", "calculate", "x", "2"),
		];
		const m4001: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("f1", "file_read", "b.txt", "a".repeat(4_001)),
			...mkTurn("c1", "calculate", "x", "1"),
			...mkTurn("c2", "calculate", "x", "2"),
		];
		expect(run(strict, { messages: m4000 }).stats.foldedCount).toBe(0);
		expect(run(strict, { messages: m4001 }).stats.foldedCount).toBe(1);
		expect(run(bounded, { messages: m4001 }).stats.foldedCount).toBe(0);

		// Mixed ZH/EN real-scale 3 docs (~32-36 KB UTF-8 total <= 40,000 B): all 3 retained.
		const threeDocs: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("d1", "file_read", "a.txt", mkFile("a.txt", 5_700)),
			...mkTurn("d2", "file_read", "b.txt", mkFile("b.txt", 5_500)),
			...mkTurn("d3", "file_read", "c.txt", mkFile("c.txt", 4_100)),
			...mkTurn("c1", "calculate", "x", "1"),
		];
		const r3 = run(bounded, { messages: threeDocs });
		expect(run(strict, { messages: threeDocs }).stats.foldedCount).toBe(2);
		expect(r3.stats.foldedCount).toBe(0);
		expect(r3.budget?.estimateSource).toBe("local_estimate");
		expect(r3.budget?.level).toBe("normal");
		expect(r3.stats.transformedUtf8Bytes).toBeLessThanOrEqual(DEFAULT_WORKER_FILE_TOTAL_BUDGET_BYTES + 2_000);

		// Pure Chinese 3x 5,500c (~49.5 KB > 40,000 B): newest 2 already consume 33 KB, so oldest stays folded.
		const zh3: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("z1", "file_read", "z1.txt", "中文".repeat(2_750)),
			...mkTurn("z2", "file_read", "z2.txt", "中文".repeat(2_750)),
			...mkTurn("z3", "file_read", "z3.txt", "中文".repeat(2_750)),
			...mkTurn("c1", "calculate", "x", "1"),
		];
		expect(run(bounded, { messages: zh3 }).stats.foldedCount).toBe(1);

		// Contiguous newest-suffix rule (`break`): newer oversized file stops older small file from being cherry-picked.
		const gapCase: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("old", "file_read", "old.txt", "x".repeat(5_000)),
			...mkTurn("newbig", "file_read", "big.txt", "y".repeat(DEFAULT_WORKER_FILE_MAX_ITEM_BYTES + 1_000)),
			...mkTurn("c1", "calculate", "x", "1"),
			...mkTurn("c2", "calculate", "x", "2"),
		];
		expect(run(bounded, { messages: gapCase }).stats.foldedCount).toBe(2);
	});

	it("uses structured truncated metadata instead of matching filename/body text", () => {
		const detTruncNoMarker: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("f1", "file_read", "big.txt", `[file_read] path=big.txt lines=1-50\n${"x".repeat(5_000)}`, {
				details: { ok: true, truncated: true },
			}),
			...mkTurn("c1", "calculate", "x", "1"),
			...mkTurn("c2", "calculate", "x", "2"),
		];
		expect(run(bounded, { messages: detTruncNoMarker }).stats.foldedCount).toBe(1);

		const nameAndBodyTrick: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn(
				"f1",
				"file_read",
				"a truncated=true.txt",
				`[file_read] path=a truncated=true.txt lines=1-5 truncated=false\ntruncated=true\n${"x".repeat(5_000)}`,
				{ details: { ok: true, truncated: false } },
			),
			...mkTurn("c1", "calculate", "x", "1"),
			...mkTurn("c2", "calculate", "x", "2"),
		];
		expect(run(bounded, { messages: nameAndBodyTrick }).stats.foldedCount).toBe(0);
	});

	it("never trusts stale usage_anchored when restoring the last folded message would exceed soft limit", () => {
		// window=64000, maxTokens=4096 -> maxInput=55808 -> softLimit=floor(55808*0.85)=47436
		// 3 tool turns (f1, p0, c1) so default keepRecentToolTurns=2 genuinely folds f1 before retention checks.
		const nearLimit: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn(
				"f1",
				"file_read",
				"d1.txt",
				`[file_read] path=d1.txt lines=1-50 truncated=false\n${"a".repeat(9_500)}`,
				{
					details: { ok: true, truncated: false },
					timestamp: 10,
				},
			),
			...mkTurn("p0", "calculate", "x", "a".repeat(159_500), { timestamp: 10 }),
			...mkTurn("c1", "calculate", "x", "1", { timestamp: 10 }),
			asst([{ type: "text", text: "ok" }], "stop", 45_000, 20),
		];
		expect(run(strict, { messages: nearLimit, contextWindow: 64_000 }).stats.foldedCount).toBe(1);
		const res = run(bounded, { messages: nearLimit, contextWindow: 64_000 });
		expect(res.stats.foldedCount).toBe(1);
		expect(res.budget?.estimateSource).toBe("local_estimate");
	});

	it("preserves folding for tiny windows, pressureOverride, Secretary snapshots, web_fetch, and canRecall=false", () => {
		const threeMedium: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("d1", "file_read", "a.txt", mkFile("a.txt", 5_200)),
			...mkTurn("d2", "file_read", "b.txt", mkFile("b.txt", 5_200)),
			...mkTurn("d3", "file_read", "c.txt", mkFile("c.txt", 5_200)),
			...mkTurn("c1", "calculate", "x", "1"),
		];
		expect(run(bounded, { messages: threeMedium, contextWindow: 4_096 }).stats.foldedCount).toBe(
			run(strict, { messages: threeMedium, contextWindow: 4_096 }).stats.foldedCount,
		);
		expect(run(bounded, { messages: threeMedium, pressureOverride: "pressure" }).stats.foldedCount).toBe(
			run(strict, { messages: threeMedium, pressureOverride: "pressure" }).stats.foldedCount,
		);
		expect(run(bounded, { messages: threeMedium, pressureOverride: "tight" }).stats.foldedCount).toBe(
			run(strict, { messages: threeMedium, pressureOverride: "tight" }).stats.foldedCount,
		);
		const secReads: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...Array.from({ length: 4 }, (_, i) => mkTurn(`s${i}`, "session_read", "wrk_1", "x".repeat(6_000))).flat(),
		];
		expect(run(bounded, { role: "secretary", messages: secReads }).stats.foldedCount).toBe(
			run(strict, { role: "secretary", messages: secReads }).stats.foldedCount,
		);
		const webReads: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...Array.from({ length: 3 }, (_, i) =>
				mkTurn(`w${i}`, "web_fetch", `https://e/${i}`, "y".repeat(6_000)),
			).flat(),
			...mkTurn("c1", "calculate", "x", "1"),
		];
		expect(run(bounded, { messages: webReads }).stats.foldedCount).toBe(
			run(strict, { messages: webReads }).stats.foldedCount,
		);
		expect(run(bounded, { messages: threeMedium, canRecall: false }).stats.foldedCount).toBe(0);
	});

	it("default Runtime Worker preserves structured truncated metadata across SQLite restart", async () => {
		const base = makeTempDir("mb-r2-ctx-rt-");
		const ro = path.join(base, "docs");
		fs.mkdirSync(ro, { recursive: true });
		const dbPath = path.join(base, "state.db");
		// File 1: complete file with literal "truncated=true" in filename AND body (>4k chars).
		const okName = "note truncated=true.txt";
		fs.writeFileSync(path.join(ro, okName), `line1 truncated=true\n${"x".repeat(4_800)}\n`, "utf8");
		// File 2: real truncated read via maxLines=2 (>4k chars in first 2 lines).
		fs.writeFileSync(path.join(ro, "cut.txt"), `${"y".repeat(2_200)}\n${"z".repeat(2_200)}\nextra\n`, "utf8");

		const captured: Context[] = [];
		const makeRt = () => new Runtime({ dbPath, defaultModel: fakeModel(128_000), now: () => 1803000000000 });
		const makeStream = (steps: AssistantMessage[]) => {
			let i = 0;
			return (_m: Model<any>, ctx: Context) => {
				captured.push(ctx);
				const msg = steps[i++] ?? asst([{ type: "text", text: "done" }], "stop");
				const s = createAssistantMessageEventStream();
				queueMicrotask(() => s.push({ type: "done", reason: msg.stopReason as never, message: msg }));
				return s;
			};
		};
		const readTool = createFileReadTool({ allowedRoots: [ro], limits: { maxLines: 2 } });
		const readFull = createFileReadTool({ allowedRoots: [ro] });

		const rt1 = makeRt();
		try {
			rt1.createSession({ id: "wrk_rt", role: "worker", systemPrompt: "wrk" });
			rt1.configureSession("wrk_rt", {
				model: fakeModel(128_000),
				enableHistoryRead: true,
				streamFn: makeStream([
					asst([{ type: "toolCall", id: "r_ok", name: "file_read", arguments: { path: okName } }]),
					asst([{ type: "toolCall", id: "r_cut", name: "file_read", arguments: { path: "cut.txt" } }]),
					asst([{ type: "text", text: "paused" }], "stop"),
				]),
				tools: [
					{
						tool: {
							...readFull,
							execute: (id, params, sig) =>
								params.path === "cut.txt"
									? readTool.execute(id, params, sig)
									: readFull.execute(id, params, sig),
						},
					},
				],
			});
			const s1 = rt1.submit("wrk_rt", "read both");
			await rt1.waitForRun("wrk_rt", s1.runId);
		} finally {
			rt1.close();
		}

		// Reopen SQLite and run 2 more turns so both reads age past keepRecentToolTurns=2.
		const rt2 = makeRt();
		try {
			captured.length = 0;
			rt2.configureSession("wrk_rt", {
				model: fakeModel(128_000),
				enableHistoryRead: true,
				streamFn: makeStream([
					asst([{ type: "toolCall", id: "d1", name: "file_read", arguments: { path: "short1.txt" } }]),
					asst([{ type: "toolCall", id: "d2", name: "file_read", arguments: { path: "short2.txt" } }]),
					asst([{ type: "text", text: "verified" }], "stop"),
				]),
				tools: [{ tool: readFull }],
			});
			fs.writeFileSync(path.join(ro, "short1.txt"), "s1\n", "utf8");
			fs.writeFileSync(path.join(ro, "short2.txt"), "s2\n", "utf8");
			const s2 = rt2.submit("wrk_rt", "continue after restart");
			await rt2.waitForRun("wrk_rt", s2.runId);

			const lastMsgs = captured[captured.length - 1]?.messages ?? [];
			const textOf = (callId: string) => {
				const m = lastMsgs.find(
					(x) => x.role === "toolResult" && (x as { toolCallId?: string }).toolCallId === callId,
				);
				return m && Array.isArray(m.content) && m.content[0]?.type === "text" ? m.content[0].text : "";
			};
			// Complete file with tricky filename/body must stay verbatim; real truncated read must stay folded!
			expect(textOf("r_ok").startsWith("[file_read]")).toBe(true);
			expect(textOf("r_cut").startsWith("[folded_tool_result")).toBe(true);
		} finally {
			rt2.close();
		}
	});
});
