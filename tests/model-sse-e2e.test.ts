import http from "node:http";
import type { AddressInfo } from "node:net";
import type { AssistantMessage, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import { Agent, type AgentEvent, runAgentLoop } from "../src/engine/index.ts";
import {
	createConversationAgent,
	createCustomOpenAIProvider,
	createEnvOnlyAuthContext,
	createModelRegistry,
	formatMissingConfigHint,
	listProvidersWithAuth,
	listToolCapableModels,
	selectConfiguredModel,
} from "../src/model/index.ts";

interface RecordedRequest {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
	body: unknown;
}

interface LocalGateway {
	baseUrl: string;
	requests: RecordedRequest[];
	close: () => Promise<void>;
}

const openServers: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (openServers.length > 0) {
		const close = openServers.pop();
		await close?.();
	}
});

async function startLocalGateway(
	handler: (req: RecordedRequest, res: http.ServerResponse, index: number, rawReq: http.IncomingMessage) => void,
): Promise<LocalGateway> {
	const requests: RecordedRequest[] = [];
	const server = http.createServer((rawReq, res) => {
		const chunks: Buffer[] = [];
		rawReq.on("data", (chunk: Buffer) => chunks.push(chunk));
		rawReq.on("end", () => {
			const rawBody = Buffer.concat(chunks).toString("utf8");
			let parsedBody: unknown = rawBody;
			try {
				parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
			} catch {
				// Keep raw body text when not JSON.
			}
			const record: RecordedRequest = {
				method: rawReq.method ?? "GET",
				url: rawReq.url ?? "/",
				headers: rawReq.headers,
				body: parsedBody,
			};
			const index = requests.length;
			requests.push(record);
			handler(record, res, index, rawReq);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const close = () =>
		new Promise<void>((resolve) => {
			server.closeAllConnections?.();
			server.close(() => resolve());
		});
	openServers.push(close);
	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		requests,
		close,
	};
}

function writeChatCompletionChunk(
	res: http.ServerResponse,
	model: string,
	delta: Record<string, unknown>,
	finishReason: string | null = null,
): void {
	res.write(
		`data: ${JSON.stringify({
			id: "chatcmpl-local",
			object: "chat.completion.chunk",
			created: 1,
			model,
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		})}\n\n`,
	);
}

function writeChatCompletionToolCallAndEnd(res: http.ServerResponse, model: string, toolName: string): void {
	res.writeHead(200, { "content-type": "text/event-stream" });
	writeChatCompletionChunk(res, model, {
		role: "assistant",
		tool_calls: [{ index: 0, id: "tc-abort-1", type: "function", function: { name: toolName, arguments: "{}" } }],
	});
	writeChatCompletionChunk(res, model, {}, "tool_calls");
	res.write("data: [DONE]\n\n");
	res.end();
}

function textOf(message: AssistantMessage | ToolResultMessage | undefined): string {
	if (!message) return "";
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function createOfflineTestModel(provider = "offline", id = "offline-model"): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "http://127.0.0.1:0/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	};
}

describe("M1-B model registry and credential boundary", () => {
	it("reads credentials strictly from injected env, never probes disk, and never leaks secret values", async () => {
		const sentinelSecret = "sk-test-sentinel-never-log-9f8e7d";
		const authCtx = createEnvOnlyAuthContext({
			OPENAI_API_KEY: sentinelSecret,
			DEEPSEEK_API_KEY: "   \t  ",
		});

		expect(await authCtx.env("OPENAI_API_KEY")).toBe(sentinelSecret);
		expect(await authCtx.env("DEEPSEEK_API_KEY")).toBeUndefined();
		expect(await authCtx.env("MISSING_KEY")).toBeUndefined();
		expect(await authCtx.fileExists("~/.config/gcloud/application_default_credentials.json")).toBe(false);

		const models = createModelRegistry({
			env: {
				OPENAI_API_KEY: sentinelSecret,
				DEEPSEEK_API_KEY: "   ",
			},
		});

		const providers = await listProvidersWithAuth(models);
		const openai = providers.find((p) => p.id === "openai");
		const deepseek = providers.find((p) => p.id === "deepseek");
		expect(openai?.configured).toBe(true);
		expect(openai?.source).toBe("OPENAI_API_KEY");
		expect(openai && openai.modelCount > 0).toBe(true);
		expect(deepseek?.configured).toBe(false);

		const serialized = JSON.stringify(providers);
		expect(serialized).not.toContain(sentinelSecret);

		const selected = await selectConfiguredModel(models, { provider: "openai" });
		expect(selected.model.provider).toBe("openai");
		expect(selected.authSource).toBe("OPENAI_API_KEY");
		expect(JSON.stringify(selected)).not.toContain(sentinelSecret);

		const openaiModels = listToolCapableModels(models, "openai");
		expect(openaiModels.length).toBeGreaterThan(0);

		const hint = formatMissingConfigHint("deepseek");
		expect(hint).toContain("deepseek");
		expect(hint).toContain("OPENAI_API_KEY");
		expect(hint).not.toContain(sentinelSecret);
	});

	it("rejects empty baseUrl/modelId and missing local credentials with non-secret errors", async () => {
		expect(() =>
			createCustomOpenAIProvider({ id: "bad", baseUrl: "   ", modelId: "m1", apiKeyEnv: "TEST_KEY" }),
		).toThrow(/baseUrl/);
		expect(() =>
			createCustomOpenAIProvider({
				id: "bad",
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "",
				apiKeyEnv: "TEST_KEY",
			}),
		).toThrow(/modelId/);

		const models = createModelRegistry({ env: {} });
		await expect(selectConfiguredModel(models)).rejects.toThrow(/No model provider credentials/);
		await expect(selectConfiguredModel(models, { provider: "openai" })).rejects.toThrow(/OPENAI_API_KEY/);
		await expect(selectConfiguredModel(models, { provider: "no-such-provider" })).rejects.toThrow(/Unknown provider/);
	});
});

describe("M1-B real pi-ai HTTP/SSE transport (local controllable gateway)", () => {
	it("streams incremental text deltas and preserves multi-turn Unicode history via openai-completions", async () => {
		const dummyKey = "local-gateway-key-completions";
		const gateway = await startLocalGateway((req, res, index) => {
			expect(req.headers.authorization).toBe(`Bearer ${dummyKey}`);
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (index === 0) {
				writeChatCompletionChunk(res, "local-chat", { role: "assistant", content: "你好，" });
				writeChatCompletionChunk(res, "local-chat", { content: "世界！\r\n" });
				writeChatCompletionChunk(res, "local-chat", { content: "🚀" });
				writeChatCompletionChunk(res, "local-chat", {}, "stop");
			} else {
				const body = req.body as { messages?: Array<{ role: string; content: unknown }> };
				const roles = (body.messages ?? []).map((m) => m.role);
				expect(roles).toEqual(["system", "user", "assistant", "user"]);
				writeChatCompletionChunk(res, "local-chat", { role: "assistant", content: "收到第二轮" });
				writeChatCompletionChunk(res, "local-chat", {}, "stop");
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});

		const provider = createCustomOpenAIProvider({
			id: "local-gw",
			baseUrl: gateway.baseUrl,
			modelId: "local-chat",
			api: "openai-completions",
			apiKeyEnv: "LOCAL_GW_KEY",
		});
		const models = createModelRegistry({ env: { LOCAL_GW_KEY: dummyKey }, providers: [provider] });
		const { model } = await selectConfiguredModel(models, { provider: "local-gw", modelId: "local-chat" });
		const agent = createConversationAgent({ models, model, systemPrompt: "Test system" });

		const deltas: string[] = [];
		const eventTypes: string[] = [];
		agent.subscribe((e: AgentEvent) => {
			eventTypes.push(e.type);
			if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") {
				deltas.push(e.assistantMessageEvent.delta);
			}
		});

		await agent.prompt("第一轮：请用中文\t回答\r\n");
		expect(deltas).toEqual(["你好，", "世界！\r\n", "🚀"]);
		expect(textOf(agent.state.messages.at(-1) as AssistantMessage)).toBe("你好，世界！\r\n🚀");
		expect(agent.state.isStreaming).toBe(false);

		deltas.length = 0;
		await agent.prompt("第二轮追问");
		expect(deltas).toEqual(["收到第二轮"]);
		expect(gateway.requests).toHaveLength(2);
		const secondBody = gateway.requests[1].body as { messages: Array<{ role: string; content: unknown }> };
		const extractBodyText = (content: unknown): string => {
			if (typeof content === "string") return content;
			if (Array.isArray(content)) {
				return content
					.filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && "text" in b)
					.map((b) => b.text)
					.join("");
			}
			return "";
		};
		expect(extractBodyText(secondBody.messages[1].content)).toBe("第一轮：请用中文\t回答\r\n");
		expect(extractBodyText(secondBody.messages[2].content)).toBe("你好，世界！\r\n🚀");
		expect(extractBodyText(secondBody.messages[3].content)).toBe("第二轮追问");
		expect(eventTypes.filter((t) => t === "agent_end")).toHaveLength(2);
	});

	it("streams text through openai-responses SSE transport", async () => {
		const dummyKey = "local-gateway-key-responses";
		const gateway = await startLocalGateway((req, res) => {
			expect(req.url).toContain("/responses");
			expect(req.headers.authorization).toBe(`Bearer ${dummyKey}`);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const emitEvent = (event: string, data: Record<string, unknown>) => {
				res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
			};
			emitEvent("response.output_item.added", {
				type: "response.output_item.added",
				output_index: 0,
				item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] },
			});
			emitEvent("response.output_text.delta", {
				type: "response.output_text.delta",
				item_id: "msg_1",
				output_index: 0,
				content_index: 0,
				delta: "响应A-",
			});
			emitEvent("response.output_text.delta", {
				type: "response.output_text.delta",
				item_id: "msg_1",
				output_index: 0,
				content_index: 0,
				delta: "响应B",
			});
			emitEvent("response.output_item.done", {
				type: "response.output_item.done",
				output_index: 0,
				item: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "响应A-响应B", annotations: [] }],
				},
			});
			emitEvent("response.completed", {
				type: "response.completed",
				response: {
					id: "resp_1",
					status: "completed",
					usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 },
				},
			});
			res.end();
		});

		const provider = createCustomOpenAIProvider({
			id: "local-resp",
			baseUrl: gateway.baseUrl,
			modelId: "local-resp-model",
			api: "openai-responses",
			apiKeyEnv: "LOCAL_RESP_KEY",
		});
		const models = createModelRegistry({ env: { LOCAL_RESP_KEY: dummyKey }, providers: [provider] });
		const { model } = await selectConfiguredModel(models, { provider: "local-resp" });
		const agent = createConversationAgent({ models, model });

		const deltas: string[] = [];
		agent.subscribe((e) => {
			if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") {
				deltas.push(e.assistantMessageEvent.delta);
			}
		});

		await agent.prompt("测试 responses API");
		expect(deltas).toEqual(["响应A-", "响应B"]);
		expect(textOf(agent.state.messages.at(-1) as AssistantMessage)).toBe("响应A-响应B");
	});

	it("surfaces HTTP 500 gateway errors without throwing and stays usable on the next turn", async () => {
		const gateway = await startLocalGateway((_req, res, index) => {
			if (index === 0) {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "simulated gateway outage" } }));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			writeChatCompletionChunk(res, "local-chat", { role: "assistant", content: "recovered" });
			writeChatCompletionChunk(res, "local-chat", {}, "stop");
			res.write("data: [DONE]\n\n");
			res.end();
		});

		const provider = createCustomOpenAIProvider({
			id: "local-err",
			baseUrl: gateway.baseUrl,
			modelId: "local-chat",
			apiKeyEnv: "LOCAL_ERR_KEY",
		});
		const models = createModelRegistry({ env: { LOCAL_ERR_KEY: "dummy-err-key" }, providers: [provider] });
		const { model } = await selectConfiguredModel(models, { provider: "local-err" });
		const agent = createConversationAgent({ models, model });

		await agent.prompt("trigger failure");
		expect(agent.state.isStreaming).toBe(false);
		expect(agent.state.errorMessage).toContain("simulated gateway outage");
		expect((agent.state.messages.at(-1) as AssistantMessage).stopReason).toBe("error");

		await agent.prompt("retry now");
		expect(agent.state.errorMessage).toBeUndefined();
		expect(textOf(agent.state.messages.at(-1) as AssistantMessage)).toBe("recovered");
		expect(gateway.requests).toHaveLength(2);
	});

	it("regression: aborting during tool execution prevents any next streamFn, hook, fetch, or HTTP request", async () => {
		const gateway = await startLocalGateway((_req, res, index) => {
			if (index === 0) {
				writeChatCompletionToolCallAndEnd(res, "local-chat", "abort_tool");
				return;
			}
			// If a second HTTP request ever arrives, fail loudly.
			res.writeHead(200, { "content-type": "text/event-stream" });
			writeChatCompletionChunk(res, "local-chat", { role: "assistant", content: "SHOULD-NOT-HAPPEN" });
			writeChatCompletionChunk(res, "local-chat", {}, "stop");
			res.write("data: [DONE]\n\n");
			res.end();
		});

		const provider = createCustomOpenAIProvider({
			id: "local-abort",
			baseUrl: gateway.baseUrl,
			modelId: "local-chat",
			apiKeyEnv: "LOCAL_ABORT_KEY",
		});
		const models = createModelRegistry({ env: { LOCAL_ABORT_KEY: "dummy-abort-key" }, providers: [provider] });
		const { model } = await selectConfiguredModel(models, { provider: "local-abort" });

		let fetchCalls = 0;
		let streamFnCalls = 0;
		const streamFnAbortedFlags: boolean[] = [];
		let onPayloadCalls = 0;
		let transformContextCalls = 0;
		let prepareRequestCalls = 0;
		let prepareNextTurnCalls = 0;

		const agent = new Agent({
			initialState: {
				model,
				tools: [
					{
						name: "abort_tool",
						label: "Abort Tool",
						description: "Triggers cancellation during tool execution",
						parameters: obj({}),
						execute: async () => {
							agent.abort();
							return { content: [{ type: "text", text: "tool-finished-with-abort" }], details: {} };
						},
					},
				],
			},
			transformContext: async (msgs) => {
				transformContextCalls++;
				return msgs;
			},
			prepareRequest: async () => {
				prepareRequestCalls++;
			},
			prepareNextTurn: async () => {
				prepareNextTurnCalls++;
			},
			finishTurn: () => ({ action: "continue" }),
			onPayload: () => {
				onPayloadCalls++;
			},
			streamFn: (m, ctx, opts) => {
				streamFnCalls++;
				streamFnAbortedFlags.push(Boolean(opts?.signal?.aborted));
				return models.streamSimple(m, ctx, {
					...opts,
					fetch: async (url, init) => {
						fetchCalls++;
						return globalThis.fetch(url, init);
					},
				});
			},
		});

		const events: AgentEvent[] = [];
		agent.subscribe((e) => {
			events.push(e);
		});

		await agent.prompt("run aborting tool");

		expect(gateway.requests).toHaveLength(1);
		expect(fetchCalls).toBe(1);
		expect(streamFnCalls).toBe(1);
		expect(streamFnAbortedFlags).toEqual([false]);
		expect(onPayloadCalls).toBe(1);
		expect(transformContextCalls).toBe(1);
		expect(prepareRequestCalls).toBe(1);
		expect(prepareNextTurnCalls).toBe(0);
		expect(events.filter((e) => e.type === "turn_start")).toHaveLength(1);
		expect(events.filter((e) => e.type === "turn_end")).toHaveLength(1);
		expect(events.filter((e) => e.type === "agent_end")).toHaveLength(1);
		expect(agent.state.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
		expect(agent.state.isStreaming).toBe(false);
	});

	it("aborts an in-flight SSE stream cleanly without hanging", async () => {
		let resolveChunkSent: (() => void) | undefined;
		const chunkSent = new Promise<void>((resolve) => {
			resolveChunkSent = resolve;
		});

		const gateway = await startLocalGateway((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			writeChatCompletionChunk(res, "local-chat", { role: "assistant", content: "partial-" });
			resolveChunkSent?.();
			// Intentionally hold connection open until client aborts.
		});

		const provider = createCustomOpenAIProvider({
			id: "local-inflight",
			baseUrl: gateway.baseUrl,
			modelId: "local-chat",
			apiKeyEnv: "LOCAL_INFLIGHT_KEY",
		});
		const models = createModelRegistry({ env: { LOCAL_INFLIGHT_KEY: "dummy-inflight-key" }, providers: [provider] });
		const { model } = await selectConfiguredModel(models, { provider: "local-inflight" });
		const agent = createConversationAgent({ models, model });

		const deltas: string[] = [];
		agent.subscribe((e) => {
			if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") {
				deltas.push(e.assistantMessageEvent.delta);
			}
		});

		const runPromise = agent.prompt("stream forever");
		await chunkSent;
		// Wait briefly via microtask/event turn until delta is observed, then abort.
		await new Promise<void>((resolve) => {
			const check = () => {
				if (deltas.length > 0) resolve();
				else setTimeout(check, 5);
			};
			check();
		});
		agent.abort();
		await runPromise;

		expect(deltas).toEqual(["partial-"]);
		expect(agent.state.isStreaming).toBe(false);
		expect((agent.state.messages.at(-1) as AssistantMessage).stopReason).toBe("aborted");
	});

	it("regression: never calls streamFn when signal is pre-aborted or aborted during transformContext", async () => {
		const model = createOfflineTestModel();
		let streamCalls = 0;
		const streamFn = () => {
			streamCalls++;
			throw new Error("streamFn must not be called when aborted");
		};

		// Case 1: pre-aborted signal
		const preAborted = new AbortController();
		preAborted.abort();
		const events1: AgentEvent[] = [];
		await runAgentLoop(
			[{ role: "user", content: "hi", timestamp: Date.now() }],
			{ messages: [], tools: [] },
			{ model, convertToLlm: (msgs) => msgs as any },
			(e) => {
				events1.push(e);
			},
			preAborted.signal,
			streamFn,
		);
		expect(streamCalls).toBe(0);
		expect(events1.filter((e) => e.type === "turn_start")).toHaveLength(1);
		expect(events1.filter((e) => e.type === "turn_end")).toHaveLength(1);
		expect(events1.filter((e) => e.type === "agent_end")).toHaveLength(1);
		const last1 = events1.find((e) => e.type === "turn_end");
		expect(last1?.type === "turn_end" && (last1.message as AssistantMessage).stopReason).toBe("aborted");

		// Case 2: aborted inside transformContext
		const midHook = new AbortController();
		const events2: AgentEvent[] = [];
		await runAgentLoop(
			[{ role: "user", content: "hi", timestamp: Date.now() }],
			{ messages: [], tools: [] },
			{
				model,
				convertToLlm: (msgs) => msgs as any,
				transformContext: async (msgs) => {
					midHook.abort();
					return msgs;
				},
			},
			(e) => {
				events2.push(e);
			},
			midHook.signal,
			streamFn,
		);
		expect(streamCalls).toBe(0);
		const last2 = events2.find((e) => e.type === "turn_end");
		expect(last2?.type === "turn_end" && (last2.message as AssistantMessage).stopReason).toBe("aborted");
	});

	it("handles chunked 32KB Unicode payload and empty delta frames over real SSE", async () => {
		const bigChunk = "中文测试🚀-".repeat(2000);
		const gateway = await startLocalGateway((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			writeChatCompletionChunk(res, "local-chat", { role: "assistant", content: "" });
			for (let offset = 0; offset < bigChunk.length; offset += 2000) {
				writeChatCompletionChunk(res, "local-chat", { content: bigChunk.slice(offset, offset + 2000) });
			}
			writeChatCompletionChunk(res, "local-chat", {}, "stop");
			res.write("data: [DONE]\n\n");
			res.end();
		});

		const provider = createCustomOpenAIProvider({
			id: "local-big",
			baseUrl: gateway.baseUrl,
			modelId: "local-chat",
			apiKeyEnv: "LOCAL_BIG_KEY",
		});
		const models = createModelRegistry({ env: { LOCAL_BIG_KEY: "dummy-big-key" }, providers: [provider] });
		const { model } = await selectConfiguredModel(models, { provider: "local-big" });
		const agent = createConversationAgent({ models, model });

		let assembled = "";
		agent.subscribe((e) => {
			if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") {
				assembled += e.assistantMessageEvent.delta;
			}
		});

		await agent.prompt("send big response");
		expect(assembled).toBe(bigChunk);
		expect(textOf(agent.state.messages.at(-1) as AssistantMessage)).toBe(bigChunk);
	});
});
