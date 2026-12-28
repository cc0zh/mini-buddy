import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../model/index.ts";
import { openRuntime } from "../runtime/index.ts";
import { createCalculateTool, createFileReadTool } from "../tools/index.ts";

/**
 * Minimal M2-1 cross-process demo using real M1 Pi + file_read + calculate + SQLite.
 *
 * Commands:
 *   start  --dir <path>                          Read synthetic quote, compute 1-year total, save & exit
 *   status --dir <path>                          Reopen DB read-only-style (0 model/tool calls) & print state
 *   ask    --dir <path> --prompt <text>          Reopen DB & continue in the same session (e.g. "换成三年呢")
 */

interface DemoPaths {
	dir: string;
	dbPath: string;
	docsDir: string;
	quoteFile: string;
}

function getPaths(dirArg: string): DemoPaths {
	const dir = path.resolve(dirArg);
	const docsDir = path.join(dir, "docs");
	return { dir, dbPath: path.join(dir, "runtime.sqlite"), docsDir, quoteFile: path.join(docsDir, "quote.txt") };
}

function ensureQuote(paths: DemoPaths): void {
	fs.mkdirSync(paths.docsDir, { recursive: true });
	if (!fs.existsSync(paths.quoteFile)) {
		fs.writeFileSync(paths.quoteFile, "unit_price=120\nseats=5\nyears=1\ndiscount_3yr=0.15\n", "utf8");
	}
}

function sse(res: http.ServerResponse, event: string, data: Record<string, unknown>): void {
	res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendToolCall(
	res: http.ServerResponse,
	callId: string,
	name: string,
	args: Record<string, unknown>,
	id: string,
) {
	const raw = JSON.stringify(args);
	const itemId = `fc_${callId}`;
	res.writeHead(200, { "content-type": "text/event-stream" });
	sse(res, "response.output_item.added", {
		type: "response.output_item.added",
		output_index: 0,
		item: { id: itemId, type: "function_call", call_id: callId, name, arguments: "", status: "in_progress" },
	});
	sse(res, "response.function_call_arguments.delta", {
		type: "response.function_call_arguments.delta",
		item_id: itemId,
		output_index: 0,
		delta: raw,
	});
	sse(res, "response.output_item.done", {
		type: "response.output_item.done",
		output_index: 0,
		item: { id: itemId, type: "function_call", call_id: callId, name, arguments: raw, status: "completed" },
	});
	sse(res, "response.completed", {
		type: "response.completed",
		response: { id, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
	});
	res.end();
}

function sendText(res: http.ServerResponse, text: string, id: string) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	sse(res, "response.output_item.added", {
		type: "response.output_item.added",
		output_index: 0,
		item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] },
	});
	sse(res, "response.output_text.delta", {
		type: "response.output_text.delta",
		item_id: "msg_1",
		output_index: 0,
		content_index: 0,
		delta: text,
	});
	sse(res, "response.output_item.done", {
		type: "response.output_item.done",
		output_index: 0,
		item: {
			id: "msg_1",
			type: "message",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text, annotations: [] }],
		},
	});
	sse(res, "response.completed", {
		type: "response.completed",
		response: { id, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
	});
	res.end();
}

function startLocalGateway(): Promise<{ baseUrl: string; getRequestCount: () => number; close: () => Promise<void> }> {
	let requests = 0;
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			requests++;
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
				input?: Array<Record<string, any>>;
			};
			const items = body.input ?? [];
			const outputs = items.filter((i) => i.type === "function_call_output");
			const users = items.filter((i) => i.role === "user");
			const latestUser = users.length > 0 ? JSON.stringify(users[users.length - 1].content ?? "") : "";

			// Follow-up turn ("换成三年呢"): relies strictly on prior history — never re-reads quote.txt!
			if (latestUser.includes("三年")) {
				const priorQuoteOut = outputs.find((o) => String(o.output ?? "").includes("unit_price="));
				if (!priorQuoteOut) {
					sendText(res, "ERROR: prior quote output missing from history", `r_${requests}`);
					return;
				}
				const calc3yr = outputs.find((o) => String(o.call_id ?? "") === "calc_3yr");
				if (!calc3yr) {
					const mUnit = String(priorQuoteOut.output).match(/unit_price=(\d+)/);
					const mSeats = String(priorQuoteOut.output).match(/seats=(\d+)/);
					const mDisc = String(priorQuoteOut.output).match(/discount_3yr=([0-9.]+)/);
					const expr = `${mUnit?.[1] ?? 0} * ${mSeats?.[1] ?? 0} * 3 * (1 - ${mDisc?.[1] ?? 0})`;
					sendToolCall(res, "calc_3yr", "calculate", { expression: expr }, `r_${requests}`);
					return;
				}
				sendText(res, `三年总价（含15%折扣）：${calc3yr.output}`, `r_${requests}`);
				return;
			}

			// Initial turn: read quote.txt -> calculate 1-year total.
			if (!outputs.some((o) => String(o.output ?? "").includes("unit_price="))) {
				sendToolCall(res, "read_quote", "file_read", { path: "quote.txt" }, `r_${requests}`);
				return;
			}
			const calc1yr = outputs.find((o) => String(o.call_id ?? "") === "calc_1yr");
			if (!calc1yr) {
				const quoteText = String(outputs.find((o) => String(o.output ?? "").includes("unit_price="))?.output ?? "");
				const mUnit = quoteText.match(/unit_price=(\d+)/);
				const mSeats = quoteText.match(/seats=(\d+)/);
				const expr = `${mUnit?.[1] ?? 0} * ${mSeats?.[1] ?? 0} * 1`;
				sendToolCall(res, "calc_1yr", "calculate", { expression: expr }, `r_${requests}`);
				return;
			}
			sendText(res, `一年总价：${calc1yr.output}`, `r_${requests}`);
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			resolve({
				baseUrl: `http://127.0.0.1:${port}/v1`,
				getRequestCount: () => requests,
				close: () =>
					new Promise<void>((done) => {
						server.closeAllConnections?.();
						server.close(() => done());
					}),
			});
		});
	});
}

