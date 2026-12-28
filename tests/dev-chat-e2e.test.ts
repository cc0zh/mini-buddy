import { execFileSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { parseDevChatArgs, runDevChat } from "../src/dev/chat.ts";
import type { Agent, StreamFn } from "../src/engine/index.ts";

function createBufferWriter(): { stream: PassThrough; read: () => string; waitFor: (needle: string) => Promise<void> } {
	const stream = new PassThrough();
	let buffer = "";
	const waiters: Array<() => void> = [];
	stream.setEncoding("utf8");
	stream.on("data", (chunk: string) => {
		buffer += chunk;
		for (const notify of waiters.splice(0)) notify();
	});
	return {
		stream,
		read: () => buffer,
		waitFor: (needle: string) =>
			new Promise<void>((resolve, reject) => {
				if (buffer.includes(needle)) {
					resolve();
					return;
				}
				const timer = setTimeout(
					() => reject(new Error(`Timed out waiting for "${needle}". Got: ${buffer}`)),
					5000,
				);
				const check = () => {
					if (buffer.includes(needle)) {
						clearTimeout(timer);
						resolve();
					} else {
						waiters.push(check);
					}
				};
				waiters.push(check);
			}),
	};
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (closers.length > 0) {
		await closers.pop()?.();
	}
});

