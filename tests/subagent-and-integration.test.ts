import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopController } from "../src/desktop/main/controller.ts";
import { resolveBuiltinSkillsDir } from "../src/host/resources.ts";
import { buildHostModelBundle, openSecretaryHost, type SecretaryHostHandle } from "../src/host/secretary-host.ts";
import { openRuntime } from "../src/runtime/index.ts";
import {
	buildSubagentSystemPrompt,
	isAllowedSubagentToolName,
	mergeSubagentLimits,
	RUN_CODE_DENIED_TOOLS,
	resolveEligibleSubagentTools,
	SUBAGENT_DENIED_TOOLS,
} from "../src/tools/index.ts";
import { buildSyntheticPdf } from "./helpers/synthetic-pdf.ts";

const tempDirs: string[] = [];
const handles: SecretaryHostHandle[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (handles.length > 0) {
		await handles
			.pop()!
			.close()
			.catch(() => {});
	}
	while (servers.length > 0) {
		const srv = servers.pop()!;
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	}
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

interface MockGatewayRequest {
	body: Record<string, any>;
	toolNames: string[];
	systemText: string;
	inputText: string;
	callIndex: number;
}

function writeResponsesSse(res: http.ServerResponse, events: Array<Record<string, unknown>>) {
	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
	for (const ev of events) {
		res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
	}
	res.end();
}

function sseText(text: string, stopReason?: "stop" | "length"): Array<Record<string, unknown>> {
	const id = `resp_${Math.random().toString(16).slice(2, 10)}`;
	const mid = `msg_${id}`;
	const outItem = {
		id: mid,
		type: "message",
		role: "assistant",
		status: stopReason === "length" ? "incomplete" : "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { id: mid, type: "message", role: "assistant", status: "in_progress", content: [] },
		},
		{
			type: "response.content_part.added",
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{
			type: "response.content_part.done",
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text, annotations: [] },
		},
		{ type: "response.output_item.done", output_index: 0, item: outItem },
		{
			type: "response.completed",
			response: {
				id,
				object: "response",
				status: stopReason === "length" ? "incomplete" : "completed",
				...(stopReason === "length" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
				output: [outItem],
				usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
			},
		},
	];
}

function sseToolCalls(
	calls: Array<{ name: string; args: Record<string, unknown>; id?: string }>,
): Array<Record<string, unknown>> {
	const id = `resp_${Math.random().toString(16).slice(2, 10)}`;
	const events: Array<Record<string, unknown>> = [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
	];
	const outputItems: Array<Record<string, unknown>> = [];
	calls.forEach((c, idx) => {
		const callId = c.id ?? `call_${Math.random().toString(16).slice(2, 10)}`;
		const argsStr = JSON.stringify(c.args);
		const item = {
			id: `fc_${callId}`,
			type: "function_call",
			call_id: callId,
			name: c.name,
			arguments: argsStr,
			status: "completed",
		};
		outputItems.push(item);
		events.push({
			type: "response.output_item.added",
			output_index: idx,
			item: { ...item, arguments: "", status: "in_progress" },
		});
		events.push({ type: "response.function_call_arguments.delta", output_index: idx, delta: argsStr });
		events.push({ type: "response.output_item.done", output_index: idx, item });
	});
	events.push({
		type: "response.completed",
		response: {
			id,
			object: "response",
			status: "completed",
			output: outputItems,
			usage: { input_tokens: 25, output_tokens: 15, total_tokens: 40 },
		},
	});
	return events;
}

type GatewayReply =
	| { kind: "text"; text: string; stopReason?: "stop" | "length" }
	| { kind: "tools"; calls: Array<{ name: string; args: Record<string, unknown>; id?: string }> }
	| { kind: "error"; status: number; message: string }
	| { kind: "hang"; delayMs: number; thenText?: string };

async function startMockGateway(
	handler: (req: MockGatewayRequest) => GatewayReply | Promise<GatewayReply>,
): Promise<{ baseUrl: string; requests: MockGatewayRequest[] }> {
	const requests: MockGatewayRequest[] = [];
	let seq = 0;
	const srv = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(Buffer.from(c)));
		req.on("end", async () => {
			let body: Record<string, any> = {};
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				// ignore
			}
			const toolNames = Array.isArray(body.tools)
				? body.tools.map((t: any) => String(t.name ?? t.function?.name ?? "")).filter(Boolean)
				: [];
			const systemParts: string[] = [];
			if (typeof body.instructions === "string") systemParts.push(body.instructions);
			const inputArr = Array.isArray(body.input) ? body.input : [];
			for (const item of inputArr) {
				if (item?.role === "system" || item?.role === "developer") {
					systemParts.push(JSON.stringify(item.content ?? ""));
				}
			}
			const reqInfo: MockGatewayRequest = {
				body,
				toolNames,
				systemText: systemParts.join("\n"),
				inputText: JSON.stringify(inputArr),
				callIndex: ++seq,
			};
			requests.push(reqInfo);

			let reply: GatewayReply;
			try {
				reply = await handler(reqInfo);
			} catch (err) {
				reply = { kind: "error", status: 500, message: err instanceof Error ? err.message : String(err) };
			}

			if (reply.kind === "hang") {
				const timer = setTimeout(() => {
					if (!res.writableEnded) {
						writeResponsesSse(res, sseText(reply.thenText ?? "late-result"));
					}
				}, reply.delayMs);
				req.on("close", () => clearTimeout(timer));
				return;
			}
			if (reply.kind === "error") {
				res.writeHead(reply.status, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { message: reply.message, type: "mock_error" } }));
				return;
			}
			if (reply.kind === "tools") {
				writeResponsesSse(res, sseToolCalls(reply.calls));
				return;
			}
			writeResponsesSse(res, sseText(reply.text, reply.stopReason));
		});
	});
	servers.push(srv);
	srv.listen(0, "127.0.0.1");
	await once(srv, "listening");
	const addr = srv.address();
	if (!addr || typeof addr === "string") throw new Error("Failed to bind mock gateway");
	return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, requests };
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 15_000, label = "condition"): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const res = fn();
		if (res) return res;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function getLatestToolOutputText(req: MockGatewayRequest, toolName?: string): string {
	const inputArr = Array.isArray(req.body.input) ? req.body.input : [];
	for (let i = inputArr.length - 1; i >= 0; i--) {
		const item = inputArr[i];
		if (item?.type === "function_call_output") {
			if (!toolName) return String(item.output ?? "");
			const match = inputArr.find((x: any) => x?.type === "function_call" && x.call_id === item.call_id);
			if (match?.name === toolName) return String(item.output ?? "");
		}
	}
	return "";
}

