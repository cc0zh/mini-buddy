import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { Agent, type AgentEvent, type AgentMessage, type AgentTool, type StreamFn } from "../src/engine/index.ts";

function createOfflineModel(): Model<"openai-responses"> {
	return {
		id: "offline-mock-v1",
		name: "Offline Mock Model",
		api: "openai-responses",
		provider: "offline-mock",
		baseUrl: "https://offline.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
	};
}

function createZeroUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createMockAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
	errorMessage?: string,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "offline-mock",
		model: "offline-mock-v1",
		usage: createZeroUsage(),
		stopReason,
		...(errorMessage === undefined ? {} : { errorMessage }),
		timestamp: Date.now(),
	};
}

function createStreamingMock(planner: (callIndex: number, context: TranscriptContext) => AssistantMessage): {
	streamFn: StreamFn;
	contexts: TranscriptContext[];
	getCallCount: () => number;
} {
	const contexts: TranscriptContext[] = [];
	let callIndex = 0;

	const streamFn: StreamFn = (_model, context) => {
		const currentIndex = callIndex++;
		contexts.push(context);
		const stream = createAssistantMessageEventStream();
		const finalMessage = planner(currentIndex, context);

		queueMicrotask(() => {
			if (finalMessage.stopReason === "error" || finalMessage.stopReason === "aborted") {
				stream.push({ type: "error", reason: finalMessage.stopReason, error: finalMessage });
				return;
			}

			const partial: AssistantMessage = { ...finalMessage, content: [] };
			stream.push({ type: "start", partial: { ...partial, content: [] } });

			for (let i = 0; i < finalMessage.content.length; i++) {
				const block = finalMessage.content[i];
				if (block.type === "text") {
					partial.content = [...partial.content, { type: "text", text: "" }];
					stream.push({
						type: "text_start",
						contentIndex: i,
						partial: { ...partial, content: [...partial.content] },
					});
					if (block.text.length > 0) {
						partial.content[i] = { type: "text", text: block.text };
						stream.push({
							type: "text_delta",
							contentIndex: i,
							delta: block.text,
							partial: { ...partial, content: [...partial.content] },
						});
					}
					stream.push({
						type: "text_end",
						contentIndex: i,
						content: block.text,
						partial: { ...partial, content: [...partial.content] },
					});
				} else if (block.type === "toolCall") {
					partial.content = [...partial.content, block];
					stream.push({
						type: "toolcall_start",
						contentIndex: i,
						partial: { ...partial, content: [...partial.content] },
					});
					stream.push({
						type: "toolcall_end",
						contentIndex: i,
						toolCall: block,
						partial: { ...partial, content: [...partial.content] },
					});
				}
			}

			const reason = finalMessage.stopReason === "toolUse" ? "toolUse" : "stop";
			stream.push({ type: "done", reason, message: finalMessage });
		});

		return stream;
	};

	return {
		streamFn,
		contexts,
		getCallCount: () => callIndex,
	};
}

function textFromMessage(message: AgentMessage | undefined): string {
	if (!message || (message.role !== "assistant" && message.role !== "toolResult")) {
		return "";
	}
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
}

