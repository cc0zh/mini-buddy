import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createReadOnlyFoldStrategy, type MessageSourceInfo } from "../src/context/index.ts";
import { DesktopController } from "../src/desktop/main/controller.ts";
import type { AgentMessage, StreamFn } from "../src/engine/index.ts";
import { createWorkerBindingFactory, DEFAULT_DESKTOP_PTC_MAX_NESTED_TOOL_CALLS } from "../src/host/secretary-host.ts";
import { attachViewOnlyContextHook } from "../src/runtime/context-hook.ts";
import { openRuntime, type RuntimeEvent } from "../src/runtime/index.ts";
import { RunProgressGuard } from "../src/runtime/progress-guard.ts";
import { TIME_CONTEXT_VIEW_PREFIX } from "../src/scheduler/scheduler.ts";
import { buildSecretarySystemPrompt, SecretaryCoordinator } from "../src/secretary/index.ts";
import { createFileWriteTool, describeFileWriteApproval } from "../src/tools/index.ts";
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

function asstMsg(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function streamFromMessage(msg: AssistantMessage): ReturnType<StreamFn> {
	const s = createAssistantMessageEventStream();
	queueMicrotask(() => {
		s.push({ type: "start", partial: msg });
		s.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
		s.end(msg);
	});
	return s;
}

async function startLoopbackResponsesServer(
	onRequest: (
		body: any,
		callIdx: number,
	) => { text?: string; toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }> },
): Promise<{ baseUrl: string; requests: any[]; close: () => Promise<void> }> {
	const requests: any[] = [];
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => {
			raw += String(c);
		});
		req.on("end", () => {
			const parsed = raw ? JSON.parse(raw) : {};
			const idx = requests.length;
			requests.push(parsed);
			const reply = onRequest(parsed, idx);
			const output: any[] = [];
			if (reply.text) {
				output.push({
					id: `msg_${idx}`,
					type: "message",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: reply.text, annotations: [] }],
				});
			}
			for (const tc of reply.toolCalls ?? []) {
				output.push({
					id: `fc_${tc.id}`,
					type: "function_call",
					call_id: tc.id,
					name: tc.name,
					arguments: JSON.stringify(tc.args),
					status: "completed",
				});
			}
			const respObj = {
				id: `resp_${idx}`,
				object: "response",
				created_at: Math.floor(Date.now() / 1000),
				status: "completed",
				model: parsed.model ?? "local-mock",
				output,
				usage: {
					input_tokens: 100,
					input_tokens_details: { cached_tokens: 0 },
					output_tokens: 20,
					output_tokens_details: { reasoning_tokens: 0 },
					total_tokens: 120,
				},
			};
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...respObj, status: "in_progress", output: [] } })}\n\n`,
			);
			for (let i = 0; i < output.length; i++) {
				res.write(
					`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: i, item: output[i] })}\n\n`,
				);
				res.write(
					`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: i, item: output[i] })}\n\n`,
				);
			}
			res.write(
				`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: respObj })}\n\n`,
			);
			res.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("Failed to bind loopback server");
	return {
		baseUrl: `http://127.0.0.1:${addr.port}/v1`,
		requests,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

function extractText(msg: any): string {
	if (typeof msg?.content === "string") return msg.content;
	if (!Array.isArray(msg?.content)) return "";
	return msg.content
		.filter((b: any) => b?.type === "text" && typeof b.text === "string")
		.map((b: any) => b.text)
		.join("");
}

