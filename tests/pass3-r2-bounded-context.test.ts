import { describe, expect, it } from "vitest";
import {
	createReadOnlyFoldStrategy,
	DEFAULT_WORKER_FILE_MAX_ITEM_CHARS,
	DEFAULT_WORKER_FILE_TOTAL_BUDGET_CHARS,
} from "../src/context/index.ts";
import type { AgentMessage } from "../src/engine/index.ts";

function mkTurn(id: string, toolName: string, pathArg: string, text: string, isError = false): AgentMessage[] {
	return [
		{
			role: "assistant",
			content: [{ type: "toolCall", id, name: toolName, arguments: { path: pathArg } }],
			api: "openai-completions",
			provider: "fake",
			model: "fake",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		},
		{
			role: "toolResult",
			toolCallId: id,
			toolName,
			content: [{ type: "text", text }],
			isError,
			timestamp: 1,
		},
	];
}

function mkCalc(id: string): AgentMessage[] {
	return mkTurn(id, "calculate", "x", "42");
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
	const strict = createReadOnlyFoldStrategy({ workerFileRetention: false });

	it("handles exact 4,000 / 4,001 char boundary cleanly", () => {
		const m4000: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("f1", "file_read", "b.txt", "a".repeat(4_000)),
			...mkCalc("c1"),
			...mkCalc("c2"),
		];
		const m4001: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("f1", "file_read", "b.txt", "a".repeat(4_001)),
			...mkCalc("c1"),
			...mkCalc("c2"),
		];
		expect(
			strict.transform({
				sessionId: "w",
				role: "worker",
				messages: m4000,
				model: { contextWindow: 128_000, maxTokens: 4_096 },
				canRecall: true,
				resolveToolResultRef: () => ({ ref: "msg:1", messageId: 1 }),
			}).stats.foldedCount,
		).toBe(0);
		expect(run(strict, { messages: m4001 }).stats.foldedCount).toBe(1);
		expect(run(bounded, { messages: m4001 }).stats.foldedCount).toBe(0);
	});

	it("retains 3 real-scale source docs under low pressure, and folds oldest beyond total/age cap in long sessions", () => {
		const threeDocs: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("d1", "file_read", "a.txt", mkFile("a.txt", 5_700)),
			...mkTurn("d2", "file_read", "b.txt", mkFile("b.txt", 5_500)),
			...mkTurn("d3", "file_read", "c.txt", mkFile("c.txt", 4_100)),
			...mkCalc("c1"),
		];
		const rStrict = run(strict, { messages: threeDocs });
		const rBounded = run(bounded, { messages: threeDocs });
		expect(rStrict.stats.foldedCount).toBe(2);
		expect(rBounded.stats.foldedCount).toBe(0);
		expect(rBounded.budget?.level).toBe("normal");
		expect(rBounded.stats.transformedChars).toBeLessThanOrEqual(DEFAULT_WORKER_FILE_TOTAL_BUDGET_CHARS);

		// 8 continuous 5,500c docs (~44k total): oldest docs must still fold under strict bounds!
		const eightDocs: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...Array.from({ length: 8 }, (_, i) =>
				mkTurn(`d${i}`, "file_read", `doc-${i}.txt`, mkFile(`doc-${i}.txt`, 5_500)),
			).flat(),
		];
		const r8 = run(bounded, { messages: eightDocs });
		expect(r8.stats.foldedCount).toBeGreaterThanOrEqual(3);
		const unFoldedLarge = r8.messages.filter(
			(m) => m.role === "toolResult" && m.content[0]?.type === "text" && m.content[0].text.startsWith("[file_read]"),
		);
		expect(unFoldedLarge.length).toBeLessThanOrEqual(5);
	});

	it("preserves folding for tiny windows, huge single files, truncated files, pressureOverride, Secretary snapshots, and non-file tools", () => {
		const threeMedium: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("d1", "file_read", "a.txt", mkFile("a.txt", 5_200)),
			...mkTurn("d2", "file_read", "b.txt", mkFile("b.txt", 5_200)),
			...mkTurn("d3", "file_read", "c.txt", mkFile("c.txt", 5_200)),
			...mkCalc("c1"),
		];
		// Tiny window (<64k): zero extra retention.
		expect(run(bounded, { messages: threeMedium, contextWindow: 32_000 }).stats.foldedCount).toBe(
			run(strict, { messages: threeMedium, contextWindow: 32_000 }).stats.foldedCount,
		);
		expect(run(bounded, { messages: threeMedium, contextWindow: 4_096 }).stats.foldedCount).toBe(
			run(strict, { messages: threeMedium, contextWindow: 4_096 }).stats.foldedCount,
		);
		// Explicit pressure / tight override: identical forced folding.
		expect(run(bounded, { messages: threeMedium, pressureOverride: "pressure" }).stats.foldedCount).toBe(
			run(strict, { messages: threeMedium, pressureOverride: "pressure" }).stats.foldedCount,
		);
		expect(run(bounded, { messages: threeMedium, pressureOverride: "tight" }).stats.foldedCount).toBe(
			run(strict, { messages: threeMedium, pressureOverride: "tight" }).stats.foldedCount,
		);
		// Huge single file (>10k): still folded.
		const huge: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("h1", "file_read", "huge.txt", mkFile("huge.txt", DEFAULT_WORKER_FILE_MAX_ITEM_CHARS + 500)),
			...mkCalc("c1"),
			...mkCalc("c2"),
		];
		expect(run(bounded, { messages: huge }).stats.foldedCount).toBe(1);
		// Truncated file_read: still folded.
		const trunc: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...mkTurn("t1", "file_read", "trunc.txt", mkFile("trunc.txt", 5_200, true)),
			...mkCalc("c1"),
			...mkCalc("c2"),
		];
		expect(run(bounded, { messages: trunc }).stats.foldedCount).toBe(1);
		// Secretary session_read: unchanged.
		const secReads: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...Array.from({ length: 4 }, (_, i) => mkTurn(`s${i}`, "session_read", "wrk_1", "x".repeat(6_000))).flat(),
		];
		expect(run(bounded, { role: "secretary", messages: secReads }).stats.foldedCount).toBe(
			run(strict, { role: "secretary", messages: secReads }).stats.foldedCount,
		);
		// Non-file web_fetch: unchanged.
		const webReads: AgentMessage[] = [
			{ role: "system", content: "s", timestamp: 1 },
			{ role: "user", content: "u", timestamp: 1 },
			...Array.from({ length: 3 }, (_, i) =>
				mkTurn(`w${i}`, "web_fetch", `https://e/${i}`, "y".repeat(6_000)),
			).flat(),
			...mkCalc("c1"),
		];
		expect(run(bounded, { messages: webReads }).stats.foldedCount).toBe(
			run(strict, { messages: webReads }).stats.foldedCount,
		);
		// canRecall=false: never folds.
		expect(run(bounded, { messages: threeMedium, canRecall: false }).stats.foldedCount).toBe(0);
	});
});
