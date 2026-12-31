import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { openSecretaryHost } from "../src/host/secretary-host.ts";
import { createModelRegistry } from "../src/model/index.ts";
import { openRuntime, type RuntimeToolSpec } from "../src/runtime/index.ts";
import {
	createCalculateTool,
	createFileListTool,
	createFileReadTool,
	createFileWriteTool,
} from "../src/tools/index.ts";
import {
	createRunCodeTool,
	createRunCodeToolSpec,
	executeQuickJsInWorker,
	type RunCodeDetails,
} from "../src/tools/run-code/index.ts";
import { waitFor } from "./helpers/wait.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

function fakeModel(): Model<"openai-responses"> {
	return {
		id: "mock-model",
		name: "mock-model",
		api: "openai-responses",
		provider: "mock",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	};
}

function makeAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

describe("QuickJS WASM run_code isolation & resource limits", () => {
	it("runs loops, filtering, aggregation, and console output cleanly without host globals", async () => {
		const tool = createRunCodeTool({
			getCandidateTools: () => [],
			isEnabled: () => true,
		});
		expect(tool.description).toContain("maxConcurrent=");
		expect(tool.description).toContain("maxConcurrentSandboxes=");
		expect(tool.description).toContain("maxBridgeMsg=");
		expect(tool.description).toContain("maxTotalBridge=");
		expect(tool.description).toContain("maxConsole=");
		expect(tool.description).toContain("maxResult=");
		const res = await tool.execute("rc-1", {
			code: `
				const nums = [1, 2, 3, 4, 5, 6];
				const evens = nums.filter(x => x % 2 === 0);
				const sum = evens.reduce((a, b) => a + b, 0);
				console.log("evens", evens);
				return { count: evens.length, sum, hasProcess: typeof process !== "undefined", hasRequire: typeof require !== "undefined", hasFetch: typeof fetch !== "undefined", hasBuffer: typeof Buffer !== "undefined", hasSetTimeout: typeof setTimeout !== "undefined" };
			`,
		});
		expect(res.isError).toBe(false);
		const text = (res.content[0] as { type: "text"; text: string }).text;
		expect(text).toContain('"count":3');
		expect(text).toContain('"sum":12');
		expect(text).toContain('"hasProcess":false');
		expect(text).toContain('"hasRequire":false');
		expect(text).toContain('"hasFetch":false');
		expect(text).toContain('"hasBuffer":false');
		expect(text).toContain('"hasSetTimeout":false');
		expect(text).toContain("evens [2,4,6]");
	});

	it("handles empty/void return, syntax error, and prevents tampering with frozen tools", async () => {
		const tool = createRunCodeTool({
			getCandidateTools: () => [],
			isEnabled: () => true,
		});
		expect(tool.description).toContain("maxConcurrent=");
		expect(tool.description).toContain("maxConcurrentSandboxes=");
		expect(tool.description).toContain("maxBridgeMsg=");
		expect(tool.description).toContain("maxTotalBridge=");
		expect(tool.description).toContain("maxConsole=");
		expect(tool.description).toContain("maxResult=");

		const voidRes = await tool.execute("rc-void", { code: "const x = 1 + 2;" });
		expect(voidRes.isError).toBe(false);
		expect((voidRes.content[0] as { type: "text"; text: string }).text).toContain("(no return value)");

		const synRes = await tool.execute("rc-syn", { code: "const = ;" });
		expect(synRes.isError).toBe(true);
		expect((synRes.details as RunCodeDetails).code).toBe("SYNTAX_ERROR");

		const tamperRes = await tool.execute("rc-tamper", {
			code: `
				'use strict';
				let blocked = false;
				try { tools.shell = () => 'hack'; } catch (e) { blocked = true; }
				let envBlocked = false;
				try { const x = process.env; } catch (e) { envBlocked = true; }
				return { blocked, envBlocked };
			`,
		});
		expect(tamperRes.isError).toBe(false);
		const text = (tamperRes.content[0] as { type: "text"; text: string }).text;
		expect(text).toContain('"blocked":true');
		expect(text).toContain('"envBlocked":true');
	});

	it("enforces CPU time limit, memory limit, wall-clock timeout, cancellation, and result/console limits", async () => {
		const cpuTool = createRunCodeTool({
			getCandidateTools: () => [],
			isEnabled: () => true,
			limits: { maxComputeMs: 250, maxWallClockMs: 5_000 },
		});
		const cpuRes = await cpuTool.execute("rc-cpu", { code: "while (true) {}" });
		expect(cpuRes.isError).toBe(true);
		expect((cpuRes.details as RunCodeDetails).code).toBe("CPU_TIME_EXCEEDED");

		const memTool = createRunCodeTool({
			getCandidateTools: () => [],
			isEnabled: () => true,
			limits: { maxHeapBytes: 8 * 1024 * 1024 },
		});
		const memRes = await memTool.execute("rc-mem", {
			code: `
				const chunks = [];
				for (let i = 0; i < 120; i++) chunks.push(new Uint8Array(200_000));
				globalThis.__leak = chunks;
				return chunks.length;
			`,
		});
		if (!memRes.isError) {
			throw new Error(`Expected MEMORY_LIMIT_EXCEEDED, got: ${JSON.stringify(memRes)}`);
		}
		expect(memRes.isError).toBe(true);
		expect((memRes.details as RunCodeDetails).code).toBe("MEMORY_LIMIT_EXCEEDED");

		const objMemRes = await memTool.execute("rc-obj-mem", {
			code: `
				const objs = [];
				for (let i = 0; i < 200_000; i++) objs.push({ a: i, b: i + 1 });
				return objs.length;
			`,
		});
		expect(objMemRes.isError).toBe(true);
		expect((objMemRes.details as RunCodeDetails).code).toBe("MEMORY_LIMIT_EXCEEDED");

		const sizeTool = createRunCodeTool({
			getCandidateTools: () => [],
			isEnabled: () => true,
			limits: { maxResultBytes: 512, maxConsoleBytes: 256 },
		});
		const bigRet = await sizeTool.execute("rc-big-ret", { code: "return 'A'.repeat(2000);" });
		expect(bigRet.isError).toBe(true);
		expect((bigRet.details as RunCodeDetails).code).toBe("RESULT_TOO_LARGE");

		const bigConsole = await sizeTool.execute("rc-big-con", {
			code: "for (let i = 0; i < 50; i++) console.log('LINE-' + i + '-' + 'Z'.repeat(20)); return 'ok';",
		});
		expect(bigConsole.isError).toBe(false);
		expect((bigConsole.details as RunCodeDetails).consoleTruncated).toBe(true);

		// Wall-clock timeout during hanging async bridge call.
		const hangOutcome = await executeQuickJsInWorker({
			code: "return await tools.file_read({ path: 'hang.txt' });",
			allowedToolNames: ["file_read"],
			deniedToolNames: ["shell"],
			limits: {
				maxCodeBytes: 4096,
				maxHeapBytes: 16 * 1024 * 1024,
				maxComputeMs: 2_000,
				maxWallClockMs: 400,
				maxToolCalls: 4,
				maxConcurrentToolCalls: 2,
				maxConcurrentExecutions: 2,
				maxBridgeMessageBytes: 64 * 1024,
				maxTotalBridgeBytes: 128 * 1024,
				maxConsoleBytes: 1024,
				maxResultBytes: 4096,
			},
			onToolCall: () => new Promise(() => {}),
		});
		expect(hangOutcome.ok).toBe(false);
		expect(hangOutcome.code).toBe("WALL_CLOCK_EXCEEDED");

		// External abort cancellation.
		const ac = new AbortController();
		const cancelPromise = executeQuickJsInWorker({
			code: "return await tools.file_read({ path: 'slow.txt' });",
			allowedToolNames: ["file_read"],
			deniedToolNames: ["shell"],
			signal: ac.signal,
			limits: {
				maxCodeBytes: 4096,
				maxHeapBytes: 16 * 1024 * 1024,
				maxComputeMs: 2_000,
				maxWallClockMs: 5_000,
				maxToolCalls: 4,
				maxConcurrentToolCalls: 2,
				maxConcurrentExecutions: 2,
				maxBridgeMessageBytes: 64 * 1024,
				maxTotalBridgeBytes: 128 * 1024,
				maxConsoleBytes: 1024,
				maxResultBytes: 4096,
			},
			onToolCall: () => new Promise(() => {}),
		});
		setTimeout(() => ac.abort(), 150);
		const cancelOutcome = await cancelPromise;
		expect(cancelOutcome.ok).toBe(false);
		expect(cancelOutcome.code).toBe("CANCELLED");
	}, 20_000);

	it("forbids shell, write, run_code, ask_user, memory, and delegation tools inside QuickJS", async () => {
		const work = makeTmp("mb-rc-allow-");
		fs.writeFileSync(path.join(work, "a.txt"), "hello", "utf8");
		const candidates: RuntimeToolSpec[] = [
			{ tool: createFileListTool({ readRoots: [work], writeRoots: [] }), replay: "safe" },
			{ tool: createFileReadTool({ allowedRoots: [work] }), replay: "safe" },
			{ tool: createFileWriteTool({ allowedWriteRoots: [work] }), replay: "never", requiresApproval: true },
			{ tool: createCalculateTool(), replay: "safe" },
		];
		const tool = createRunCodeTool({
			getCandidateTools: () => candidates,
			isEnabled: () => true,
		});
		const res = await tool.execute("rc-deny", {
			code: `
				const checks = {};
				for (const name of ["shell", "file_write", "file_patch", "run_code", "ask_user", "memory_write", "session_create"]) {
					try {
						await tools[name]({});
						checks[name] = "ALLOWED_BUG";
					} catch (e) {
						checks[name] = String(e.message || e);
					}
				}
				const readRes = await tools.file_read({ path: "a.txt" });
				const travRes = await tools.file_read({ path: "../outside.txt" });
				return { checks, readOk: readRes.ok, readText: readRes.text, travOk: travRes.ok };
			`,
		});
		expect(res.isError).toBe(false);
		const text = (res.content[0] as { type: "text"; text: string }).text;
		expect(text).not.toContain("ALLOWED_BUG");
		expect(text).toContain("TOOL_FORBIDDEN");
		expect(text).toContain('"readOk":true');
		expect(text).toContain('"travOk":false');
	});
});

