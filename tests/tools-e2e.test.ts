import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { parseDevChatArgs, runDevChat } from "../src/dev/chat.ts";
import type { Agent } from "../src/engine/index.ts";
import {
	createConversationAgent,
	createCustomOpenAIProvider,
	createModelRegistry,
	DEFAULT_MAX_TURNS,
	selectConfiguredModel,
} from "../src/model/index.ts";

const closers: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-tools-e2e-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (closers.length > 0) {
		await closers.pop()?.();
	}
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

interface RecordedReq {
	url: string;
	body: Record<string, any>;
}

async function startGateway(
	handler: (req: RecordedReq, res: http.ServerResponse, index: number) => void,
): Promise<{ baseUrl: string; requests: RecordedReq[] }> {
	const requests: RecordedReq[] = [];
	const server = http.createServer((rawReq, res) => {
		const chunks: Buffer[] = [];
		rawReq.on("data", (c: Buffer) => chunks.push(c));
		rawReq.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const body = raw ? (JSON.parse(raw) as Record<string, any>) : {};
			const rec: RecordedReq = { url: rawReq.url ?? "/", body };
			const idx = requests.length;
			requests.push(rec);
			handler(rec, res, idx);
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

function createBufferWriter(): { stream: PassThrough; read: () => string; waitFor: (needle: string) => Promise<void> } {
	const stream = new PassThrough();
	let buf = "";
	const waiters: Array<() => void> = [];
	stream.setEncoding("utf8");
	stream.on("data", (chunk: string) => {
		buf += chunk;
		for (const notify of waiters.splice(0)) notify();
	});
	return {
		stream,
		read: () => buf,
		waitFor: (needle: string) =>
			new Promise<void>((resolve, reject) => {
				if (buf.includes(needle)) {
					resolve();
					return;
				}
				const timer = setTimeout(() => reject(new Error(`Timed out waiting for "${needle}". Got: ${buf}`)), 5000);
				const check = () => {
					if (buf.includes(needle)) {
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

function writeSseEvent(res: http.ServerResponse, event: string, data: Record<string, unknown>): void {
	res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function writeResponsesToolCall(
	res: http.ServerResponse,
	callId: string,
	name: string,
	args: Record<string, unknown>,
	respId: string,
): void {
	const serialized = JSON.stringify(args);
	const itemId = `fc_${callId}`;
	res.writeHead(200, { "content-type": "text/event-stream" });
	writeSseEvent(res, "response.output_item.added", {
		type: "response.output_item.added",
		output_index: 0,
		item: { id: itemId, type: "function_call", call_id: callId, name, arguments: "", status: "in_progress" },
	});
	writeSseEvent(res, "response.function_call_arguments.delta", {
		type: "response.function_call_arguments.delta",
		item_id: itemId,
		output_index: 0,
		delta: serialized,
	});
	writeSseEvent(res, "response.output_item.done", {
		type: "response.output_item.done",
		output_index: 0,
		item: { id: itemId, type: "function_call", call_id: callId, name, arguments: serialized, status: "completed" },
	});
	writeSseEvent(res, "response.completed", {
		type: "response.completed",
		response: {
			id: respId,
			status: "completed",
			usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
		},
	});
	res.end();
}

function writeResponsesText(res: http.ServerResponse, text: string, respId: string): void {
	res.writeHead(200, { "content-type": "text/event-stream" });
	writeSseEvent(res, "response.output_item.added", {
		type: "response.output_item.added",
		output_index: 0,
		item: { id: "msg_final", type: "message", role: "assistant", status: "in_progress", content: [] },
	});
	writeSseEvent(res, "response.output_text.delta", {
		type: "response.output_text.delta",
		item_id: "msg_final",
		output_index: 0,
		content_index: 0,
		delta: text,
	});
	writeSseEvent(res, "response.output_item.done", {
		type: "response.output_item.done",
		output_index: 0,
		item: {
			id: "msg_final",
			type: "message",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text, annotations: [] }],
		},
	});
	writeSseEvent(res, "response.completed", {
		type: "response.completed",
		response: {
			id: respId,
			status: "completed",
			usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
		},
	});
	res.end();
}

function writeCompletionsChunk(
	res: http.ServerResponse,
	delta: Record<string, unknown>,
	finishReason: string | null = null,
): void {
	res.write(
		`data: ${JSON.stringify({
			id: "chatcmpl-m1c",
			object: "chat.completion.chunk",
			created: 1,
			model: "m1c-model",
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		})}\n\n`,
	);
}

describe("M1-C end-to-end tool loop via real Pi + local controllable gateway", () => {
	it("drives file_read -> calculate -> final answer with call ID pairing over openai-responses", async () => {
		const sandbox = makeTempDir();
		fs.writeFileSync(path.join(sandbox, "order.txt"), "item=widget\nunit_price=19.5\nqty=4\nshipping=7\n", "utf8");

		const gw = await startGateway((req, res, idx) => {
			if (idx === 0) {
				const toolNames = (req.body.tools ?? []).map((t: { name?: string }) => t.name).sort();
				expect(toolNames).toEqual(["calculate", "file_read"]);
				writeResponsesToolCall(res, "call_read_01", "file_read", { path: "order.txt" }, "resp_1");
				return;
			}
			if (idx === 1) {
				const inputItems = (req.body.input ?? []) as Array<{ type?: string; call_id?: string; output?: string }>;
				const readOut = inputItems.find((item) => item.type === "function_call_output");
				expect(readOut?.call_id).toBe("call_read_01");
				const text = String(readOut?.output ?? "");
				const price = Number(text.match(/unit_price=([\d.]+)/)?.[1]);
				const qty = Number(text.match(/qty=([\d.]+)/)?.[1]);
				const shipping = Number(text.match(/shipping=([\d.]+)/)?.[1]);
				expect([price, qty, shipping]).toEqual([19.5, 4, 7]);
				writeResponsesToolCall(
					res,
					"call_calc_02",
					"calculate",
					{ expression: `${price} * ${qty} + ${shipping}` },
					"resp_2",
				);
				return;
			}
			const inputItems = (req.body.input ?? []) as Array<{ type?: string; call_id?: string; output?: string }>;
			const outputs = inputItems.filter((item) => item.type === "function_call_output");
			expect(outputs.map((o) => o.call_id)).toEqual(["call_read_01", "call_calc_02"]);
			const calcValue = String(outputs[1]?.output ?? "").trim();
			expect(calcValue).toBe("85");
			writeResponsesText(res, `总价=${calcValue}`, "resp_3");
		});

		const out = createBufferWriter();
		const err = createBufferWriter();
		let agentRef: Agent | undefined;
		const code = await runDevChat({
			args: parseDevChatArgs(
				[
					"--base-url",
					gw.baseUrl,
					"--api",
					"openai-responses",
					"--model",
					"m1c-model",
					"--api-key-env",
					"LOCAL_M1C_KEY",
					"--allow-dir",
					sandbox,
					"--prompt",
					"读取 order.txt 并计算总价",
				],
				{},
			),
			env: { LOCAL_M1C_KEY: "dummy-local-only" },
			output: out.stream,
			errorOutput: err.stream,
			onAgentCreated: (a) => {
				agentRef = a;
			},
		});

		expect(code).toBe(0);
		expect(gw.requests).toHaveLength(3);
		expect(out.read()).toBe("总价=85\n");
		const errText = err.read();
		expect(errText).toContain("[tool] start file_read id=call_read_01|fc_call_read_01");
		expect(errText).toContain("[tool] end file_read id=call_read_01|fc_call_read_01 status=ok");
		expect(errText).toContain("[tool] start calculate id=call_calc_02|fc_call_calc_02");
		expect(errText).toContain("[tool] end calculate id=call_calc_02|fc_call_calc_02 status=ok");

		const toolResults = (agentRef?.state.messages ?? []).filter(
			(m): m is ToolResultMessage => m.role === "toolResult",
		);
		expect(toolResults.map((m) => [m.toolCallId, m.toolName, m.isError])).toEqual([
			["call_read_01|fc_call_read_01", "file_read", false],
			["call_calc_02|fc_call_calc_02", "calculate", false],
		]);
	});

	it("handles boundary denials, junction escape, bad arithmetic, and recovery over openai-completions", async () => {
		const root = makeTempDir();
		const sandbox = path.join(root, "sandbox");
		const outside = path.join(root, "outside");
		fs.mkdirSync(sandbox);
		fs.mkdirSync(outside);

		const sentinel = "SECRET_OUTSIDE_SHOULD_NEVER_APPEAR_554433";
		fs.writeFileSync(path.join(outside, "private.txt"), sentinel, "utf8");
		fs.writeFileSync(path.join(sandbox, ".env"), `TOKEN=${sentinel}`, "utf8");
		fs.writeFileSync(path.join(sandbox, "ok.txt"), "value=12\n", "utf8");
		fs.symlinkSync(outside, path.join(sandbox, "junc"), process.platform === "win32" ? "junction" : "dir");

		const gw = await startGateway((req, res, idx) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (idx === 0) {
				writeCompletionsChunk(res, {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "tc-trav",
							type: "function",
							function: { name: "file_read", arguments: JSON.stringify({ path: "../outside/private.txt" }) },
						},
						{
							index: 1,
							id: "tc-junc",
							type: "function",
							function: { name: "file_read", arguments: JSON.stringify({ path: "junc/private.txt" }) },
						},
						{
							index: 2,
							id: "tc-env",
							type: "function",
							function: { name: "file_read", arguments: JSON.stringify({ path: ".env" }) },
						},
						{
							index: 3,
							id: "tc-div0",
							type: "function",
							function: { name: "calculate", arguments: JSON.stringify({ expression: "10 / 0" }) },
						},
						{
							index: 4,
							id: "tc-code",
							type: "function",
							function: { name: "calculate", arguments: JSON.stringify({ expression: "process.exit(1)" }) },
						},
						{
							index: 5,
							id: "tc-ok",
							type: "function",
							function: { name: "file_read", arguments: JSON.stringify({ path: "ok.txt" }) },
						},
					],
				});
				writeCompletionsChunk(res, {}, "tool_calls");
				res.write("data: [DONE]\n\n");
				res.end();
				return;
			}
			const serializedReq = JSON.stringify(req.body);
			expect(serializedReq).not.toContain(sentinel);
			const toolMessages = ((req.body.messages ?? []) as Array<{ role?: string; tool_call_id?: string }>).filter(
				(m) => m.role === "tool",
			);
			expect(toolMessages.map((m) => m.tool_call_id)).toEqual([
				"tc-trav",
				"tc-junc",
				"tc-env",
				"tc-div0",
				"tc-code",
				"tc-ok",
			]);
			writeCompletionsChunk(res, { content: "边界检查完成" });
			writeCompletionsChunk(res, {}, "stop");
			res.write("data: [DONE]\n\n");
			res.end();
		});

		const out = createBufferWriter();
		const err = createBufferWriter();
		let agentRef: Agent | undefined;
		const code = await runDevChat({
			args: parseDevChatArgs(
				[
					"--base-url",
					gw.baseUrl,
					"--model",
					"m1c-model",
					"--api-key-env",
					"LOCAL_M1C_KEY",
					"--allow-dir",
					sandbox,
					"--prompt",
					"尝试边界与正常对照",
				],
				{},
			),
			env: { LOCAL_M1C_KEY: "dummy" },
			output: out.stream,
			errorOutput: err.stream,
			onAgentCreated: (a) => {
				agentRef = a;
			},
		});

		expect(code).toBe(0);
		expect(out.read()).toBe("边界检查完成\n");
		expect(out.read()).not.toContain(sentinel);
		expect(err.read()).not.toContain(sentinel);
		const results = (agentRef?.state.messages ?? []).filter((m): m is ToolResultMessage => m.role === "toolResult");
		expect(results.map((r) => [r.toolCallId, r.isError])).toEqual([
			["tc-trav", true],
			["tc-junc", true],
			["tc-env", true],
			["tc-div0", true],
			["tc-code", true],
			["tc-ok", false],
		]);
	});

	it("aborts cleanly during tool execution without issuing another model request", async () => {
		const sandbox = makeTempDir();
		fs.writeFileSync(path.join(sandbox, "a.txt"), "123\n", "utf8");

		const gw = await startGateway((_req, res) => {
			writeResponsesToolCall(res, "call_abort_read", "file_read", { path: "a.txt" }, "resp_abort");
		});

		const ac = new AbortController();
		const out = createBufferWriter();
		const err = createBufferWriter();

		const code = await runDevChat({
			args: parseDevChatArgs(
				[
					"--base-url",
					gw.baseUrl,
					"--api",
					"openai-responses",
					"--model",
					"m1c-model",
					"--api-key-env",
					"LOCAL_ABORT_KEY",
					"--allow-dir",
					sandbox,
					"--prompt",
					"读取 a.txt",
				],
				{},
			),
			env: { LOCAL_ABORT_KEY: "dummy" },
			signal: ac.signal,
			output: out.stream,
			errorOutput: err.stream,
			onAgentCreated: (agent) => {
				agent.subscribe((event) => {
					if (event.type === "tool_execution_start") {
						ac.abort();
					}
				});
			},
		});

		expect(code).toBe(1);
		expect(gw.requests).toHaveLength(1);
		expect(err.read()).toContain("[aborted] Request cancelled.");
	});

	it("preserves tool-less default mode and supports --enable-calculate without file access", async () => {
		const gw = await startGateway((req, res, idx) => {
			const toolNames = (req.body.tools ?? []).map((t: { name?: string }) => t.name);
			if (idx === 0) {
				expect(toolNames).toEqual([]);
				writeResponsesText(res, "纯对话正常", "resp_plain");
				return;
			}
			expect(toolNames).toEqual(["calculate"]);
			writeResponsesText(res, "仅计算工具正常", "resp_calc_only");
		});

		const out1 = createBufferWriter();
		const err1 = createBufferWriter();
		const code1 = await runDevChat({
			args: parseDevChatArgs(
				[
					"--base-url",
					gw.baseUrl,
					"--api",
					"openai-responses",
					"--model",
					"m1c-model",
					"--api-key-env",
					"LOCAL_KEY",
					"--prompt",
					"你好",
				],
				{},
			),
			env: { LOCAL_KEY: "dummy" },
			output: out1.stream,
			errorOutput: err1.stream,
		});
		expect(code1).toBe(0);
		expect(out1.read()).toBe("纯对话正常\n");
		expect(err1.read()).not.toContain("[tool]");

		const out2 = createBufferWriter();
		const err2 = createBufferWriter();
		const code2 = await runDevChat({
			args: parseDevChatArgs(
				[
					"--base-url",
					gw.baseUrl,
					"--api",
					"openai-responses",
					"--model",
					"m1c-model",
					"--api-key-env",
					"LOCAL_KEY",
					"--enable-calculate",
					"--prompt",
					"算一下",
				],
				{},
			),
			env: { LOCAL_KEY: "dummy" },
			output: out2.stream,
			errorOutput: err2.stream,
		});
		expect(code2).toBe(0);
		expect(out2.read()).toBe("仅计算工具正常\n");

		// Direct Node 24 CLI rejects missing --allow-dir with exit code 1
		let exitStatus = 0;
		let stderrMsg = "";
		try {
			execFileSync(
				process.execPath,
				["src/dev/chat.ts", "--allow-dir", path.join(os.tmpdir(), "nonexistent-mini-buddy-xyz"), "--prompt", "hi"],
				{ encoding: "utf8", env: { ...process.env, OPENAI_API_KEY: "dummy" }, stdio: "pipe" },
			);
		} catch (e: any) {
			exitStatus = e.status;
			stderrMsg = String(e.stderr ?? "");
		}
		expect(exitStatus).toBe(1);
		expect(stderrMsg).toContain("Allowed directory does not exist");
	});

	it("regression: delivers mid-run steering message via Pi steer() and blocks outside hard links from model requests", async () => {
		const root = makeTempDir();
		const sandbox = path.join(root, "sandbox");
		const outside = path.join(root, "outside");
		fs.mkdirSync(sandbox);
		fs.mkdirSync(outside);
		const outsideSecret = "HARDLINK_EXTERNAL_MUST_NOT_ENTER_MODEL_6677";
		fs.writeFileSync(path.join(outside, "ext.txt"), outsideSecret, "utf8");
		fs.linkSync(path.join(outside, "ext.txt"), path.join(sandbox, "hl.txt"));
		fs.writeFileSync(path.join(sandbox, "data.txt"), "base=21\n", "utf8");

		let releaseFirstChunk: (() => void) | undefined;
		const firstStarted = new Promise<void>((resolve) => {
			releaseFirstChunk = resolve;
		});
		let steeringSent = false;

		const gw = await startGateway(async (req, res, idx) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (idx === 0) {
				writeCompletionsChunk(res, { role: "assistant", content: "正在读取-" });
				await firstStarted;
				// Give REPL line handler a tick to queue steering before turn 1 ends
				if (!steeringSent) {
					await new Promise((r) => setTimeout(r, 15));
				}
				writeCompletionsChunk(res, {
					tool_calls: [
						{
							index: 0,
							id: "tc-hl",
							type: "function",
							function: { name: "file_read", arguments: JSON.stringify({ path: "hl.txt" }) },
						},
						{
							index: 1,
							id: "tc-data",
							type: "function",
							function: { name: "file_read", arguments: JSON.stringify({ path: "data.txt" }) },
						},
					],
				});
				writeCompletionsChunk(res, {}, "tool_calls");
				res.write("data: [DONE]\n\n");
				res.end();
				return;
			}
			const serialized = JSON.stringify(req.body);
			expect(serialized).not.toContain(outsideSecret);
			const msgs = (req.body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
			const sawSteer = msgs.some(
				(m) => m.role === "user" && JSON.stringify(m.content).includes("补充要求：同时乘以2"),
			);
			expect(sawSteer).toBe(true);
			writeCompletionsChunk(res, { content: "已采用补充要求" });
			writeCompletionsChunk(res, {}, "stop");
			res.write("data: [DONE]\n\n");
			res.end();
		});

		const input = new PassThrough();
		const out = createBufferWriter();
		const err = createBufferWriter();

		const runPromise = runDevChat({
			args: parseDevChatArgs(
				[
					"--base-url",
					gw.baseUrl,
					"--model",
					"m1c-steer",
					"--api-key-env",
					"LOCAL_STEER_KEY",
					"--allow-dir",
					sandbox,
				],
				{},
			),
			env: { LOCAL_STEER_KEY: "dummy" },
			input,
			output: out.stream,
			errorOutput: err.stream,
		});

		await out.waitFor("Connected model:");
		input.write("先读取 data.txt 和 hl.txt\n");
		await out.waitFor("正在读取-");
		input.write("补充要求：同时乘以2\n");
		await err.waitFor("[queued] Steering message queued");
		steeringSent = true;
		releaseFirstChunk?.();
		await out.waitFor("已采用补充要求\n");
		input.write("/exit\n");

		expect(await runPromise).toBe(0);
		expect(gw.requests).toHaveLength(2);
		expect(out.read()).toContain("正在读取-\n已采用补充要求\n");
		expect(out.read()).not.toContain(outsideSecret);
		expect(err.read()).toContain("[tool] end file_read id=tc-hl status=error");
		expect(err.read()).toContain("[tool] end file_read id=tc-data status=ok");
	});

	it("regression: clears unconsumed steering messages on /cancel and keeps next task clean", async () => {
		const gw = await startGateway((req, res, idx) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (idx === 0) {
				writeCompletionsChunk(res, { role: "assistant", content: "慢输出-" });
				return;
			}
			const serialized = JSON.stringify(req.body);
			expect(serialized).not.toContain("LEAK_AFTER_CANCEL");
			writeCompletionsChunk(res, { content: "下一轮干净" });
			writeCompletionsChunk(res, {}, "stop");
			res.write("data: [DONE]\n\n");
			res.end();
		});

		const input = new PassThrough();
		const out = createBufferWriter();
		const err = createBufferWriter();
		const runPromise = runDevChat({
			args: parseDevChatArgs(
				["--base-url", gw.baseUrl, "--model", "m1c-cancel-steer", "--api-key-env", "LOCAL_KEY"],
				{},
			),
			env: { LOCAL_KEY: "dummy" },
			input,
			output: out.stream,
			errorOutput: err.stream,
		});

		await out.waitFor("Connected model:");
		input.write("第一轮\n");
		await out.waitFor("慢输出-");
		input.write("LEAK_AFTER_CANCEL\n");
		await err.waitFor("[queued]");
		input.write("/cancel\n");
		await err.waitFor("[aborted] Request cancelled.");
		input.write("第二轮新任务\n");
		await out.waitFor("下一轮干净\n");
		input.write("/exit\n");

		expect(await runPromise).toBe(0);
		expect(gw.requests).toHaveLength(2);
		expect(err.read()).toContain("[discarded]");
	});

	it("regression: stops runaway repeating tool loops at default max_turns with paired results", async () => {
		const gw = await startGateway((_req, res, idx) => {
			writeResponsesToolCall(res, `call_loop_${idx}`, "calculate", { expression: `${idx} + 1` }, `resp_${idx}`);
		});

		const out = createBufferWriter();
		const err = createBufferWriter();
		let agentRef: Agent | undefined;
		const code = await runDevChat({
			args: parseDevChatArgs(
				[
					"--base-url",
					gw.baseUrl,
					"--api",
					"openai-responses",
					"--model",
					"m1c-loop",
					"--api-key-env",
					"LOCAL_KEY",
					"--enable-calculate",
					"--prompt",
					"一直重复计算",
				],
				{},
			),
			env: { LOCAL_KEY: "dummy" },
			output: out.stream,
			errorOutput: err.stream,
			onAgentCreated: (a) => {
				agentRef = a;
			},
		});

		expect(code).toBe(1);
		expect(gw.requests).toHaveLength(DEFAULT_MAX_TURNS);
		expect(err.read()).toContain(
			`[limit] Stopped: reached max_turns limit (${DEFAULT_MAX_TURNS}/${DEFAULT_MAX_TURNS}).`,
		);

		const msgs = agentRef?.state.messages ?? [];
		const toolCallIds = msgs
			.filter((m): m is AssistantMessage => m.role === "assistant")
			.flatMap((m) => m.content.filter((b) => b.type === "toolCall").map((b) => b.id));
		const toolResultIds = msgs
			.filter((m): m is ToolResultMessage => m.role === "toolResult")
			.map((m) => m.toolCallId);
		expect(toolCallIds).toHaveLength(DEFAULT_MAX_TURNS);
		expect(toolResultIds).toEqual(toolCallIds);
	});

	it("regression: enforces max_tool_calls on parallel batches, resets budget per run, discards steering on limit, and isolates instances", async () => {
		const gw = await startGateway((req, res, idx) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (idx === 0) {
				// 4 parallel calls against maxToolCalls=2 -> only 2 execute, 2 blocked paired
				writeCompletionsChunk(res, {
					role: "assistant",
					tool_calls: [0, 1, 2, 3].map((i) => ({
						index: i,
						id: `tc-par-${i}`,
						type: "function",
						function: { name: "calculate", arguments: JSON.stringify({ expression: `${i}+1` }) },
					})),
				});
				writeCompletionsChunk(res, {}, "tool_calls");
				res.write("data: [DONE]\n\n");
				res.end();
				return;
			}
			if (idx === 1) {
				// Next user turn must NOT see discarded steering and gets a fresh tool budget
				expect(JSON.stringify(req.body)).not.toContain("STEER_ON_LIMIT");
				writeCompletionsChunk(res, {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "tc-next-ok",
							type: "function",
							function: { name: "calculate", arguments: JSON.stringify({ expression: "6*7" }) },
						},
					],
				});
				writeCompletionsChunk(res, {}, "tool_calls");
				res.write("data: [DONE]\n\n");
				res.end();
				return;
			}
			writeCompletionsChunk(res, { content: "新轮次成功=42" });
			writeCompletionsChunk(res, {}, "stop");
			res.write("data: [DONE]\n\n");
			res.end();
		});

		const input = new PassThrough();
		const out = createBufferWriter();
		const err = createBufferWriter();
		let agentRef: Agent | undefined;
		const runPromise = runDevChat({
			args: parseDevChatArgs(
				[
					"--base-url",
					gw.baseUrl,
					"--model",
					"m1c-budget",
					"--api-key-env",
					"LOCAL_KEY",
					"--enable-calculate",
					"--max-turns",
					"5",
					"--max-tool-calls",
					"2",
				],
				{},
			),
			env: { LOCAL_KEY: "dummy" },
			input,
			output: out.stream,
			errorOutput: err.stream,
			onAgentCreated: (a) => {
				agentRef = a;
			},
		});

		await out.waitFor("Connected model:");
		input.write("并行四次\n");
		await err.waitFor("[limit] Stopped: reached max_tool_calls limit (2/2).");
		// Verify paired results for all 4 parallel calls (2 ok, 2 blocked)
		const firstResults = (agentRef?.state.messages ?? []).filter(
			(m): m is ToolResultMessage => m.role === "toolResult",
		);
		expect(firstResults.map((r) => [r.toolCallId, r.isError])).toEqual([
			["tc-par-0", false],
			["tc-par-1", false],
			["tc-par-2", true],
			["tc-par-3", true],
		]);
		// Next turn resets budget cleanly
		input.write("再算 6*7\n");
		await out.waitFor("新轮次成功=42\n");
		input.write("/exit\n");
		expect(await runPromise).toBe(0);
		expect(gw.requests).toHaveLength(3);

		// Also verify steering queued on a max_turns=1 run is discarded cleanly
		const gwLimitSteer = await startGateway((req, res, idx) => {
			if (idx === 0) {
				writeResponsesToolCall(res, "tc-lim-1", "calculate", { expression: "1+2" }, "resp_lim_1");
				return;
			}
			expect(JSON.stringify(req.body)).not.toContain("STEER_ON_LIMIT");
			writeResponsesText(res, "clean-next", "resp_lim_2");
		});
		const lInput = new PassThrough();
		const lOut = createBufferWriter();
		const lErr = createBufferWriter();
		const lPromise = runDevChat({
			args: parseDevChatArgs(
				[
					"--base-url",
					gwLimitSteer.baseUrl,
					"--api",
					"openai-responses",
					"--model",
					"m1c-ls",
					"--api-key-env",
					"LOCAL_KEY",
					"--enable-calculate",
					"--max-turns",
					"1",
				],
				{},
			),
			env: { LOCAL_KEY: "dummy" },
			input: lInput,
			output: lOut.stream,
			errorOutput: lErr.stream,
			onAgentCreated: (a) => {
				a.subscribe((ev) => {
					if (ev.type === "tool_execution_start") {
						a.steer({ role: "user", content: [{ type: "text", text: "STEER_ON_LIMIT" }], timestamp: Date.now() });
					}
				});
			},
		});
		await lOut.waitFor("Connected model:");
		lInput.write("触发上限\n");
		await lErr.waitFor("[limit] Stopped: reached max_turns limit (1/1).");
		expect(lErr.read()).toContain("[discarded]");
		lInput.write("下一轮\n");
		await lOut.waitFor("clean-next\n");
		lInput.write("/exit\n");
		expect(await lPromise).toBe(0);

		// Two separate createConversationAgent instances keep independent budgets
		const provider = createCustomOpenAIProvider({
			id: "iso",
			baseUrl: gwLimitSteer.baseUrl,
			modelId: "iso-model",
			api: "openai-responses",
			apiKeyEnv: "LOCAL_KEY",
		});
		const models = createModelRegistry({ env: { LOCAL_KEY: "dummy" }, providers: [provider] });
		const { model } = await selectConfiguredModel(models, { provider: "iso" });
		let aHits = 0;
		let bHits = 0;
		const agentA = createConversationAgent({ models, model, limits: { maxTurns: 1 }, onLimitReached: () => aHits++ });
		const agentB = createConversationAgent({ models, model, limits: { maxTurns: 2 }, onLimitReached: () => bHits++ });
		expect(agentA).not.toBe(agentB);
		expect(aHits).toBe(0);
		expect(bHits).toBe(0);
	});
});