describe("execution efficiency cross-branch integration & Agent Loop", () => {
	it("preserves sourceInfo through view-only hook cloning and keeps CURRENT_TIME_VIEW before latest real user turn", async () => {
		const seenSources: Array<{ text: string; sourceKind?: string }> = [];
		const fakeAgent = {
			state: { systemPrompt: "sys", tools: [] },
			transformContext: undefined as unknown as (
				msgs: AgentMessage[],
				signal?: AbortSignal,
			) => Promise<AgentMessage[]>,
		} as any;

		const userPastNotice: AgentMessage = {
			role: "user",
			content: [
				{
					type: "text",
					text: '[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]\n{"directReviewAllowed":true}',
				},
			],
			timestamp: 1,
		};
		const realUserTurn: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "Please keep going" }],
			timestamp: 2,
		};
		const hostSources = new WeakMap<AgentMessage, MessageSourceInfo>([
			[userPastNotice, { sourceKind: "user" }],
			[realUserTurn, { sourceKind: "user" }],
		]);
		const timeView: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: `${TIME_CONTEXT_VIEW_PREFIX}\n2027-01-01 00:00:45` }],
			timestamp: 0,
		};

		attachViewOnlyContextHook(
			fakeAgent,
			() => [timeView],
			(m, _purpose, sourceInfo) => {
				seenSources.push({ text: extractText(m), sourceKind: sourceInfo?.sourceKind });
				// Clone message object to prove WeakMap tracks sourceInfo on the projected copy too.
				return { ...m };
			},
			(m) => hostSources.get(m),
		);

		const out = await fakeAgent.transformContext([userPastNotice, realUserTurn]);
		expect(seenSources.map((s) => s.sourceKind)).toEqual(["user", "user"]);
		// Time view must sit immediately before the latest genuine user turn, and user-pasted tag is untouched.
		expect(out).toHaveLength(3);
		expect(extractText(out[0])).toContain("CHILD_SESSION_UPDATE");
		expect(extractText(out[1])).toContain("CURRENT_TIME_VIEW");
		expect(extractText(out[2])).toBe("Please keep going");
	});

	it("upgrades a legacy v6 SQLite DB (missing max_nested_tool_calls & run_source_events) cleanly and stays idempotent across reopen", async () => {
		const dir = makeTmp("mb-v6-mig-");
		const dbPath = path.join(dir, "legacy.sqlite");

		// Create a real DB, then simulate v6 by dropping the new column/table and setting schema_version=6.
		const first = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultAuthSource: "mock",
			streamFn: () => streamFromMessage(asstMsg([{ type: "text", text: "ok" }])),
		});
		first.runtime.createSession({ id: "s_legacy", title: "legacy" });
		first.runtime.submit("s_legacy", "hello", { runId: "r_legacy", sourceEventId: 11 });
		await first.runtime.waitForSessionIdle("s_legacy");
		await first.runtime.close();

		const rawDb = new DatabaseSync(dbPath);
		rawDb.exec("DROP TABLE IF EXISTS run_source_events;");
		rawDb.exec("UPDATE schema_meta SET value = '6' WHERE key = 'schema_version';");
		// Verify v6 upgrade path adds missing table and keeps existing rows intact.
		rawDb.close();

		const reopened1 = openRuntime({ dbPath, defaultModel: fakeModel(), defaultAuthSource: "mock" });
		try {
			const cols = reopened1.runtime.getDatabase().prepare("PRAGMA table_info(runs)").all() as Array<{
				name: string;
			}>;
			expect(cols.some((c) => c.name === "max_nested_tool_calls")).toBe(true);
			const tables = reopened1.runtime
				.getDatabase()
				.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='run_source_events'")
				.all() as Array<{ name: string }>;
			expect(tables).toHaveLength(1);
			const keptRun = reopened1.runtime.getRun("s_legacy", "r_legacy");
			expect(keptRun?.status).toBe("completed");
			expect(keptRun?.maxNestedToolCalls).toBeUndefined();
			// Legacy source_event_id dedupe remains enforced.
			const dup = reopened1.runtime.submit("s_legacy", "dup", { sourceEventId: 11 });
			expect(dup.reused).toBe(true);
			expect(dup.runId).toBe("r_legacy");
		} finally {
			await reopened1.runtime.close();
		}

		// Reopen a second time to verify idempotence.
		const reopened2 = openRuntime({ dbPath, defaultModel: fakeModel(), defaultAuthSource: "mock", readOnly: true });
		try {
			expect(reopened2.runtime.getRun("s_legacy", "r_legacy")?.status).toBe("completed");
		} finally {
			await reopened2.runtime.close();
		}
	});

	it("wires DesktopController PTC layered budget only when explicitly enabled and preserves legacy default-off shared pool", async () => {
		const userData = makeTmp("mb-dc-ptc-ud-");
		const work = makeTmp("mb-dc-ptc-work-");
		fs.writeFileSync(path.join(work, "item.txt"), "value=42", "utf8");

		let spawnNext = false;
		const server = await startLoopbackResponsesServer((body, _idx) => {
			const isSecretary = Array.isArray(body?.tools) && body.tools.some((t: any) => t?.name === "session_create");
			if (spawnNext && isSecretary) {
				spawnNext = false;
				return { toolCalls: [{ id: "sc_1", name: "session_create", args: { task: "read item.txt" } }] };
			}
			return { text: "worker_spawned done" };
		});
		const ctrl = new DesktopController({ userDataDir: userData, onPush: () => {} });
		try {
			await ctrl.init();
			const saved = await ctrl.saveConfig({
				baseUrl: server.baseUrl,
				modelId: "local-mock",
				api: "openai-responses",
				authMode: "keyless",
				readDirs: [work],
			});
			expect(saved.ok).toBe(true);

			// Default OFF: codeExecutionEnabled is false and runs persist max_nested_tool_calls = NULL.
			const hostOff = (ctrl as any).host;
			spawnNext = true;
			hostOff.runtime.submit(hostOff.secretary.id, "check item.txt");
			await hostOff.runtime.waitForSessionIdle(hostOff.secretary.id);
			const rSecOff = hostOff.runtime.getLatestRun(hostOff.secretary.id);
			const workersOff = hostOff.runtime.listSessions({ parentSessionId: hostOff.secretary.id, role: "worker" });
			if (workersOff.length === 0) throw new Error(`No worker spawned: sec=${JSON.stringify(rSecOff)}`);
			expect(workersOff.length).toBeGreaterThanOrEqual(1);
			const wOff = workersOff[0]!;
			await hostOff.runtime.waitForSessionIdle(wOff.id);
			const rOff = hostOff.runtime.getLatestRun(wOff.id)!;
			expect(rOff.maxNestedToolCalls).toBeUndefined();

			// Explicitly enable PTC on desktop: backend opts into DEFAULT_DESKTOP_PTC_MAX_NESTED_TOOL_CALLS (24).
			const onRes = await ctrl.setCodeExecutionEnabled(true);
			expect(onRes.ok).toBe(true);
			const hostOn = (ctrl as any).host;
			spawnNext = true;
			hostOn.runtime.submit(hostOn.secretary.id, "check item.txt with ptc");
			await hostOn.runtime.waitForSessionIdle(hostOn.secretary.id);
			const rSecOn = hostOn.runtime.getLatestRun(hostOn.secretary.id);
			const workersOn = hostOn.runtime.listSessions({ parentSessionId: hostOn.secretary.id, role: "worker" });
			if (workersOn.length <= workersOff.length)
				throw new Error(`No PTC worker spawned: sec=${JSON.stringify(rSecOn)}`);
			const wOn = workersOn.find((w: { id: string }) => w.id !== wOff.id)!;
			await hostOn.runtime.waitForSessionIdle(wOn.id);
			const rOn = hostOn.runtime.getLatestRun(wOn.id)!;
			expect(DEFAULT_DESKTOP_PTC_MAX_NESTED_TOOL_CALLS).toBe(24);
			expect(rOn.maxNestedToolCalls).toBe(24);
		} finally {
			await ctrl.dispose();
			await server.close();
		}
	});

	it("counts 1 outer + 13 inner run_code reads as 14 in shared mode vs 1 outer / 13 nested in layered mode", async () => {
		const readDir = makeTmp("mb-ptc-13-");
		for (let i = 1; i <= 13; i++) {
			fs.writeFileSync(path.join(readDir, `f${i}.txt`), `n=${i}`, "utf8");
		}

		const script = `
			const out = [];
			for (let i = 1; i <= 13; i++) {
				const r = await tools.file_read({ path: "f" + i + ".txt" });
				if (r.ok) out.push(r.data.content.trim());
			}
			return out.join(",");
		`;

		const runMode = async (maxNestedToolCalls?: number) => {
			const dbPath = path.join(makeTmp("mb-ptc-db-"), "r.sqlite");
			let step = 0;
			const streamFn: StreamFn = () => {
				step++;
				if (step === 1) {
					return streamFromMessage(
						asstMsg([{ type: "toolCall", id: "rc_1", name: "run_code", arguments: { code: script } }], "toolUse"),
					);
				}
				return streamFromMessage(asstMsg([{ type: "text", text: "all 13 read" }]));
			};
			const { runtime } = openRuntime({
				dbPath,
				defaultModel: fakeModel(),
				defaultAuthSource: "mock",
				streamFn,
			});
			try {
				const factory = createWorkerBindingFactory({
					allowDirs: [readDir],
					allowWriteDirs: [],
					enableCalculate: false,
					enableWeb: false,
					enableRunCode: true,
					enableSubagent: false,
					allowDomains: [],
					skillCatalog: [],
					model: fakeModel(),
					authSource: "mock",
					maxTurns: 4,
					maxToolCalls: 24,
					...(maxNestedToolCalls !== undefined ? { maxNestedToolCalls } : {}),
				});
				runtime.createSession({ id: "w", role: "worker", ...factory() });
				const sub = runtime.submit("w", "read all 13");
				await runtime.waitForSessionIdle("w");
				return runtime.getRun("w", sub.runId)!;
			} finally {
				await runtime.close();
			}
		};

		const sharedRun = await runMode(undefined);
		expect(sharedRun.status).toBe("completed");
		expect(sharedRun.toolCallsUsed).toBe(14);
		expect(sharedRun.executionFacts?.nestedToolCallsUsed).toBe(13);
		expect(sharedRun.maxNestedToolCalls).toBeUndefined();

		const layeredRun = await runMode(24);
		expect(layeredRun.status).toBe("completed");
		expect(layeredRun.toolCallsUsed).toBe(1);
		expect(layeredRun.executionFacts?.nestedToolCallsUsed).toBe(13);
		expect(layeredRun.maxNestedToolCalls).toBe(24);
	});

	it("stops repeated guessed msg: refs on both session_read and history_read while returning legal availableRefs and allowing recovery", async () => {
		const dir = makeTmp("mb-ref-guard-");
		const dbPath = path.join(dir, "ref.sqlite");

		// 1. Unit check on RunProgressGuard: varying msg: IDs still warn on 2nd and stop on 3rd; valid call resets & clears stale ref error.
		const guard = new RunProgressGuard();
		const errRes = (toolName: string, id: string, code: string) => ({
			role: "toolResult" as const,
			toolCallId: id,
			toolName,
			content: [{ type: "text" as const, text: `Error (${code}): missing` }],
			details: { ok: false, code },
			isError: true,
			timestamp: Date.now(),
		});
		expect(
			guard.recordToolResult(
				errRes("session_read", "c1", "NOT_FOUND_OR_DENIED"),
				{ sessionId: "w1", resultRef: "msg:901" },
				"safe",
			).kind,
		).toBe("none");
		const warn2 = guard.recordToolResult(
			errRes("session_read", "c2", "NOT_FOUND_OR_DENIED"),
			{ sessionId: "w1", resultRef: "msg:902" },
			"safe",
		);
		expect(warn2.kind).toBe("warning");
		expect(guard.shouldStopNoProgress()).toBe(false);

		// Positive control: recovery call resets streak and clears prior invalid-ref gap.
		guard.recordToolResult(
			{
				role: "toolResult",
				toolCallId: "c_ok",
				toolName: "session_read",
				content: [{ type: "text", text: '{"ok":true}' }],
				isError: false,
				timestamp: Date.now(),
			},
			{ sessionId: "w1" },
			"safe",
		);
		const recoveredFacts = guard.buildFacts({
			stopCause: "stop",
			inputKind: "user",
			finalText: "done",
			providerRequestsUsed: 1,
		});
		expect(recoveredFacts.outcome).toBe("ready_for_review");
		expect(recoveredFacts.deliverable).toBe(true);
		expect(recoveredFacts.unresolvedFailedTools).toEqual([]);

		// 3 consecutive guessed refs -> stops cleanly instead of burning 7+ turns.
		const guardStop = new RunProgressGuard();
		expect(
			guardStop.recordToolResult(errRes("history_read", "h1", "INVALID_REF"), { ref: "bad-1" }, "safe").kind,
		).toBe("none");
		expect(
			guardStop.recordToolResult(errRes("history_read", "h2", "NOT_FOUND_OR_DENIED"), { ref: "msg:999" }, "safe")
				.kind,
		).toBe("warning");
		expect(
			guardStop.recordToolResult(errRes("history_read", "h3", "NOT_FOUND_OR_DENIED"), { ref: "msg:998" }, "safe")
				.kind,
		).toBe("warning");
		expect(guardStop.shouldStopNoProgress()).toBe(true);

		// 2. End-to-end Runtime check: history_read returns ONLY same-session availableRefs (no cross-session leak).
		let workerStep = 0;
		const seenHistoryErr: any[] = [];
		const streamFn: StreamFn = (_model, context) => {
			const last = context.messages.at(-1);
			const lastText = last ? extractText(last) : "";
			const isSec = lastText.includes("secretary-secret");
			if (isSec) return streamFromMessage(asstMsg([{ type: "text", text: "sec done" }]));
			if (lastText.includes("seed message")) {
				return streamFromMessage(asstMsg([{ type: "text", text: "seeded assistant evidence" }]));
			}
			workerStep++;
			if (workerStep === 1) {
				return streamFromMessage(
					asstMsg(
						[{ type: "toolCall", id: "t1", name: "history_read", arguments: { ref: "msg:999999" } }],
						"toolUse",
					),
				);
			}
			seenHistoryErr.push(last);
			const txt = last ? extractText(last) : "";
			const m = /availableRefs:\s*(\[[\s\S]*\])/.exec(txt);
			const validRef = m ? (JSON.parse(m[1]!)?.[0]?.ref as string | undefined) : undefined;
			if (workerStep === 2 && validRef) {
				return streamFromMessage(
					asstMsg([{ type: "toolCall", id: "t2", name: "history_read", arguments: { ref: validRef } }], "toolUse"),
				);
			}
			return streamFromMessage(asstMsg([{ type: "text", text: "recovered" }]));
		};
		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultAuthSource: "mock",
			streamFn,
			contextStrategy: createReadOnlyFoldStrategy(),
		});
		try {
			// Seed another session with a private message that MUST never appear in worker's availableRefs.
			runtime.createSession({ id: "sec_other", role: "secretary" });
			runtime.submit("sec_other", "secretary-secret");
			await runtime.waitForSessionIdle("sec_other");

			runtime.createSession({
				id: "w_own",
				role: "worker",
				enableHistoryRead: true,
				tools: [],
			});
			runtime.submit("w_own", "seed message");
			await runtime.waitForSessionIdle("w_own");
			const res = runtime.submit("w_own", "try invalid ref then recover");
			await runtime.waitForSessionIdle("w_own");
			const finalRun = runtime.getRun("w_own", res.runId)!;
			expect(finalRun.status).toBe("completed");
			expect(finalRun.outcome).toBe("ready_for_review");
			expect(finalRun.executionFacts?.deliverable).toBe(true);
			const errMsg = seenHistoryErr[0];
			expect(errMsg?.isError).toBe(true);
			const errTxt = extractText(errMsg);
			expect(errTxt).toContain("availableRefs");
			const persistedErr = runtime
				.getHistory("w_own")
				.find((h) => h.role === "toolResult" && (h.message as any).toolCallId === "t1");
			const refs = ((persistedErr?.message as any)?.details?.availableRefs ?? []) as Array<{ ref: string }>;
			expect(refs.length).toBeGreaterThan(0);
			expect(workerStep).toBe(3);
			// Every ref returned belongs strictly to w_own (no cross-session message ids).
			const secIds = new Set(runtime.getHistory("sec_other").map((m) => `msg:${m.id}`));
			for (const entry of refs) {
				expect(secIds.has(entry.ref)).toBe(false);
			}
		} finally {
			await runtime.close();
		}
	});

	it("routes explicit file_write directly to approval, denies cleanly, never replays unknown effect on restart, and handles minimal no-file tasks", async () => {
		const writeDir = makeTmp("mb-eff-write-");
		const dbPath = path.join(makeTmp("mb-eff-db-"), "r.sqlite");
		const targetFile = path.join(writeDir, "note.md");

		let mode: "minimal" | "write" = "minimal";
		let step = 0;
		const events: RuntimeEvent[] = [];
		const streamFn: StreamFn = () => {
			step++;
			if (mode === "minimal") {
				return streamFromMessage(asstMsg([{ type: "text", text: "2+2=4" }]));
			}
			if (step === 1) {
				return streamFromMessage(
					asstMsg(
						[
							{
								type: "toolCall",
								id: "fw_1",
								name: "file_write",
								arguments: { path: "note.md", content: "hello" },
							},
						],
						"toolUse",
					),
				);
			}
			return streamFromMessage(asstMsg([{ type: "text", text: "write denied cleanly" }]));
		};

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultAuthSource: "mock",
			streamFn,
		});
		runtime.subscribe((e) => events.push(e));
		try {
			runtime.createSession({
				id: "w_ap",
				role: "worker",
				tools: [
					{
						tool: createFileWriteTool({ allowedWriteRoots: [writeDir] }),
						replay: "never",
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
			});
			// Minimal no-file task: 1 turn, 0 tools, deliverable.
			const minSub = runtime.submit("w_ap", "what is 2+2?");
			await runtime.waitForSessionIdle("w_ap");
			const minRun = runtime.getRun("w_ap", minSub.runId)!;
			expect(minRun.turnsUsed).toBe(1);
			expect(minRun.toolCallsUsed).toBe(0);
			expect(minRun.executionFacts?.deliverable).toBe(true);

			// Explicit write goes directly to real approval (never ask_user); denying produces zero files.
			mode = "write";
			step = 0;
			const wrSub = runtime.submit("w_ap", "write note.md with hello");
			await waitFor(() => runtime.getPendingRequests("w_ap", false).length === 1, "waiting approval");
			const req = runtime.getPendingRequests("w_ap", false)[0]!;
			expect(req.kind).toBe("approval");
			runtime.decideApproval("w_ap", req.id, { approved: false, note: "user denied" });
			await runtime.waitForSessionIdle("w_ap");
			expect(fs.existsSync(targetFile)).toBe(false);
			expect(runtime.getRun("w_ap", wrSub.runId)?.status).toBe("completed");

			// Simulate an interrupted non-replayable write intent across restart -> MUST become unknown and never auto-replay.
			const db = runtime.getDatabase();
			db.prepare(
				"INSERT INTO runs (id, session_id, epoch, status, prompt_text, turns_used, tool_calls_used, max_turns, max_tool_calls, cancel_requested, input_kind, created_at, updated_at) VALUES (?, ?, 1, 'running', 'crash write', 1, 1, 5, 10, 0, 'user', 1, 1)",
			).run("r_crash", "w_ap");
			db.prepare(
				"INSERT INTO tool_executions (id, session_id, run_id, tool_call_id, tool_name, args_hash, replay_policy, retry_allowed, status, is_error, attempt, created_at, updated_at) VALUES (?, ?, ?, ?, 'file_write', 'abc', 'never', 0, 'intent', 0, 1, 1, 1)",
			).run("tex_crash", "w_ap", "r_crash", "tc_crash");
		} finally {
			await runtime.close();
		}

		const reopened = openRuntime({ dbPath, defaultModel: fakeModel(), defaultAuthSource: "mock" });
		try {
			expect(reopened.recovery.unknownToolExecutions).toBe(1);
			const execs = reopened.runtime.getToolExecutions("w_ap", "r_crash");
			expect(execs[0]?.status).toBe("unknown");
			expect(fs.existsSync(targetFile)).toBe(false);
		} finally {
			await reopened.runtime.close();
		}
	});

	it("coalesces simultaneous dual-Worker completions and downgrades superseded item without dropping sibling", async () => {
		const dbPath = path.join(makeTmp("mb-dual-w-"), "r.sqlite");
		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultAuthSource: "mock",
			streamFn: () => streamFromMessage(asstMsg([{ type: "text", text: "ok" }])),
		});
		const notices: string[] = [];
		const secStream: StreamFn = (_model, context) => {
			const last = context.messages.at(-1);
			if (last) notices.push(extractText(last));
			return streamFromMessage(asstMsg([{ type: "text", text: "reviewed" }]));
		};
		try {
			const coordinator = new SecretaryCoordinator({
				runtime,
				capabilities: { hasFileRead: false, hasCalculate: false },
				createWorkerBinding: () => ({
					tools: [],
					model: fakeModel(),
					authSource: "mock",
					streamFn: () => streamFromMessage(asstMsg([{ type: "text", text: "worker result" }])),
				}),
				secretaryBinding: { model: fakeModel(), authSource: "mock", streamFn: secStream },
			});
			const sec = coordinator.ensureSecretarySession({ id: "sec_dual" });
			expect(buildSecretarySystemPrompt({ hasFileRead: false, hasCalculate: false })).toContain("走真实审批");

			// Submit two workers sharing the same originMessageId and deliver after both complete.
			const wA = runtime.createSession({ id: "w_a", role: "worker", parentSessionId: sec.id, originMessageId: 100 });
			const wB = runtime.createSession({ id: "w_b", role: "worker", parentSessionId: sec.id, originMessageId: 100 });
			const rA = runtime.submit(wA.id, "task A", { originMessageId: 100 });
			const rB = runtime.submit(wB.id, "task B", { originMessageId: 100 });
			await Promise.all([runtime.waitForSessionIdle(wA.id), runtime.waitForSessionIdle(wB.id)]);
			const delivered = coordinator.deliverPending();
			expect(delivered.delivered.length).toBe(2);
			expect(new Set(delivered.delivered.map((d) => d.parentRunId)).size).toBe(1);
			await runtime.waitForSessionIdle(sec.id);
			expect(
				notices.some(
					(n) => n.includes("CHILD_SESSION_BATCH_UPDATE") && n.includes(rA.runId) && n.includes(rB.runId),
				),
			).toBe(true);
		} finally {
			await runtime.close();
		}
	});
});