describe("mini-buddy engine offline E2E (via src/engine/index.ts)", () => {
	it("handles empty string, whitespace-only input, and empty assistant response cleanly", async () => {
		const mock = createStreamingMock((callIndex, context) => {
			const userText = context.messages
				.filter((m) => m.role === "user")
				.map((m) =>
					typeof m.content === "string"
						? m.content
						: m.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
				);
			if (callIndex === 0) {
				expect(userText).toEqual([""]);
				return createMockAssistantMessage([{ type: "text", text: "empty-ack" }]);
			}
			if (callIndex === 1) {
				expect(userText).toEqual(["", "   \t\n  "]);
				return createMockAssistantMessage([]);
			}
			throw new Error(`Unexpected callIndex ${callIndex}`);
		});

		const events: AgentEvent[] = [];
		const agent = new Agent({
			initialState: { model: createOfflineModel(), tools: [] },
			streamFn: mock.streamFn,
		});
		agent.subscribe((e) => {
			events.push(e);
		});

		await agent.prompt("");
		expect(mock.getCallCount()).toBe(1);
		expect(textFromMessage(agent.state.messages.at(-1))).toBe("empty-ack");
		expect(agent.state.isStreaming).toBe(false);

		await agent.prompt("   \t\n  ");
		expect(mock.getCallCount()).toBe(2);
		const last = agent.state.messages.at(-1);
		expect(last?.role).toBe("assistant");
		expect(textFromMessage(last)).toBe("");
		expect(events.filter((e) => e.type === "agent_end")).toHaveLength(2);
		expect(agent.state.pendingToolCalls.size).toBe(0);
	});

	it("handles format variants: CJK/multiline user message, structured content blocks, and reordered tool args", async () => {
		const receivedArgs: Array<{ tag: string; count: number; note?: string }> = [];
		const tagToolSchema = obj({
			tag: str(),
			count: num(),
			note: opt(str()),
		});
		const tagTool: AgentTool<typeof tagToolSchema> = {
			name: "record_tag",
			label: "Record Tag",
			description: "Records a tag entry",
			parameters: tagToolSchema,
			async execute(_id, params) {
				receivedArgs.push(params);
				return {
					content: [{ type: "text", text: `ok:${params.tag}:${params.count}:${params.note ?? ""}` }],
					details: { recorded: true },
				};
			},
		};

		const mock = createStreamingMock((callIndex, context) => {
			if (callIndex === 0) {
				return createMockAssistantMessage(
					[
						{
							type: "toolCall",
							id: "fmt-1",
							name: "record_tag",
							// Deliberately reversed key order + unicode + whitespace
							arguments: { note: "  中文\t换行\n  ", count: 42, tag: "alpha-β" },
						},
					],
					"toolUse",
				);
			}
			const toolResults = context.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
			expect(toolResults).toHaveLength(1);
			expect(toolResults[0].isError).toBe(false);
			return createMockAssistantMessage([{ type: "text", text: `summary=${textFromMessage(toolResults[0])}` }]);
		});

		const agent = new Agent({
			initialState: {
				systemPrompt: "System: offline verification.",
				model: createOfflineModel(),
				tools: [tagTool],
			},
			streamFn: mock.streamFn,
		});

		const batch: AgentMessage[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "第一行  \r\n" },
					{ type: "text", text: "  Second line: café 🚀" },
				],
				timestamp: 1000,
			},
		];
		await agent.prompt(batch);

		expect(mock.getCallCount()).toBe(2);
		expect(receivedArgs).toEqual([{ tag: "alpha-β", count: 42, note: "  中文\t换行\n  " }]);
		expect(textFromMessage(agent.state.messages.at(-1))).toBe("summary=ok:alpha-β:42:  中文\t换行\n  ");
	});

	it("pairs multi-tool successes, isError results, thrown errors, blocked calls, validation errors, and unknown tools", async () => {
		const execCounts: Record<string, number> = { ok: 0, softFail: 0, throwFail: 0, blocked: 0 };

		const okSchema = obj({ value: str() });
		const okTool: AgentTool<typeof okSchema> = {
			name: "ok_tool",
			label: "OK",
			description: "Succeeds",
			parameters: okSchema,
			async execute(_id, params) {
				execCounts.ok++;
				return { content: [{ type: "text", text: `val=${params.value}` }], details: { ok: true } };
			},
		};
		const softFailTool: AgentTool = {
			name: "soft_fail",
			label: "Soft Fail",
			description: "Returns isError: true",
			parameters: obj({}),
			async execute() {
				execCounts.softFail++;
				return { content: [{ type: "text", text: "soft-failure" }], details: { code: "E_SOFT" }, isError: true };
			},
		};
		const throwFailTool: AgentTool = {
			name: "throw_fail",
			label: "Throw Fail",
			description: "Throws an error",
			parameters: obj({}),
			async execute() {
				execCounts.throwFail++;
				throw new Error("boom-runtime");
			},
		};
		const blockedTool: AgentTool = {
			name: "blocked_tool",
			label: "Blocked",
			description: "Blocked by beforeToolCall",
			parameters: obj({}),
			async execute() {
				execCounts.blocked++;
				return { content: [{ type: "text", text: "should-not-run" }], details: {} };
			},
		};

		const mock = createStreamingMock((callIndex, context) => {
			if (callIndex === 0) {
				return createMockAssistantMessage(
					[
						{ type: "toolCall", id: "c1", name: "ok_tool", arguments: { value: "good" } },
						{ type: "toolCall", id: "c2", name: "soft_fail", arguments: {} },
						{ type: "toolCall", id: "c3", name: "throw_fail", arguments: {} },
						{ type: "toolCall", id: "c4", name: "blocked_tool", arguments: {} },
						{
							type: "toolCall",
							id: "c5",
							name: "ok_tool",
							arguments: { value: { nested: true } as unknown as string },
						},
						{ type: "toolCall", id: "c6", name: "nonexistent_tool", arguments: {} },
						{ type: "toolCall", id: "c7", name: "ok_tool", arguments: { value: 12345 as unknown as string } },
					],
					"toolUse",
				);
			}
			const toolResults = context.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
			expect(toolResults.map((r) => r.toolCallId)).toEqual(["c1", "c2", "c3", "c4", "c5", "c6", "c7"]);
			return createMockAssistantMessage([{ type: "text", text: `paired:${toolResults.length}` }]);
		});

		const agent = new Agent({
			initialState: {
				model: createOfflineModel(),
				tools: [okTool, softFailTool, throwFailTool, blockedTool],
			},
			beforeToolCall: async ({ toolCall }) => {
				if (toolCall.name === "blocked_tool") {
					return { block: true, reason: "denied-by-policy" };
				}
				return undefined;
			},
			streamFn: mock.streamFn,
		});

		await agent.prompt("run mixed batch");

		expect(mock.getCallCount()).toBe(2);
		// c1 succeeds, c5 fails validation (non-coercible object), c7 coerces scalar 12345 -> "12345"
		expect(execCounts).toEqual({ ok: 2, softFail: 1, throwFail: 1, blocked: 0 });

		const toolResults = agent.state.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
		expect(toolResults.map((r) => [r.toolCallId, r.isError])).toEqual([
			["c1", false],
			["c2", true],
			["c3", true],
			["c4", true],
			["c5", true],
			["c6", true],
			["c7", false],
		]);
		expect(textFromMessage(toolResults[0])).toBe("val=good");
		expect(textFromMessage(toolResults[1])).toBe("soft-failure");
		expect(toolResults[1].details).toEqual({ code: "E_SOFT" });
		expect(textFromMessage(toolResults[2])).toBe("boom-runtime");
		expect(textFromMessage(toolResults[3])).toBe("denied-by-policy");
		expect(textFromMessage(toolResults[4])).toContain('Validation failed for tool "ok_tool"');
		expect(textFromMessage(toolResults[5])).toBe("Tool nonexistent_tool not found");
		expect(textFromMessage(toolResults[6])).toBe("val=12345");
		expect(textFromMessage(agent.state.messages.at(-1))).toBe("paired:7");
	});

	it("handles extreme boundary payloads: 50KB prompt, 20 parallel paired tool calls, and error stopReason exit", async () => {
		const bigPrompt = "X".repeat(50_000);
		let executed = 0;

		const indexSchema = obj({ idx: num() });
		const indexTool: AgentTool<typeof indexSchema> = {
			name: "idx_echo",
			label: "Index Echo",
			description: "Returns index after small jitter",
			parameters: indexSchema,
			async execute(_id, params) {
				executed++;
				// Reverse delay to verify source-order result pairing despite completion order
				await new Promise((resolve) => setTimeout(resolve, (20 - params.idx) % 5));
				return {
					content: [{ type: "text", text: `#${params.idx}` }],
					details: { idx: params.idx },
				};
			},
		};

		const mock = createStreamingMock((callIndex, context) => {
			if (callIndex === 0) {
				const lastUser = context.messages.find((m) => m.role === "user");
				const userText =
					lastUser && typeof lastUser.content !== "string"
						? lastUser.content.map((b) => (b.type === "text" ? b.text : "")).join("")
						: "";
				expect(userText.length).toBe(50_000);
				return createMockAssistantMessage(
					Array.from({ length: 20 }, (_, i) => ({
						type: "toolCall" as const,
						id: `batch-${i}`,
						name: "idx_echo",
						arguments: { idx: i },
					})),
					"toolUse",
				);
			}
			if (callIndex === 1) {
				const results = context.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
				expect(results.map((r) => r.toolCallId)).toEqual(Array.from({ length: 20 }, (_, i) => `batch-${i}`));
				return createMockAssistantMessage([{ type: "text", text: "all-20-done" }]);
			}
			if (callIndex === 2) {
				return createMockAssistantMessage([], "error", "simulated-provider-failure");
			}
			throw new Error(`Unexpected callIndex ${callIndex}`);
		});

		const agent = new Agent({
			initialState: { model: createOfflineModel(), tools: [indexTool] },
			toolExecution: "parallel",
			streamFn: mock.streamFn,
		});

		await agent.prompt(bigPrompt);
		expect(executed).toBe(20);
		expect(mock.getCallCount()).toBe(2);
		expect(textFromMessage(agent.state.messages.at(-1))).toBe("all-20-done");

		// Hard error exit should not trigger extra turns
		await agent.prompt("trigger error");
		expect(mock.getCallCount()).toBe(3);
		expect(agent.state.errorMessage).toBe("simulated-provider-failure");
		expect(agent.state.isStreaming).toBe(false);
	});
});
