import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { formatSafeProviderError, parseDevChatArgs, runDevChat } from "../src/dev/chat.ts";
import type { Agent, StreamFn } from "../src/engine/index.ts";

function runPnpmDevChat(args: readonly string[], env?: NodeJS.ProcessEnv): string {
	if (process.platform === "win32") {
		return execFileSync("cmd.exe", ["/d", "/s", "/c", "pnpm", "run", "dev:chat", ...args], {
			encoding: "utf8",
			env: env ?? process.env,
		});
	}
	return execFileSync("pnpm", ["run", "dev:chat", ...args], {
		encoding: "utf8",
		env: env ?? process.env,
	});
}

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

	it("regression: runs documented pnpm 10 README commands without standalone --", () => {
		const readme = readFileSync("README.md", "utf8");
		const docCommands = readme.split(/\r?\n/).filter((line) => line.trim().startsWith("pnpm run dev:chat"));
		expect(docCommands.length).toBeGreaterThanOrEqual(4);
		for (const cmd of docCommands) {
			expect(cmd).not.toContain(" -- ");
		}

		const helpOut = runPnpmDevChat(["--help"]);
		expect(helpOut).toContain("pnpm run dev:chat [options]");
		expect(helpOut).not.toContain("pnpm run dev:chat -- ");

		const sentinel = "sk-pnpm-doc-sentinel-never-print-4455";
		const listOut = runPnpmDevChat(["--list-providers"], { ...process.env, OPENAI_API_KEY: sentinel });
		expect(listOut).toContain("openai\tconfigured (OPENAI_API_KEY)");
		expect(listOut).not.toContain(sentinel);

		const modelsOut = runPnpmDevChat(["--list-models", "--provider", "openai"]);
		expect(modelsOut).toContain("openai/");
	});

	it("regression: suppresses raw external error bodies and fake keys across single-shot, REPL, streaming, and abort paths", async () => {
		const fakeKey = "sk-fake-echoed-secret-776655";
		const gw = await startDevGateway((body, res, idx) => {
			const lastText = body.messages?.at(-1)?.content ?? "";
			const content = Array.isArray(lastText)
				? lastText.map((b: { text?: string }) => b.text ?? "").join("")
				: String(lastText);

			if (idx === 0 || content.includes("TRIGGER_401")) {
				res.writeHead(401, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${fakeKey}` } }));
				return;
			}
			if (content.includes("TRIGGER_STREAM_ERR")) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				writeChunk(res, "部分输出-");
				res.write(`data: ${JSON.stringify({ error: { message: `Upstream error with key ${fakeKey}` } })}\n\n`);
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			writeChunk(res, "恢复成功");
			writeChunk(res, "", "stop");
			res.write("data: [DONE]\n\n");
			res.end();
		});

		// 1. Single-shot --prompt path on HTTP 401 echoing fake key
		const sOut = createBufferWriter();
		const sErr = createBufferWriter();
		const sCode = await runDevChat({
			args: parseDevChatArgs(
				[
					"--base-url",
					gw.baseUrl,
					"--model",
					"dev-model",
					"--api-key-env",
					"LEAK_TEST_KEY",
					"--prompt",
					"TRIGGER_401",
				],
				{},
			),
			env: { LEAK_TEST_KEY: fakeKey },
			output: sOut.stream,
			errorOutput: sErr.stream,
		});
		expect(sCode).toBe(1);
		expect(sOut.read()).not.toContain(fakeKey);
		expect(sErr.read()).not.toContain(fakeKey);
		expect(sErr.read()).toContain("HTTP 401 authentication failed");
		expect(sErr.read()).toContain("LEAK_TEST_KEY");

		// 2. Interactive REPL path: 401 error, mid-stream error, then normal recovery turn
		const input = new PassThrough();
		const rOut = createBufferWriter();
		const rErr = createBufferWriter();
		const replPromise = runDevChat({
			args: parseDevChatArgs(
				["--base-url", gw.baseUrl, "--model", "dev-model", "--api-key-env", "LEAK_REPL_KEY"],
				{},
			),
			env: { LEAK_REPL_KEY: fakeKey },
			input,
			output: rOut.stream,
			errorOutput: rErr.stream,
		});

		await rOut.waitFor("Connected model:");
		input.write("TRIGGER_401\n");
		await rErr.waitFor("HTTP 401 authentication failed");
		input.write("TRIGGER_STREAM_ERR\n");
		await rErr.waitFor("Provider returned a malformed or interrupted stream");
		input.write("正常继续\n");
		await rOut.waitFor("恢复成功\n");
		input.write("/history\n");
		await rOut.waitFor("messages=");
		input.write("/exit\n");

		expect(await replPromise).toBe(0);
		expect(rOut.read()).not.toContain(fakeKey);
		expect(rErr.read()).not.toContain(fakeKey);
		expect(rErr.read()).toContain("LEAK_REPL_KEY");

		// 3. Aborted stream carrying raw secret in errorMessage
		const mockModel: Model<"openai-completions"> = {
			id: "abort-leak-model",
			name: "Abort Leak",
			api: "openai-completions",
			provider: "mock",
			baseUrl: "https://mock.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 16_000,
			maxTokens: 512,
		};
		const aOut = createBufferWriter();
		const aErr = createBufferWriter();
		const abortStreamFn: StreamFn = () => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({
					type: "error",
					reason: "aborted",
					error: {
						role: "assistant",
						content: [],
						api: mockModel.api,
						provider: mockModel.provider,
						model: mockModel.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "aborted",
						errorMessage: `aborted detail leaking ${fakeKey}`,
						timestamp: Date.now(),
					},
				});
			});
			return stream;
		};
		const aCode = await runDevChat({
			args: parseDevChatArgs(["--prompt", "hi"], {}),
			env: {},
			modelOverride: mockModel,
			streamFn: abortStreamFn,
			output: aOut.stream,
			errorOutput: aErr.stream,
		});
		expect(aCode).toBe(1);
		expect(aErr.read()).toBe("[aborted] Request cancelled.\n");
		expect(aErr.read()).not.toContain(fakeKey);
	});

	it("categorizes external errors safely without echoing raw payloads", () => {
		const secret = "sk-unit-secret-000111";
		expect(formatSafeProviderError(undefined, "OPENAI_API_KEY")).toBe(
			"Provider request failed. (Raw provider error details suppressed.)",
		);
		expect(formatSafeProviderError("", "OPENAI_API_KEY")).toBe(
			"Provider request failed. (Raw provider error details suppressed.)",
		);
		expect(formatSafeProviderError(`401: {"error":"bad ${secret}"}`, "MY_KEY")).toContain("HTTP 401");
		expect(formatSafeProviderError(`401: {"error":"bad ${secret}"}`, "MY_KEY")).toContain("MY_KEY");
		expect(formatSafeProviderError(`403 forbidden ${secret}`, "MY_KEY")).toContain("HTTP 403");
		expect(formatSafeProviderError(`HTTP 404 not found ${secret}`)).toContain("HTTP 404");
		expect(formatSafeProviderError(`status: 429 limit ${secret}`)).toContain("HTTP 429");
		expect(formatSafeProviderError(`400 bad request ${secret}`)).toContain("HTTP 400");
		expect(formatSafeProviderError(`422 invalid ${secret}`)).toContain("HTTP 422");
		expect(formatSafeProviderError(`502 bad gateway ${secret}`)).toContain("HTTP 502");
		expect(formatSafeProviderError(`418 teapot ${secret}`)).toContain("HTTP 418");
		expect(formatSafeProviderError(`ECONNREFUSED ${secret}`)).toContain("Connection refused");
		expect(formatSafeProviderError(`ENOTFOUND ${secret}`)).toContain("Host lookup failed");
		expect(formatSafeProviderError(`ETIMEDOUT ${secret}`)).toContain("timed out");
		expect(formatSafeProviderError(`fetch failed ${secret}`)).toContain("Network connection failed");
		expect(formatSafeProviderError(`unexpected secret body ${secret}`)).not.toContain(secret);
		for (const sample of [
			`401: {"error":"bad ${secret}"}`,
			`403 forbidden ${secret}`,
			`HTTP 404 not found ${secret}`,
			`status: 429 limit ${secret}`,
			`502 bad gateway ${secret}`,
			`ECONNREFUSED ${secret}`,
			`fetch failed ${secret}`,
			`unknown ${secret}`,
		]) {
			expect(formatSafeProviderError(sample, "MY_KEY")).not.toContain(secret);
		}
	});
});