describe("run_code with real Runtime budget, SQLite audit, and context-savings evidence", () => {
	it("charges real maxToolCalls budget, writes nested tool_executions audit rows without polluting messages, and respects live disable", async () => {
		const work = makeTmp("mb-rc-rt-");
		for (let i = 1; i <= 5; i++) {
			fs.writeFileSync(path.join(work, `f${i}.txt`), `val=${i}`, "utf8");
		}
		const dbPath = path.join(makeTmp("mb-rc-db-"), "rt.sqlite");
		let enabled = true;
		let turn = 0;

		const readSpec: RuntimeToolSpec = { tool: createFileReadTool({ allowedRoots: [work] }), replay: "safe" };
		const listSpec: RuntimeToolSpec = {
			tool: createFileListTool({ readRoots: [work], writeRoots: [] }),
			replay: "safe",
		};
		const runCodeSpec = createRunCodeToolSpec({
			getCandidateTools: () => [listSpec, readSpec],
			isEnabled: () => enabled,
		});

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultLimits: { maxTurns: 5, maxToolCalls: 4 },
			streamFn: async (_model, context) => {
				turn++;
				const last = context.messages.at(-1);
				if (turn === 1) {
					return {
						[Symbol.asyncIterator]: async function* () {
							yield {
								type: "done" as const,
								reason: "toolUse" as const,
								message: makeAssistantMessage(
									[
										{
											type: "toolCall",
											id: "rc-call-1",
											name: "run_code",
											arguments: {
												code: `
													const out = [];
													for (let i = 1; i <= 5; i++) {
														try {
															const r = await tools.file_read({ path: "f" + i + ".txt" });
															out.push({ i, ok: r.ok });
														} catch (e) {
															out.push({ i, err: String(e.message || e) });
														}
													}
													return out;
												`,
											},
										},
									],
									"toolUse",
								),
							};
						},
					} as any;
				}
				const resultText =
					last?.role === "toolResult" ? last.content.map((b) => (b.type === "text" ? b.text : "")).join("") : "";
				return {
					[Symbol.asyncIterator]: async function* () {
						yield {
							type: "done" as const,
							reason: "stop" as const,
							message: makeAssistantMessage([{ type: "text", text: resultText }], "stop"),
						};
					},
				} as any;
			},
		});

		const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
		try {
			runtime.subscribe((ev) => {
				if (ev.sessionId === "w-rc") events.push({ type: ev.type, payload: ev.payload });
			});
			runtime.createSession({ id: "w-rc", role: "worker", tools: [listSpec, readSpec, runCodeSpec] });
			const sub = runtime.submit("w-rc", "read 5 files with budget 4");
			await waitFor(() => {
				const st = runtime.getRun("w-rc", sub.runId)?.status;
				return st === "completed" || st === "failed" || st === "cancelled";
			}, "run_code budget run finished");
			const run = runtime.getRun("w-rc", sub.runId);
			expect(run?.status).toBe("completed");
			// Budget is 4: 1 for run_code itself + 3 for nested file_read -> 4th & 5th blocked by LIMIT_REACHED!
			expect(run?.toolCallsUsed).toBe(4);
			expect(run?.resultText).toContain("LIMIT_REACHED");

			// Audit rows persisted in tool_executions with result_message_id = NULL (no orphaned messages!),
			// honestly distinguishing executed (`completed`) vs refused (`blocked`).
			const execs = runtime.getToolExecutions("w-rc", sub.runId);
			const subExecs = execs.filter((e) => e.toolCallId.includes(":sub:"));
			const completedSubs = subExecs.filter((e) => e.status === "completed");
			const blockedSubs = subExecs.filter((e) => e.status === "blocked");
			expect(completedSubs).toHaveLength(3);
			expect(blockedSubs).toHaveLength(2);
			for (const s of subExecs) {
				expect(s.resultMessageId).toBeUndefined();
				expect(s.toolName).toBe("file_read");
			}
			for (const b of blockedSubs) {
				expect(b.isError).toBe(true);
				expect(b.errorSummary).toContain("LIMIT_REACHED");
			}
			// No synthetic tool.intent/tool.completed events for never-executed blocked sub-calls.
			const blockedIds = new Set(blockedSubs.map((b) => b.toolCallId));
			const fakeEvents = events.filter(
				(e) =>
					(e.type === "tool.intent" || e.type === "tool.completed") &&
					blockedIds.has(String(e.payload.toolCallId)),
			);
			expect(fakeEvents).toHaveLength(0);

			const toolResultMsgs = runtime.getHistory("w-rc").filter((m) => m.role === "toolResult");
			expect(toolResultMsgs).toHaveLength(1);
			expect(toolResultMsgs[0].toolCallId).toBe("rc-call-1");
			const rcDetails = (toolResultMsgs[0].message as any).details as RunCodeDetails;
			expect(rcDetails.childCalls.filter((c) => c.executed)).toHaveLength(3);
			expect(
				rcDetails.childCalls.filter(
					(c) => !c.executed && c.status === "blocked" && c.errorCode === "LIMIT_REACHED",
				),
			).toHaveLength(2);

			// Live disable check blocks further run_code execution.
			enabled = false;
			const disabledCheck = await runCodeSpec.verifyPermission?.({});
			expect(disabledCheck).not.toBe(true);
		} finally {
			await runtime.close();
		}
	});

	it("demonstrates measurable context savings: WITH run_code vs WITHOUT run_code on multi-file aggregation", async () => {
		const corpus = makeTmp("mb-ab-corpus-");
		let expectedAlerts = 0;
		let expectedAmount = 0;
		for (let f = 1; f <= 6; f++) {
			const lines: string[] = [];
			for (let r = 1; r <= 60; r++) {
				if (r % 15 === 0) {
					const amt = f * 100 + r;
					expectedAlerts++;
					expectedAmount += amt;
					lines.push(
						`[2026-12-${String(f).padStart(2, "0")}] LEVEL=ERROR service=billing amount=${amt} note=retry_exhausted`,
					);
				} else {
					lines.push(
						`[2026-12-${String(f).padStart(2, "0")}] LEVEL=INFO service=worker seq=${r} payload=${"noise_padding_data_".repeat(3)}`,
					);
				}
			}
			fs.writeFileSync(path.join(corpus, `service-${f}.log`), lines.join("\n"), "utf8");
		}

		// Measure WITH run_code (1 programmatic call aggregates all 6 files inside QuickJS).
		let withRunCodeNextInputChars = 0;
		let withRunCodeTurns = 0;
		let withRunCodeAnswer = "";
		const withDb = path.join(makeTmp("mb-ab-with-"), "ab.sqlite");
		const withHost = await openSecretaryHost({
			dbPath: withDb,
			sessionId: "sec-with",
			modelBundle: { models: createModelRegistry({ env: {} }), model: fakeModel(), authSource: "test" },
			allowDirs: [corpus],
			allowWriteDirs: [],
			enableRunCode: true,
		});
		try {
			const listTool = createFileListTool({ readRoots: [corpus], writeRoots: [] });
			const readTool = createFileReadTool({ allowedRoots: [corpus] });
			const rcSpec = createRunCodeToolSpec({
				getCandidateTools: () => [
					{ tool: listTool, replay: "safe" },
					{ tool: readTool, replay: "safe" },
				],
				isEnabled: () => true,
			});
			const { runtime } = openRuntime({
				dbPath: path.join(makeTmp("mb-ab-with-rt-"), "rt.sqlite"),
				defaultModel: fakeModel(),
				streamFn: async (_model, context) => {
					withRunCodeTurns++;
					if (withRunCodeTurns === 1) {
						return {
							[Symbol.asyncIterator]: async function* () {
								yield {
									type: "done" as const,
									reason: "toolUse" as const,
									message: makeAssistantMessage(
										[
											{
												type: "toolCall",
												id: "ab-rc-1",
												name: "run_code",
												arguments: {
													code: `
														const list = await tools.file_list({});
														const files = (list.details.entries || []).filter(e => e.kind === "file").map(e => e.path).sort();
														let alerts = 0;
														let totalAmount = 0;
														for (const p of files) {
															const r = await tools.file_read({ path: p, startLine: 1, endLine: 200 });
															for (const line of r.text.split(/\\r?\\n/)) {
																const m = /LEVEL=ERROR.*amount=(\\d+)/.exec(line);
																if (m) { alerts++; totalAmount += Number(m[1]); }
															}
														}
														return { fileCount: files.length, alerts, totalAmount };
													`,
												},
											},
										],
										"toolUse",
									),
								};
							},
						} as any;
					}
					withRunCodeNextInputChars = context.messages
						.filter((m) => m.role === "toolResult")
						.reduce((sum, m) => sum + JSON.stringify(m.content).length, 0);
					const lastMsg = context.messages.at(-1);
					withRunCodeAnswer =
						lastMsg && Array.isArray(lastMsg.content)
							? lastMsg.content.map((b) => (b.type === "text" ? b.text : "")).join("")
							: "";
					return {
						[Symbol.asyncIterator]: async function* () {
							yield {
								type: "done" as const,
								reason: "stop" as const,
								message: makeAssistantMessage([{ type: "text", text: "done" }], "stop"),
							};
						},
					} as any;
				},
			});
			try {
				runtime.createSession({ id: "w-with", role: "worker", tools: [listTool, readTool, rcSpec] });
				const runWith = runtime.submit("w-with", "aggregate logs");
				await waitFor(
					() => runtime.getRun("w-with", runWith.runId)?.status === "completed",
					"with run_code completed",
				);
			} finally {
				await runtime.close();
			}
		} finally {
			await withHost.close();
		}

		// Measure WITHOUT run_code (direct file_list + 6 file_read calls put full texts into model context).
		let withoutRunCodeNextInputChars = 0;
		let withoutRunCodeTurns = 0;
		const withoutDb = path.join(makeTmp("mb-ab-without-"), "rt.sqlite");
		const listTool2 = createFileListTool({ readRoots: [corpus], writeRoots: [] });
		const readTool2 = createFileReadTool({ allowedRoots: [corpus] });
		const { runtime: rtWithout } = openRuntime({
			dbPath: withoutDb,
			defaultModel: fakeModel(),
			streamFn: async (_model, context) => {
				withoutRunCodeTurns++;
				if (withoutRunCodeTurns === 1) {
					return {
						[Symbol.asyncIterator]: async function* () {
							yield {
								type: "done" as const,
								reason: "toolUse" as const,
								message: makeAssistantMessage(
									[{ type: "toolCall", id: "ab-list", name: "file_list", arguments: {} }],
									"toolUse",
								),
							};
						},
					} as any;
				}
				if (withoutRunCodeTurns === 2) {
					return {
						[Symbol.asyncIterator]: async function* () {
							yield {
								type: "done" as const,
								reason: "toolUse" as const,
								message: makeAssistantMessage(
									[1, 2, 3, 4, 5, 6].map((f) => ({
										type: "toolCall" as const,
										id: `ab-r-${f}`,
										name: "file_read",
										arguments: { path: `service-${f}.log`, startLine: 1, endLine: 200 },
									})),
									"toolUse",
								),
							};
						},
					} as any;
				}
				withoutRunCodeNextInputChars = context.messages
					.filter((m) => m.role === "toolResult")
					.reduce((sum, m) => sum + JSON.stringify(m.content).length, 0);
				return {
					[Symbol.asyncIterator]: async function* () {
						yield {
							type: "done" as const,
							reason: "stop" as const,
							message: makeAssistantMessage([{ type: "text", text: "done" }], "stop"),
						};
					},
				} as any;
			},
		});
		try {
			rtWithout.createSession({ id: "w-without", role: "worker", tools: [listTool2, readTool2] });
			const runWithout = rtWithout.submit("w-without", "aggregate logs");
			await waitFor(
				() => rtWithout.getRun("w-without", runWithout.runId)?.status === "completed",
				"without run_code completed",
			);
		} finally {
			await rtWithout.close();
		}

		expect(withRunCodeAnswer).toContain(`"fileCount":6`);
		expect(withRunCodeAnswer).toContain(`"alerts":${expectedAlerts}`);
		expect(withRunCodeAnswer).toContain(`"totalAmount":${expectedAmount}`);
		expect(withRunCodeTurns).toBe(2);
		expect(withoutRunCodeTurns).toBe(3);
		expect(withRunCodeNextInputChars).toBeLessThan(withoutRunCodeNextInputChars / 20);
		console.info(
			`[PTC A/B EVIDENCE] with_run_code: turns=${withRunCodeTurns}, next_model_tool_chars=${withRunCodeNextInputChars} | without_run_code: turns=${withoutRunCodeTurns}, next_model_tool_chars=${withoutRunCodeNextInputChars} | reduction=${((1 - withRunCodeNextInputChars / withoutRunCodeNextInputChars) * 100).toFixed(1)}%`,
		);
	});

	it("runs the bundled dist/desktop/resources/ptc QuickJS worker & WASM asset cleanly", async () => {
		const ptcDir = path.resolve("dist/desktop/resources/ptc");
		const workerFile = path.join(ptcDir, "quickjs-worker.mjs");
		const wasmFile = path.join(ptcDir, "emscripten-module.wasm");
		if (!fs.existsSync(workerFile) || !fs.existsSync(wasmFile)) {
			throw new Error("Expected dist/desktop/resources/ptc assets from pnpm run desktop:build.");
		}
		const outcome = await executeQuickJsInWorker({
			code: "const r = await tools.calculate({ expression: '6 * 7' }); return { r };",
			allowedToolNames: ["calculate"],
			deniedToolNames: ["shell"],
			assets: {
				workerUrl: new URL(`file:///${workerFile.replace(/\\/g, "/").replace(/^\/+/, "")}`),
				wasmPath: wasmFile,
			},
			limits: {
				maxCodeBytes: 4096,
				maxHeapBytes: 16 * 1024 * 1024,
				maxComputeMs: 2_000,
				maxWallClockMs: 5_000,
				maxToolCalls: 4,
				maxConcurrentToolCalls: 2,
				maxConcurrentExecutions: 2,
				maxBridgeMessageBytes: 64 * 1024,
				maxTotalBridgeBytes: 128 * 1024,
				maxConsoleBytes: 1024,
				maxResultBytes: 4096,
			},
			onToolCall: async ({ argsJson }) => ({
				ok: true,
				resultJson: JSON.stringify({ ok: true, text: "42", details: JSON.parse(argsJson) }),
			}),
		});
		expect(outcome.ok).toBe(true);
		expect(outcome.valueJson).toContain('"42"');
	});
});