function hasToolOutput(req: MockGatewayRequest, toolName: string): boolean {
	const inputArr = Array.isArray(req.body.input) ? req.body.input : [];
	return inputArr.some((item: any) => {
		if (item?.type !== "function_call_output") return false;
		const match = inputArr.find((x: any) => x?.type === "function_call" && x.call_id === item.call_id);
		return match?.name === toolName;
	});
}

function countToolOutputs(req: MockGatewayRequest, toolName: string): number {
	const inputArr = Array.isArray(req.body.input) ? req.body.input : [];
	return inputArr.filter((item: any) => {
		if (item?.type !== "function_call_output") return false;
		const match = inputArr.find((x: any) => x?.type === "function_call" && x.call_id === item.call_id);
		return match?.name === toolName;
	}).length;
}

describe("Worker internal subagent & 7-capability integration", () => {
	it("enforces canonical read-only allowlist/denylist and rejects nesting/script escalation", () => {
		expect(isAllowedSubagentToolName("file_read")).toBe(true);
		expect(isAllowedSubagentToolName("glob")).toBe(true);
		expect(isAllowedSubagentToolName("grep")).toBe(true);
		expect(isAllowedSubagentToolName("calculate")).toBe(true);
		expect(isAllowedSubagentToolName("web_fetch")).toBe(true);
		expect(isAllowedSubagentToolName("web_search")).toBe(true);
		expect(isAllowedSubagentToolName("skill_read")).toBe(true);

		for (const denied of [
			"subagent",
			"shell",
			"bash",
			"powershell",
			"run_code",
			"file_write",
			"file_patch",
			"ask_user",
			"history_read",
			"memory_search",
			"memory_write",
			"schedule_create",
			"session_create",
			"SHELL",
			"unknown_tool",
		]) {
			expect(isAllowedSubagentToolName(denied), `expected ${denied} denied`).toBe(false);
		}
		expect(RUN_CODE_DENIED_TOOLS.has("subagent")).toBe(true);
		expect(SUBAGENT_DENIED_TOOLS.has("run_code")).toBe(true);
		expect(SUBAGENT_DENIED_TOOLS.has("subagent")).toBe(true);

		const merged = mergeSubagentLimits({
			maxTurns: 999,
			maxToolCalls: 999,
			timeoutMs: 10,
			maxConcurrentSubagents: 99,
		});
		expect(merged.maxTurns).toBe(10);
		expect(merged.maxToolCalls).toBe(20);
		expect(merged.timeoutMs).toBe(500);
		expect(merged.maxConcurrentSubagents).toBe(4);

		const prompt = buildSubagentSystemPrompt("verifier", ["file_read", "grep"]);
		expect(prompt).toContain("VERDICT: PASS | FAIL | PARTIAL");
		expect(prompt).toContain("ROLE_MISMATCH");

		const dummyTool = (name: string, replay: "safe" | "never" = "safe", requiresApproval = false) => ({
			tool: {
				name,
				label: name,
				description: name,
				replay,
				parameters: { type: "object", properties: {} } as any,
				execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
			},
			replay,
			requiresApproval,
		});
		const eligible = resolveEligibleSubagentTools([
			dummyTool("file_read"),
			dummyTool("grep"),
			dummyTool("shell", "never", true),
			dummyTool("file_write", "never", true),
			dummyTool("run_code", "safe", false),
			dummyTool("subagent", "safe", false),
			dummyTool("memory_search", "safe", false),
			dummyTool("file_list", "never", false),
			dummyTool("calculate", "safe", true),
		]);
		expect([...eligible.keys()].sort()).toEqual(["file_read", "grep"]);
	});

	it("runs full multi-turn composite task: Secretary -> Worker -> run_code(glob+grep+file_read+calculate) -> subagent(explore+verifier) with zero memory/secretary leak", async () => {
		const root = makeTempDir("mb-comp-");
		const readDir = path.join(root, "docs");
		const writeDir = path.join(root, "out");
		fs.mkdirSync(readDir, { recursive: true });
		fs.mkdirSync(writeDir, { recursive: true });

		fs.writeFileSync(path.join(readDir, "alpha.md"), "# Alpha\nBUDGET: 1200\nTAG: verify-me\n", "utf8");
		fs.writeFileSync(path.join(readDir, "beta.md"), "# Beta\nBUDGET: 3800\nTAG: verify-me\n", "utf8");
		fs.writeFileSync(
			path.join(readDir, "notes.pdf"),
			buildSyntheticPdf(["PDF-FACT-VALUE: 900", "Page 2 note"]),
			"utf8",
		);
		// Tiny valid 1x1 PNG
		const png1x1 = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
			"base64",
		);
		fs.writeFileSync(path.join(readDir, "diagram.png"), png1x1);

		const SECRET_MEMORY_MARKER = "SECRET_PREF_NEVER_LEAK_TO_SUBAGENT_7788";
		const observedRoleTools: Array<{ role: string; tools: string[]; systemText: string; inputText: string }> = [];

		const gw = await startMockGateway((req) => {
			const isSec = req.toolNames.includes("session_create");
			const isSubExplore = req.systemText.includes("role=explore");
			const isSubVerifier = req.systemText.includes("role=verifier");
			const role = isSec ? "secretary" : isSubExplore ? "explore" : isSubVerifier ? "verifier" : "worker";
			observedRoleTools.push({ role, tools: req.toolNames, systemText: req.systemText, inputText: req.inputText });

			if (isSec) {
				const userMsgsText = (Array.isArray(req.body.input) ? req.body.input : [])
					.filter((x: any) => x?.role === "user")
					.map((x: any) => JSON.stringify(x.content ?? ""))
					.join("\n");
				if (userMsgsText.includes("CHILD_SESSION_UPDATE")) {
					if (!hasToolOutput(req, "session_read")) {
						const match = /"childSessionId":"([^"]+)"/.exec(userMsgsText);
						return { kind: "tools", calls: [{ name: "session_read", args: { sessionId: match?.[1] ?? "" } }] };
					}
					return {
						kind: "text",
						text: "已收到并核对 Worker 交付：总预算 5000，PDF 含 900，经 explore 与 verifier 复核。",
					};
				}
				if (!hasToolOutput(req, "session_create")) {
					return {
						kind: "tools",
						calls: [
							{
								name: "session_create",
								args: {
									title: "复合核验任务",
									task: "用 run_code 批量调用 glob/grep/file_read/calculate 汇总预算，再调 explore 与 verifier 子代理核验并说明依据与限制。",
								},
							},
						],
					};
				}
				return { kind: "text", text: "已委派独立 Worker 执行复合分析。" };
			}

			if (isSubExplore) {
				if (!hasToolOutput(req, "glob")) {
					return { kind: "tools", calls: [{ name: "glob", args: { pattern: "*.md" } }] };
				}
				if (!hasToolOutput(req, "grep")) {
					return { kind: "tools", calls: [{ name: "grep", args: { pattern: "BUDGET:" } }] };
				}
				if (!hasToolOutput(req, "file_read")) {
					return { kind: "tools", calls: [{ name: "file_read", args: { path: "notes.pdf", pages: "1" } }] };
				}
				const pdfText = getLatestToolOutputText(req, "file_read");
				return {
					kind: "text",
					text: `Summary: Located alpha.md, beta.md and notes.pdf.\nEvidence: alpha.md:2 BUDGET: 1200; beta.md:2 BUDGET: 3800; notes.pdf page 1 contains ${pdfText.includes("PDF-FACT-VALUE: 900") ? "PDF-FACT-VALUE: 900" : "missing"}.\nLimitations: read-only scope.`,
				};
			}

			if (isSubVerifier) {
				if (!hasToolOutput(req, "file_read")) {
					return { kind: "tools", calls: [{ name: "file_read", args: { path: "alpha.md" } }] };
				}
				return {
					kind: "text",
					text: "Checks performed: cross-checked alpha.md and claim 5000.\nEvidence: alpha.md:2 BUDGET: 1200.\nFindings: none critical.\nLimitations: did not execute shell.\nVERDICT: PASS",
				};
			}

			// Worker flow: 1) run_code batch -> 2) subagent(explore) -> 3) subagent(verifier) -> 4) final report
			if (!hasToolOutput(req, "run_code")) {
				return {
					kind: "tools",
					calls: [
						{
							name: "run_code",
							args: {
								description: "Batch glob + grep + file_read + calculate inside QuickJS",
								code: `
									const g = await tools.glob({ pattern: "*.md" });
									const hits = await tools.grep({ pattern: "BUDGET:" });
									const a = await tools.file_read({ path: "alpha.md" });
									const b = await tools.file_read({ path: "beta.md" });
									const nums = (hits.text.match(/BUDGET:\\s*(\\d+)/g) || []).map(s => Number(s.split(":")[1].trim()));
									const calc = await tools.calculate({ expression: nums.join(" + ") });
									let deniedSub = null;
									try { await tools.subagent({ role: "explore", task: "escape" }); } catch (e) { deniedSub = String(e); }
									return { globOk: g.ok, grepOk: hits.ok, hasAlpha: a.text.includes("1200"), hasBeta: b.text.includes("3800"), sumText: calc.text, deniedSub };
								`,
							},
						},
					],
				};
			}
			if (countToolOutputs(req, "subagent") === 0) {
				const rcOut = getLatestToolOutputText(req, "run_code");
				if (!rcOut.includes('"globOk":true') || !rcOut.includes('"grepOk":true') || !rcOut.includes("5000")) {
					return { kind: "error", status: 500, message: `Unexpected run_code output: ${rcOut}` };
				}
				return {
					kind: "tools",
					calls: [
						{
							name: "subagent",
							args: {
								role: "explore",
								task: "Verify markdown files and read notes.pdf page 1 for PDF-FACT-VALUE.",
								allowedTools: ["glob", "grep", "file_read", " file_read "],
							},
						},
					],
				};
			}
			if (countToolOutputs(req, "subagent") === 1) {
				const expOut = getLatestToolOutputText(req, "subagent");
				if (!expOut.includes("PDF-FACT-VALUE: 900")) {
					return { kind: "error", status: 500, message: `Unexpected explore output: ${expOut}` };
				}
				return {
					kind: "tools",
					calls: [
						{
							name: "subagent",
							args: {
								role: "verifier",
								task: "Independently check alpha.md budget matches 1200 and total 5000.",
								acceptance: "Source path and line cited; VERDICT present.",
							},
						},
					],
				};
			}
			const verOut = getLatestToolOutputText(req, "subagent");
			if (!verOut.includes("VERDICT: PASS")) {
				return { kind: "error", status: 500, message: `Unexpected verifier output: ${verOut}` };
			}
			return {
				kind: "text",
				text: "复合任务完成：QuickJS 聚合 1200+3800=5000；explore 子代理核实 notes.pdf 含 PDF-FACT-VALUE: 900；verifier 结论 VERDICT: PASS。限制：只读复核未修改文件。",
			};
		});

		const modelBundle = await buildHostModelBundle({
			baseUrl: gw.baseUrl,
			modelId: "mock-model",
			api: "openai-responses",
			apiKeyEnv: "OPENAI_API_KEY",
			noApiKey: true,
			supportsVision: true,
		});
		const host = await openSecretaryHost({
			dbPath: path.join(root, "buddy.sqlite"),
			sessionId: "sec-main",
			modelBundle,
			allowDirs: [readDir],
			allowWriteDirs: [writeDir],
			skillDirs: resolveBuiltinSkillsDir() ? [resolveBuiltinSkillsDir()!] : [],
			enableWeb: true,
			webFetchFn: async () =>
				new Response("<html><body><p>ok-web</p></body></html>", {
					status: 200,
					headers: { "content-type": "text/html" },
				}),
			webResolveHost: async () => ["93.184.216.34"],
			enableShell: true,
			enableRunCode: true,
			enableSubagent: true,
		});
		handles.push(host);

		// Seed a secret secretary memory that must NEVER leak into subagents.
		host.memoryStore.upsert(
			{ key: "pref.secret", kind: "preference", title: "Secret", content: SECRET_MEMORY_MARKER, pinned: true },
			{ sourceSessionId: host.secretary.id, sourceRunId: "seed", acceptEventId: 0 },
		);

		host.coordinator.sendUserMessage(host.secretary.id, "请核验目录预算与 PDF 内容。");

		try {
			await waitFor(
				() => {
					const runs = host.runtime.listRuns(host.secretary.id);
					return runs.length >= 2 && runs[runs.length - 1].status === "completed";
				},
				20_000,
				"secretary final review run",
			);
		} catch (err) {
			const debugWorkers = host.runtime.listSessions({ parentSessionId: host.secretary.id }).map((s) => ({
				id: s.id,
				role: s.role,
				runs: host.runtime
					.listRuns(s.id)
					.map((r) => ({ status: r.status, err: r.errorSummary, result: r.resultText?.slice(0, 200) })),
				lastToolRes: host.runtime
					.getHistory(s.id)
					.filter((m) => m.role === "toolResult")
					.map((m) => JSON.stringify(m.message).slice(0, 260)),
			}));
			throw new Error(
				`${String(err)}\nSEC_RUNS=${JSON.stringify(host.runtime.listRuns(host.secretary.id).map((r) => ({ status: r.status, err: r.errorSummary })))}\nWORKERS=${JSON.stringify(debugWorkers)}\nROLES=${JSON.stringify(observedRoleTools.map((x) => x.role))}`,
			);
		}

		// 1. Secretary holds ZERO execution tools.
		const secReqs = observedRoleTools.filter((r) => r.role === "secretary");
		expect(secReqs.length).toBeGreaterThanOrEqual(2);
		for (const sr of secReqs) {
			for (const forbidden of [
				"file_read",
				"glob",
				"grep",
				"shell",
				"run_code",
				"subagent",
				"web_fetch",
				"file_write",
				"file_patch",
			]) {
				expect(sr.tools).not.toContain(forbidden);
			}
		}

		// 2. Worker holds all 7 capability tool groups.
		const workerReqs = observedRoleTools.filter((r) => r.role === "worker");
		expect(workerReqs.length).toBeGreaterThanOrEqual(3);
		for (const needed of [
			"glob",
			"grep",
			"file_read",
			"file_write",
			"file_patch",
			"calculate",
			"shell",
			"run_code",
			"subagent",
			"web_fetch",
			"web_search",
			"skill_read",
		]) {
			expect(workerReqs[0].tools).toContain(needed);
		}

		// 3. Explore & Verifier subagents ran real multi-turn loops with ONLY read-only subset, ZERO leak.
		const exploreReqs = observedRoleTools.filter((r) => r.role === "explore");
		const verifierReqs = observedRoleTools.filter((r) => r.role === "verifier");
		expect(exploreReqs.length).toBeGreaterThanOrEqual(4); // glob -> grep -> file_read(pdf) -> final
		expect(verifierReqs.length).toBeGreaterThanOrEqual(2); // file_read -> final

		for (const er of exploreReqs) {
			expect(er.tools.sort()).toEqual(["file_read", "glob", "grep"]); // narrowed by allowedTools + deduped!
			expect(er.systemText).not.toContain(SECRET_MEMORY_MARKER);
			expect(er.inputText).not.toContain(SECRET_MEMORY_MARKER);
		}
		for (const vr of verifierReqs) {
			for (const forbidden of [
				"subagent",
				"shell",
				"run_code",
				"file_write",
				"file_patch",
				"ask_user",
				"memory_search",
				"session_create",
				"history_read",
			]) {
				expect(vr.tools).not.toContain(forbidden);
			}
			expect(vr.systemText).not.toContain(SECRET_MEMORY_MARKER);
			expect(vr.inputText).not.toContain(SECRET_MEMORY_MARKER);
		}

		// 4. Internal subagents are persisted with role="subagent" and do NOT pollute top-level workers.
		const topWorkers = host.runtime.listSessions({ parentSessionId: host.secretary.id, role: "worker" });
		expect(topWorkers).toHaveLength(1);
		const subSessions = host.runtime.listSessions({ parentSessionId: topWorkers[0].id, role: "subagent" });
		expect(subSessions).toHaveLength(2);
		for (const ss of subSessions) {
			const runs = host.runtime.listRuns(ss.id);
			expect(runs).toHaveLength(1);
			expect(runs[0].status).toBe("completed");
			expect(runs[0].providerRequestsUsed).toBeGreaterThanOrEqual(2);
			expect(runs[0].toolCallsUsed).toBeGreaterThanOrEqual(1);
		}

		// 5. No CHILD_SESSION_UPDATE notice ever referenced a subagent sessionId.
		const secRuns = host.runtime.listRuns(host.secretary.id);
		const subIds = new Set(subSessions.map((s) => s.id));
		for (const r of secRuns) {
			for (const sid of subIds) {
				expect(r.promptText).not.toContain(sid);
			}
		}

		// 6. Nested run_code audit rows exist on the worker run (glob, grep, file_read, calculate).
		const workerExecs = host.runtime.getToolExecutions(topWorkers[0].id);
		const subCallNames = workerExecs.filter((e) => e.toolCallId.includes(":sub:")).map((e) => e.toolName);
		expect(subCallNames).toEqual(expect.arrayContaining(["glob", "grep", "file_read", "calculate"]));
	}, 25_000);

	it("rejects forbidden allowedTools, non-worker nesting, quota overflow, and enforces shared host concurrency without deadlock", async () => {
		const root = makeTempDir("mb-guards-");
		const readDir = path.join(root, "docs");
		fs.mkdirSync(readDir, { recursive: true });
		fs.writeFileSync(path.join(readDir, "a.txt"), "hello", "utf8");

		let releaseSlowSubagent!: () => void;
		const slowGate = new Promise<void>((r) => {
			releaseSlowSubagent = r;
		});
		let slowCalls = 0;

		const gw = await startMockGateway(async (req) => {
			if (req.systemText.includes("role=explore")) {
				if (req.inputText.includes("HOLD_OPEN")) {
					slowCalls++;
					await slowGate;
					return { kind: "text", text: `Done holding ${slowCalls}` };
				}
				return { kind: "text", text: "Quick explore done." };
			}
			// Worker A/B concurrency & guard test
			if (req.inputText.includes("CONCURRENT_HOLD")) {
				if (!hasToolOutput(req, "subagent")) {
					return { kind: "tools", calls: [{ name: "subagent", args: { role: "explore", task: "HOLD_OPEN" } }] };
				}
				return { kind: "text", text: `Worker finished: ${getLatestToolOutputText(req, "subagent")}` };
			}
			if (req.inputText.includes("FORBIDDEN_TEST")) {
				if (countToolOutputs(req, "subagent") === 0) {
					return {
						kind: "tools",
						calls: [{ name: "subagent", args: { role: "explore", task: "Try shell", allowedTools: ["shell"] } }],
					};
				}
				if (countToolOutputs(req, "subagent") === 1) {
					return {
						kind: "tools",
						calls: [{ name: "subagent", args: { role: "explore", task: "First ok" } }],
					};
				}
				if (countToolOutputs(req, "subagent") === 2) {
					return {
						kind: "tools",
						calls: [{ name: "subagent", args: { role: "explore", task: "Second quota fail" } }],
					};
				}
				return { kind: "text", text: `Guard results checked: ${getLatestToolOutputText(req, "subagent")}` };
			}
			return { kind: "text", text: "ok" };
		});

		const modelBundle = await buildHostModelBundle({
			baseUrl: gw.baseUrl,
			modelId: "mock-model",
			api: "openai-responses",
			apiKeyEnv: "OPENAI_API_KEY",
			noApiKey: true,
		});
		const host = await openSecretaryHost({
			dbPath: path.join(root, "buddy.sqlite"),
			sessionId: "sec-g",
			modelBundle,
			allowDirs: [readDir],
			allowWriteDirs: [],
			enableShell: true,
			enableRunCode: true,
			enableSubagent: true,
			maxConcurrentRuns: 3, // maxChildConcurrentRuns = 2
			maxConcurrentSubagents: 2,
			maxSubagentsPerParentRun: 1,
		});
		handles.push(host);

		// Direct bridge call from Secretary session MUST fail closed!
		const secRun = host.runtime.submit(host.secretary.id, "seed", { inputKind: "user" });
		await waitFor(() => host.runtime.getRun(host.secretary.id, secRun.runId)?.status === "completed");
		const bridge = host.runtime.createSubagentBridge();
		const secAttempt = bridge.beginSubagentRun({
			parentSessionId: host.secretary.id,
			parentRunId: secRun.runId,
			role: "explore",
			title: "illegal",
			promptText: "illegal",
			maxTurns: 2,
			maxToolCalls: 2,
			maxSubagentsPerParentRun: 4,
		});
		expect(secAttempt.ok).toBe(false);
		if (!secAttempt.ok) expect(secAttempt.code).toBe("SUBAGENT_NESTING_FORBIDDEN");

		// Two concurrent Workers BOTH run subagent simultaneously WITHOUT deadlocking!
		const w1 = host.runtime.createSession({
			id: "wrk-1",
			role: "worker",
			parentSessionId: host.secretary.id,
			...{
				tools: host.runtime ? undefined : [],
			},
		});
		// Rebind both workers cleanly through coordinator.
		const w2 = host.runtime.createSession({
			id: "wrk-2",
			role: "worker",
			parentSessionId: host.secretary.id,
		});
		host.coordinator.ensureSecretarySession({ id: host.secretary.id });

		const r1 = host.runtime.submit(w1.id, "CONCURRENT_HOLD", { inputKind: "user" });
		const r2 = host.runtime.submit(w2.id, "CONCURRENT_HOLD", { inputKind: "user" });

		await waitFor(() => slowCalls === 2, 10_000, "both subagents running concurrently");

		// While both subagent slots are occupied, Secretary remains unstarved!
		const secDuring = host.runtime.submit(host.secretary.id, "ping during workers", { inputKind: "user" });
		await waitFor(
			() => host.runtime.getRun(host.secretary.id, secDuring.runId)?.status === "completed",
			5_000,
			"secretary not starved",
		);

		releaseSlowSubagent();
		await waitFor(() => host.runtime.getRun(w1.id, r1.runId)?.status === "completed", 10_000, "worker 1 done");
		await waitFor(() => host.runtime.getRun(w2.id, r2.runId)?.status === "completed", 10_000, "worker 2 done");

		// Verify forbidden allowedTools & per-run quota cap.
		const w3 = host.runtime.createSession({ id: "wrk-3", role: "worker", parentSessionId: host.secretary.id });
		host.coordinator.ensureSecretarySession({ id: host.secretary.id });
		const r3 = host.runtime.submit(w3.id, "FORBIDDEN_TEST", { inputKind: "user" });
		await waitFor(() => host.runtime.getRun(w3.id, r3.runId)?.status === "completed", 10_000, "worker 3 guard test");
		const w3Results = host.runtime
			.getHistory(w3.id)
			.filter((m) => m.role === "toolResult")
			.map((m) => JSON.stringify(m.message));
		expect(w3Results[0]).toContain("SUBAGENT_TOOL_FORBIDDEN");
		expect(w3Results[1]).toContain("Quick explore done.");
		expect(w3Results[2]).toContain("SUBAGENT_RUN_QUOTA_EXCEEDED");
	});

	it("handles cancel propagation, timeout, steer stale warning, ROLE_MISMATCH, length truncation, and restart recovery", async () => {
		const root = makeTempDir("mb-edge-");
		const readDir = path.join(root, "docs");
		fs.mkdirSync(readDir, { recursive: true });
		fs.writeFileSync(path.join(readDir, "f.txt"), "data", "utf8");

		let markInFlight!: () => void;
		const inFlight = new Promise<void>((r) => {
			markInFlight = r;
		});
		let releaseSteerGate!: () => void;
		const steerGate = new Promise<void>((r) => {
			releaseSteerGate = r;
		});

		const gw = await startMockGateway(async (req) => {
			if (req.systemText.includes("role=explore")) {
				if (req.inputText.includes("CANCEL_ME")) {
					markInFlight();
					return { kind: "hang", delayMs: 20_000, thenText: "should-never-complete" };
				}
				if (req.inputText.includes("TIMEOUT_ME")) {
					return { kind: "hang", delayMs: 10_000, thenText: "too-late" };
				}
				if (req.inputText.includes("STEER_ME")) {
					await steerGate;
					return { kind: "text", text: "Based on old instructions." };
				}
				if (req.inputText.includes("MISMATCH_ME")) {
					return { kind: "text", text: "ROLE_MISMATCH: Requires editing a file." };
				}
				if (req.inputText.includes("TRUNCATE_ME")) {
					return { kind: "text", text: "Partial cut off text", stopReason: "length" };
				}
				return { kind: "text", text: "ok" };
			}
			if (req.inputText.includes("DO_CANCEL")) {
				return { kind: "tools", calls: [{ name: "subagent", args: { role: "explore", task: "CANCEL_ME" } }] };
			}
			if (req.inputText.includes("DO_TIMEOUT")) {
				if (!hasToolOutput(req, "subagent")) {
					return {
						kind: "tools",
						calls: [{ name: "subagent", args: { role: "explore", task: "TIMEOUT_ME", timeoutMs: 500 } }],
					};
				}
				return { kind: "text", text: `After timeout: ${getLatestToolOutputText(req, "subagent")}` };
			}
			if (req.inputText.includes("DO_STEER")) {
				if (!hasToolOutput(req, "subagent")) {
					return { kind: "tools", calls: [{ name: "subagent", args: { role: "explore", task: "STEER_ME" } }] };
				}
				return { kind: "text", text: `After steer: ${getLatestToolOutputText(req, "subagent")}` };
			}
			if (req.inputText.includes("DO_MISMATCH")) {
				if (!hasToolOutput(req, "subagent")) {
					return { kind: "tools", calls: [{ name: "subagent", args: { role: "explore", task: "MISMATCH_ME" } }] };
				}
				return { kind: "text", text: `After mismatch: ${getLatestToolOutputText(req, "subagent")}` };
			}
			if (req.inputText.includes("DO_TRUNCATE")) {
				if (!hasToolOutput(req, "subagent")) {
					return { kind: "tools", calls: [{ name: "subagent", args: { role: "explore", task: "TRUNCATE_ME" } }] };
				}
				return { kind: "text", text: `After truncate: ${getLatestToolOutputText(req, "subagent")}` };
			}
			return { kind: "text", text: "ok" };
		});

		const dbPath = path.join(root, "buddy.sqlite");
		const modelBundle = await buildHostModelBundle({
			baseUrl: gw.baseUrl,
			modelId: "mock-model",
			api: "openai-responses",
			apiKeyEnv: "OPENAI_API_KEY",
			noApiKey: true,
		});
		const host = await openSecretaryHost({
			dbPath,
			sessionId: "sec-edge",
			modelBundle,
			allowDirs: [readDir],
			allowWriteDirs: [],
			enableSubagent: true,
		});
		handles.push(host);

		const makeWorker = (id: string) => {
			const w = host.runtime.createSession({ id, role: "worker", parentSessionId: host.secretary.id });
			host.coordinator.ensureSecretarySession({ id: host.secretary.id });
			return w;
		};

		// 1. Cancellation propagation
		const wCancel = makeWorker("wrk-cancel");
		const rCancel = host.runtime.submit(wCancel.id, "DO_CANCEL", { inputKind: "user" });
		await inFlight;
		await waitFor(() => host.runtime.listSessions({ parentSessionId: wCancel.id, role: "subagent" }).length === 1);
		host.runtime.stopRun(wCancel.id, rCancel.runId);
		await waitFor(
			() => host.runtime.getRun(wCancel.id, rCancel.runId)?.status === "cancelled",
			10_000,
			"cancel worker",
		);
		const cancelSub = host.runtime.listSessions({ parentSessionId: wCancel.id, role: "subagent" })[0];
		expect(host.runtime.getRun(cancelSub.id, host.runtime.listRuns(cancelSub.id)[0].id)?.status).toBe("cancelled");

		// 2. Timeout
		const wTime = makeWorker("wrk-timeout");
		const rTime = host.runtime.submit(wTime.id, "DO_TIMEOUT", { inputKind: "user" });
		await waitFor(() => host.runtime.getRun(wTime.id, rTime.runId)?.status === "completed", 10_000, "timeout worker");
		const timeSubRes = JSON.stringify(
			host.runtime.getHistory(wTime.id).find((m) => m.role === "toolResult")?.message,
		);
		expect(timeSubRes).toContain("SUBAGENT_TIMEOUT");

		// 3. Mid-run steer warning
		const wSteer = makeWorker("wrk-steer");
		const rSteer = host.runtime.submit(wSteer.id, "DO_STEER", { inputKind: "user" });
		await waitFor(() => host.runtime.listSessions({ parentSessionId: wSteer.id, role: "subagent" }).length === 1);
		const steered = host.runtime.steer(wSteer.id, "Changed scope: only inspect beta.md!", rSteer.runId);
		expect(steered.accepted).toBe(true);
		releaseSteerGate();
		await waitFor(() => host.runtime.getRun(wSteer.id, rSteer.runId)?.status === "completed", 10_000, "steer worker");
		const steerSubRes = JSON.stringify(
			host.runtime.getHistory(wSteer.id).find((m) => m.role === "toolResult")?.message,
		);
		expect(steerSubRes).toContain("parent_steered_during_run");

		// 4. ROLE_MISMATCH
		const wMis = makeWorker("wrk-mis");
		const rMis = host.runtime.submit(wMis.id, "DO_MISMATCH", { inputKind: "user" });
		await waitFor(() => host.runtime.getRun(wMis.id, rMis.runId)?.status === "completed", 10_000, "mismatch worker");
		const misSubRes = JSON.stringify(host.runtime.getHistory(wMis.id).find((m) => m.role === "toolResult")?.message);
		expect(misSubRes).toContain("ROLE_MISMATCH");

		// 5. Length truncation fails cleanly
		const wTr = makeWorker("wrk-tr");
		const rTr = host.runtime.submit(wTr.id, "DO_TRUNCATE", { inputKind: "user" });
		await waitFor(() => host.runtime.getRun(wTr.id, rTr.runId)?.status === "completed", 10_000, "trunc worker");
		const trSubRes = JSON.stringify(host.runtime.getHistory(wTr.id).find((m) => m.role === "toolResult")?.message);
		expect(trSubRes).toContain("OUTPUT_TRUNCATED");

		// 6. Restart recovery marks orphaned subagent running row as interrupted.
		const orphanBridge = host.runtime.createSubagentBridge();
		const fakeW = makeWorker("wrk-orphan");
		const fakeR = host.runtime.submit(fakeW.id, "DO_ORPHAN_HOLD", { inputKind: "user" });
		await waitFor(() => host.runtime.getRun(fakeW.id, fakeR.runId)?.status === "completed");
		// Manually simulate an orphaned running subagent row in SQLite via Runtime store directly after closing.
		await host.close();
		handles.pop();
		const reopened = openRuntime({ dbPath, models: modelBundle.models, defaultModel: modelBundle.model });
		const fakeSub = reopened.runtime.createSession({ id: "sub-orphan", role: "subagent", parentSessionId: fakeW.id });
		const db = reopened.runtime.getDatabase();
		db.prepare(
			`INSERT INTO runs (id, session_id, epoch, status, prompt_text, turns_used, tool_calls_used, max_turns, max_tool_calls, cancel_requested, input_kind, created_at, started_at, updated_at)
			 VALUES (?, ?, 1, 'running', 'orphan', 0, 0, 4, 4, 0, 'notice', ?, ?, ?)`,
		).run("srun-orphan", fakeSub.id, Date.now(), Date.now(), Date.now());
		const rec = reopened.runtime.recover();
		expect(rec.interruptedRuns).toBeGreaterThanOrEqual(1);
		expect(reopened.runtime.getRun(fakeSub.id, "srun-orphan")?.status).toBe("interrupted");
		expect(typeof orphanBridge.beginSubagentRun).toBe("function");
		await reopened.runtime.close();
	});

	it("revokes web_fetch live inside an already-running subagent and persists Shell/Web toggles through DesktopController", async () => {
		const root = makeTempDir("mb-live-rev-");
		const readDir = path.join(root, "ro");
		const userDataDir = path.join(root, "ud");
		fs.mkdirSync(readDir, { recursive: true });
		fs.mkdirSync(userDataDir, { recursive: true });
		fs.writeFileSync(path.join(readDir, "hello.txt"), "hi", "utf8");

		let webEnabled = true;
		let fetchCount = 0;
		let oldParamRejected = false;

		const gw = await startMockGateway((req) => {
			if (req.systemText.includes("role=explore")) {
				if (countToolOutputs(req, "web_fetch") === 0) {
					return { kind: "tools", calls: [{ name: "web_fetch", args: { url: "https://example.com/1" } }] };
				}
				if (countToolOutputs(req, "web_fetch") === 1 && countToolOutputs(req, "web_search") === 0) {
					return { kind: "tools", calls: [{ name: "web_search", args: { query: "test", maxResults: 3 } }] };
				}
				if (countToolOutputs(req, "web_fetch") === 1 && countToolOutputs(req, "web_search") === 1) {
					const wsOut = getLatestToolOutputText(req, "web_search");
					oldParamRejected = wsOut.includes("Validation failed") || wsOut.includes("unknown");
					webEnabled = false; // Simulate live kill-switch flipped mid-subagent!
					return { kind: "tools", calls: [{ name: "web_fetch", args: { url: "https://example.com/2" } }] };
				}
				return { kind: "text", text: `Second fetch result: ${getLatestToolOutputText(req, "web_fetch")}` };
			}
			if (req.inputText.includes("CHECK_REV")) {
				if (!hasToolOutput(req, "subagent")) {
					return {
						kind: "tools",
						calls: [{ name: "subagent", args: { role: "explore", task: "Fetch two URLs" } }],
					};
				}
				return { kind: "text", text: getLatestToolOutputText(req, "subagent") };
			}
			return { kind: "text", text: "ok" };
		});

		const modelBundle = await buildHostModelBundle({
			baseUrl: gw.baseUrl,
			modelId: "mock-model",
			api: "openai-responses",
			apiKeyEnv: "OPENAI_API_KEY",
			noApiKey: true,
		});
		const host = await openSecretaryHost({
			dbPath: path.join(root, "rev.sqlite"),
			sessionId: "sec-rev",
			modelBundle,
			allowDirs: [readDir],
			allowWriteDirs: [],
			enableWeb: true,
			isWebEnabled: () => webEnabled,
			webFetchFn: async () => {
				fetchCount++;
				return new Response("<html><body>public-page</body></html>", {
					status: 200,
					headers: { "content-type": "text/html" },
				});
			},
			webResolveHost: async () => ["93.184.216.34"],
			enableSubagent: true,
		});
		handles.push(host);

		const w = host.runtime.createSession({ id: "wrk-rev", role: "worker", parentSessionId: host.secretary.id });
		host.coordinator.ensureSecretarySession({ id: host.secretary.id });
		const r = host.runtime.submit(w.id, "CHECK_REV", { inputKind: "user" });
		await waitFor(() => host.runtime.getRun(w.id, r.runId)?.status === "completed", 10_000, "live revoke worker");
		expect(fetchCount).toBe(1);
		expect(oldParamRejected).toBe(true);
		const subRes = JSON.stringify(host.runtime.getHistory(w.id).find((m) => m.role === "toolResult")?.message);
		expect(subRes).toContain("WEB_DISABLED");

		// DesktopController persistence check for Shell + run_code + Web + supportsVision.
		const ctrl1 = new DesktopController({
			userDataDir,
			onPush: () => {},
			webFetchFn: async () => new Response("ok", { status: 200 }),
			webResolveHost: async () => ["93.184.216.34"],
		});
		await ctrl1.init();
		const saveRes = await ctrl1.saveConfig({
			baseUrl: gw.baseUrl,
			modelId: "mock-model",
			api: "openai-responses",
			authMode: "keyless",
			readDirs: [readDir],
			shellEnabled: true,
			codeExecutionEnabled: true,
			webEnabled: true,
			webAllowedDomains: ["example.com"],
			supportsVision: true,
		});
		expect(saveRes.ok).toBe(true);
		await ctrl1.dispose();

		const ctrl2 = new DesktopController({ userDataDir, onPush: () => {} });
		await ctrl2.init();
		const caps2 = await ctrl2.getCapabilities();
		expect(caps2.shellEnabled).toBe(true);
		expect(caps2.codeExecutionEnabled).toBe(true);
		expect(caps2.web.enabled).toBe(true);
		expect(caps2.web.allowedDomains).toEqual(["example.com"]);
		expect(ctrl2.getSnapshot().config.supportsVision).toBe(true);
		await ctrl2.dispose();
	});
});