function getFlag(argv: readonly string[], name: string): string | undefined {
	const idx = argv.indexOf(name);
	return idx === -1 ? undefined : argv[idx + 1];
}

async function openDemo(paths: DemoPaths, baseUrl: string) {
	const env = { MINI_BUDDY_DEMO_KEY: "demo-local-fake-key-0001" };
	const models = createModelRegistry({
		env,
		providers: [
			createCustomOpenAIProvider({
				id: "demo-local",
				baseUrl,
				modelId: "demo-model",
				api: "openai-responses",
				apiKeyEnv: "MINI_BUDDY_DEMO_KEY",
			}),
		],
	});
	const { model, authSource } = await selectConfiguredModel(models, { provider: "demo-local", modelId: "demo-model" });
	return openRuntime({
		dbPath: paths.dbPath,
		models,
		defaultModel: model,
		defaultAuthSource: authSource,
		redactSecrets: [env.MINI_BUDDY_DEMO_KEY],
	});
}

function printSummary(runtime: ReturnType<typeof openRuntime>["runtime"], sessionId: string, gwRequests: number) {
	const runs = runtime.listRuns(sessionId);
	const hist = runtime.getHistory(sessionId);
	console.log(`Session: ${sessionId} | messages=${hist.length} | gatewayRequests=${gwRequests}`);
	for (const r of runs) {
		console.log(
			`  Run ${r.id} (epoch=${r.epoch}): status=${r.status} prompt="${r.promptText}" result="${r.resultText ?? ""}"`,
		);
	}
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const cmd = argv[0];
	const dirArg = getFlag(argv, "--dir") ?? path.join(os.tmpdir(), "mini-buddy-m2-1-demo");
	const paths = getPaths(dirArg);
	const sessionId = "demo-quote";
	const gw = await startLocalGateway();
	const { runtime, recovery } = await openDemo(paths, gw.baseUrl);

	try {
		if (cmd === "start") {
			ensureQuote(paths);
			const tools = [createFileReadTool({ allowedRoots: [paths.docsDir] }), createCalculateTool()];
			runtime.createSession({
				id: sessionId,
				title: "Synthetic quote",
				systemPrompt: "Read quote.txt and calculate totals using calculate.",
				tools,
			});
			const sub = runtime.submit(sessionId, "读取报价文件并计算一年总价。");
			await runtime.waitForRun(sessionId, sub.runId);
			printSummary(runtime, sessionId, gw.getRequestCount());
			return;
		}
		if (cmd === "status") {
			console.log(`Recovery: ${JSON.stringify(recovery)}`);
			printSummary(runtime, sessionId, gw.getRequestCount());
			return;
		}
		if (cmd === "ask") {
			const prompt = getFlag(argv, "--prompt") ?? "换成三年呢";
			const tools = [createFileReadTool({ allowedRoots: [paths.docsDir] }), createCalculateTool()];
			runtime.configureSession(sessionId, { tools });
			const sub = runtime.submit(sessionId, prompt);
			await runtime.waitForRun(sessionId, sub.runId);
			printSummary(runtime, sessionId, gw.getRequestCount());
			return;
		}
		console.log("Usage: node src/dev/runtime-demo.ts <start|status|ask> --dir <path> [--prompt <text>]");
		process.exitCode = cmd ? 1 : 0;
	} finally {
		runtime.close();
		await gw.close();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main().catch((err) => {
		console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 1;
	});
}