async function startDevGateway(
	handler: (
		body: { messages?: Array<{ role: string; content: string }> },
		res: http.ServerResponse,
		index: number,
	) => void,
): Promise<{ baseUrl: string; requests: Array<{ messages?: Array<{ role: string; content: string }> }> }> {
	const requests: Array<{ messages?: Array<{ role: string; content: string }> }> = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
				messages?: Array<{ role: string; content: string }>;
			};
			const idx = requests.length;
			requests.push(parsed);
			handler(parsed, res, idx);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	closers.push(
		() =>
			new Promise<void>((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	);
	return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

function writeChunk(res: http.ServerResponse, content: string, finishReason: string | null = null): void {
	res.write(
		`data: ${JSON.stringify({
			id: "chatcmpl-dev",
			object: "chat.completion.chunk",
			created: 1,
			model: "dev-model",
			choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finishReason }],
		})}\n\n`,
	);
}

describe("M1-B minimal dev chat entry (src/dev/chat.ts)", () => {
	it("parses CLI args and rejects invalid flags cleanly", () => {
		const parsed = parseDevChatArgs(
			[
				"--provider",
				"openai",
				"--model",
				"gpt-4o-mini",
				"--base-url",
				"http://127.0.0.1:9999/v1",
				"--api",
				"openai-responses",
				"--api-key-env",
				"MY_CUSTOM_KEY",
				"--system",
				"Be concise.",
			],
			{},
		);
		expect(parsed).toMatchObject({
			provider: "openai",
			modelId: "gpt-4o-mini",
			baseUrl: "http://127.0.0.1:9999/v1",
			api: "openai-responses",
			apiKeyEnv: "MY_CUSTOM_KEY",
			systemPrompt: "Be concise.",
		});

		expect(() => parseDevChatArgs(["--unknown-flag"], {})).toThrow(/Unknown option/);
		expect(() => parseDevChatArgs(["--model"], {})).toThrow(/requires a value/);
		expect(() => parseDevChatArgs(["--api", "invalid-api"], {})).toThrow(/Unsupported --api/);
	});

	it("runs directly via Node 24 for --help and --list-providers without leaking secrets", () => {
		const helpOut = execFileSync(process.execPath, ["src/dev/chat.ts", "--help"], { encoding: "utf8" });
		expect(helpOut).toContain("mini-buddy M1-B minimal dev chat entry");
		expect(helpOut).toContain("--list-providers");

		const sentinel = "sk-cli-sentinel-do-not-print-12345";
		const listOut = execFileSync(process.execPath, ["src/dev/chat.ts", "--list-providers"], {
			encoding: "utf8",
			env: { ...process.env, OPENAI_API_KEY: sentinel },
		});
		expect(listOut).toContain("openai\tconfigured (OPENAI_API_KEY)");
		expect(listOut).not.toContain(sentinel);
	});

	it("exits with code 1 and clear non-secret guidance when credentials are missing or --prompt is blank", async () => {
		const out1 = createBufferWriter();
		const err1 = createBufferWriter();
		const code1 = await runDevChat({
			args: parseDevChatArgs([], {}),
			env: {},
			output: out1.stream,
			errorOutput: err1.stream,
		});
		expect(code1).toBe(1);
		expect(err1.read()).toContain("No model provider credentials");

		const out2 = createBufferWriter();
		const err2 = createBufferWriter();
		const gw = await startDevGateway((_b, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			writeChunk(res, "never");
			writeChunk(res, "", "stop");
			res.write("data: [DONE]\n\n");
			res.end();
		});
		const code2 = await runDevChat({
			args: parseDevChatArgs(["--base-url", gw.baseUrl, "--model", "dev-model", "--prompt", "   \t  "], {}),
			env: { OPENAI_API_KEY: "dummy-blank-check" },
			output: out2.stream,
			errorOutput: err2.stream,
		});
		expect(code2).toBe(1);
		expect(err2.read()).toContain("empty or whitespace-only");
		expect(gw.requests).toHaveLength(0);
	});

	it("supports same-process multi-turn REPL, /history, /models, /reset, /exit over local HTTP/SSE", async () => {
		const gw = await startDevGateway((body, res, idx) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (idx === 0) {
				writeChunk(res, "你好");
				writeChunk(res, "！");
				writeChunk(res, "", "stop");
			} else if (idx === 1) {
				expect(body.messages?.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
				writeChunk(res, "记得上一轮");
				writeChunk(res, "", "stop");
			} else {
				expect(body.messages?.map((m) => m.role)).toEqual(["user"]);
				writeChunk(res, "已重置");
				writeChunk(res, "", "stop");
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});

		const input = new PassThrough();
		const output = createBufferWriter();
		const errorOutput = createBufferWriter();
		const sentinel = "sk-repl-secret-never-shown";

		const runPromise = runDevChat({
			args: parseDevChatArgs(
				["--base-url", gw.baseUrl, "--model", "dev-model", "--api-key-env", "DEV_TEST_KEY"],
				{},
			),
			env: { DEV_TEST_KEY: sentinel },
			input,
			output: output.stream,
			errorOutput: errorOutput.stream,
		});

		await output.waitFor("Connected model: custom-openai/dev-model");
		input.write("   \n");
		input.write("第一句中文 🚀\n");
		await output.waitFor("你好！\n");
		input.write("/history\n");
		await output.waitFor("messages=2 (user=1, assistant=1)");
		input.write("/models\n");
		await output.waitFor("* custom-openai/dev-model");
		input.write("第二句\n");
		await output.waitFor("记得上一轮\n");
		input.write("/reset\n");
		await output.waitFor("[reset] Conversation history cleared.");
		input.write("重置后\n");
		await output.waitFor("已重置\n");
		input.write("/exit\n");

		const code = await runPromise;
		expect(code).toBe(0);
		expect(gw.requests).toHaveLength(3);
		expect(output.read()).not.toContain(sentinel);
		expect(errorOutput.read()).not.toContain(sentinel);
	});

	it("supports /cancel mid-stream while keeping REPL alive for the next turn", async () => {
		let abortObserved = false;
		const gw = await startDevGateway((_body, res, idx) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (idx === 0) {
				writeChunk(res, "开始输出-");
				res.on("close", () => {
					abortObserved = true;
				});
				return;
			}
			writeChunk(res, "取消后继续正常");
			writeChunk(res, "", "stop");
			res.write("data: [DONE]\n\n");
			res.end();
		});

		const input = new PassThrough();
		const output = createBufferWriter();
		const errorOutput = createBufferWriter();

		const runPromise = runDevChat({
			args: parseDevChatArgs(
				["--base-url", gw.baseUrl, "--model", "dev-model", "--api-key-env", "DEV_CANCEL_KEY"],
				{},
			),
			env: { DEV_CANCEL_KEY: "dummy-cancel" },
			input,
			output: output.stream,
			errorOutput: errorOutput.stream,
		});

		await output.waitFor("Connected model:");
		input.write("慢回答\n");
		await output.waitFor("开始输出-");
		input.write("/cancel\n");
		await errorOutput.waitFor("[aborted]");
		input.write("下一轮\n");
		await output.waitFor("取消后继续正常");
		input.write("/exit\n");

		const code = await runPromise;
		expect(code).toBe(0);
		expect(abortObserved).toBe(true);
		expect(gw.requests).toHaveLength(2);
	});

	it("supports mock stream injection and Unicode/multiline format variants via --prompt", async () => {
		const injectedModel: Model<"openai-completions"> = {
			id: "mock-stream-model",
			name: "Mock Stream Model",
			api: "openai-completions",
			provider: "mock",
			baseUrl: "https://mock.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 64_000,
			maxTokens: 1024,
		};

		let capturedUserText = "";
		const streamFn: StreamFn = (_model, context) => {
			const last = context.messages.at(-1);
			if (last && last.role === "user") {
				capturedUserText =
					typeof last.content === "string"
						? last.content
						: last.content.map((b) => (b.type === "text" ? b.text : "")).join("");
			}
			const stream = createAssistantMessageEventStream();
			const finalMsg = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "注入流A-注入流B" }],
				api: injectedModel.api,
				provider: injectedModel.provider,
				model: injectedModel.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop" as const,
				timestamp: Date.now(),
			};
			queueMicrotask(() => {
				stream.push({ type: "start", partial: { ...finalMsg, content: [] } });
				stream.push({
					type: "text_delta",
					contentIndex: 0,
					delta: "注入流A-",
					partial: { ...finalMsg, content: [{ type: "text", text: "注入流A-" }] },
				});
				stream.push({
					type: "text_delta",
					contentIndex: 0,
					delta: "注入流B",
					partial: finalMsg,
				});
				stream.push({ type: "done", reason: "stop", message: finalMsg });
			});
			return stream;
		};

		const variantInput = '第一行\r\n"quoted"\tαβγ 🚀';
		const out = createBufferWriter();
		const err = createBufferWriter();
		let agentRef: Agent | undefined;

		const code = await runDevChat({
			args: parseDevChatArgs(["--prompt", variantInput], {}),
			env: {},
			modelOverride: injectedModel,
			streamFn,
			output: out.stream,
			errorOutput: err.stream,
			onAgentCreated: (agent) => {
				agentRef = agent;
			},
		});

		expect(code).toBe(0);
		expect(capturedUserText).toBe(variantInput);
		expect(out.read()).toBe("注入流A-注入流B\n");
		expect(err.read()).toBe("");
		expect(agentRef?.state.messages).toHaveLength(2);
	});
});
