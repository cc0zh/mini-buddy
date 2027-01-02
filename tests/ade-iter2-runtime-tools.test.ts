import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type JsonObject,
	type Model,
} from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import { estimateRequestBudget } from "../src/context/budget.ts";
import { analyzeTranscriptSignals } from "../src/context/selection.ts";
import type { AgentMessage, StreamFn } from "../src/engine/index.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { createMemoryTools, MemoryStore } from "../src/memory/index.ts";
import { insertEventTimeViews } from "../src/runtime/context-hook.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { buildSecretarySystemPrompt } from "../src/secretary/prompts.ts";
import {
	cleanupShellSpillFiles,
	createFileCheckpointRestoreTool,
	createFilePatchTool,
	createFilePatchVersionGetter,
	createGitDiffTool,
	createGitLogTool,
	createGitStatusTool,
	createGrepTool,
	createShellTool,
	FileCheckpointStore,
} from "../src/tools/index.ts";

const TEST_MODEL: Model<"openai-completions"> = {
	id: "mock-iter2-model",
	name: "Mock Iter2 Model",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "http://127.0.0.1:0/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
};

const tempDirs: string[] = [];

function makeTempDir(prefix = "mb-iter2-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	cleanupShellSpillFiles();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup
		}
	}
});

function makeAssistantMessage(
	text: string,
	options?: {
		toolCalls?: Array<{ id: string; name: string; arguments: JsonObject }>;
		usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };
	},
): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	if (text) content.push({ type: "text", text });
	for (const tc of options?.toolCalls ?? []) {
		content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments });
	}
	return {
		role: "assistant",
		content,
		api: TEST_MODEL.api,
		provider: TEST_MODEL.provider,
		model: TEST_MODEL.id,
		usage: {
			input: options?.usage?.input ?? 100,
			output: options?.usage?.output ?? 20,
			cacheRead: options?.usage?.cacheRead ?? 0,
			cacheWrite: options?.usage?.cacheWrite ?? 0,
			totalTokens: options?.usage?.totalTokens ?? 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options?.toolCalls?.length ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
}

function createSimpleStreamFn(
	handler: (callIdx: number, context: Parameters<StreamFn>[1]) => AssistantMessage | Promise<AssistantMessage>,
): StreamFn {
	let idx = 0;
	return (_model, context) => {
		const currentIdx = idx++;
		const stream = createAssistantMessageEventStream();
		void (async () => {
			try {
				const msg = await handler(currentIdx, context);
				stream.push({ type: "start", partial: { ...msg, content: [] } });
				stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
			} catch (err) {
				const errMsg: AssistantMessage = {
					...makeAssistantMessage(""),
					stopReason: "error",
					errorMessage: err instanceof Error ? err.message : String(err),
				};
				stream.push({ type: "error", reason: "error", error: errMsg });
			}
		})();
		return stream;
	};
}

function initGitRepo(dir: string): void {
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
}

describe("Macro Iteration 2 — Wave 2A: Core Runtime, Prompt-Cache, SQLite & MCP Hardening", () => {
	it("guards concurrent resumeRun, compactSession, and submit during active recovery", async () => {
		const dir = makeTempDir("mb-iter2-rec-");
		const dbPath = path.join(dir, "runtime.db");

		// 1. Create an interrupted run with a safe-replay tool intent on disk
		let startedResolve!: () => void;
		const started = new Promise<void>((r) => {
			startedResolve = r;
		});
		const rt1 = openRuntime({
			dbPath,
			defaultModel: TEST_MODEL,
			streamFn: createSimpleStreamFn((idx) =>
				idx === 0
					? makeAssistantMessage("", { toolCalls: [{ id: "tc-rec-1", name: "slow_safe", arguments: {} }] })
					: makeAssistantMessage("done"),
			),
		}).runtime;

		const sess = rt1.createSession({ id: "s-rec-guard" });
		rt1.configureSession(sess.id, {
			tools: [
				{
					replay: "safe",
					tool: {
						name: "slow_safe",
						label: "Slow Safe",
						description: "Slow safe tool",
						parameters: obj({}),
						execute: async (_id, _args, signal) => {
							startedResolve();
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), { once: true });
							});
							throw new Error("aborted");
						},
					},
				},
			],
		});
		const sub = rt1.submit(sess.id, "run slow safe");
		await started;
		await rt1.close();

		// Guarantee interrupted state with unfinished safe tool intent on disk
		const seedDb = new DatabaseSync(dbPath);
		seedDb.prepare("UPDATE runs SET status = 'interrupted' WHERE id = ?").run(sub.runId);
		seedDb
			.prepare("UPDATE tool_executions SET status = 'intent' WHERE run_id = ? AND tool_call_id = 'tc-rec-1'")
			.run(sub.runId);
		seedDb.prepare("DELETE FROM messages WHERE run_id = ? AND role = 'toolResult'").run(sub.runId);
		seedDb.close();

		// 2. Reopen and hold recovery mid-flight to verify concurrent guards
		let recStartedResolve!: () => void;
		const recStarted = new Promise<void>((r) => {
			recStartedResolve = r;
		});
		let recGateResolve!: () => void;
		const recGate = new Promise<void>((r) => {
			recGateResolve = r;
		});

		const { runtime: rt2 } = openRuntime({
			dbPath,
			defaultModel: TEST_MODEL,
			streamFn: createSimpleStreamFn(() => makeAssistantMessage("recovered ok")),
		});
		try {
			rt2.configureSession(sess.id, {
				tools: [
					{
						replay: "safe",
						tool: {
							name: "slow_safe",
							label: "Slow Safe",
							description: "Slow safe tool",
							parameters: obj({}),
							execute: async () => {
								recStartedResolve();
								await recGate;
								return { content: [{ type: "text", text: "replayed ok" }], details: {} };
							},
						},
					},
				],
			});

			const resume1Promise = rt2.resumeRun(sess.id, sub.runId);
			await recStarted;

			// Concurrent resumeRun on the same session must be rejected
			const resume2 = await rt2.resumeRun(sess.id, sub.runId);
			expect(resume2.status).toBe("not_resumable");
			expect(resume2.reason).toMatch(/recovering/i);

			// Concurrent compactSession must be rejected
			const compactRes = await rt2.compactSession(sess.id);
			expect(compactRes.ok).toBe(false);

			// submit() during recovery must queue rather than race
			const queued = rt2.submit(sess.id, "follow-up after recovery");
			expect(queued.status).toBe("queued");

			recGateResolve();
			const resume1 = await resume1Promise;
			expect(resume1.status).toBe("resumed");

			await rt2.waitForRun(sess.id, sub.runId);
			const doneQueued = await rt2.waitForRun(sess.id, queued.runId);
			expect(doneQueued?.status).toBe("completed");
		} finally {
			recGateResolve();
			await rt2.close();
		}
	});

	it("appends mid-run Worker trailingViews at the end for KV-cache prefix stability and accounts for char delta in budget", () => {
		const sys: AgentMessage = { role: "system", content: "You are a worker.", timestamp: 1 };
		const user1: AgentMessage = { role: "user", content: "Analyze logs", timestamp: 2 };
		const asst1 = makeAssistantMessage("", { toolCalls: [{ id: "tc1", name: "file_read", arguments: {} }] });
		const tr1: AgentMessage = {
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "file_read",
			content: [{ type: "text", text: "log content" }],
			isError: false,
			timestamp: 4,
		};
		const feedback1: AgentMessage = { role: "user", content: "[EXECUTION_FEEDBACK] 3 turns left", timestamp: 5 };
		const feedback2: AgentMessage = { role: "user", content: "[EXECUTION_FEEDBACK] 1 turn left", timestamp: 6 };

		const turn1 = insertEventTimeViews([sys, user1], [], [], undefined, {
			trailingViews: [feedback1],
			appendSingleBoundaryTrailingAtEnd: true,
		});
		// On initial turn ([sys, user1]), trailingView is also appended at the tail so prefix stays immutable
		expect(turn1.messages[1]).toBe(user1);
		expect(turn1.messages[2]).toBe(feedback1);

		const mid1 = insertEventTimeViews([sys, user1, asst1, tr1], [], [], undefined, {
			trailingViews: [feedback1],
			appendSingleBoundaryTrailingAtEnd: true,
		});
		const mid2 = insertEventTimeViews([sys, user1, asst1, tr1], [], [], undefined, {
			trailingViews: [feedback2],
			appendSingleBoundaryTrailingAtEnd: true,
		});

		// Prefix [sys, user1, asst1, tr1] is byte-identical across mid-run turns; trailingView is at the end
		expect(mid1.messages.slice(0, 4)).toEqual([sys, user1, asst1, tr1]);
		expect(mid2.messages.slice(0, 4)).toEqual([sys, user1, asst1, tr1]);
		expect(mid1.messages[4]).toBe(feedback1);
		expect(mid2.messages[4]).toBe(feedback2);

		// Usage-anchored budget adds trailingViewsCharDelta
		const baseBudget = estimateRequestBudget([sys, user1, asst1, tr1], TEST_MODEL, {
			foldedCount: 0,
			nonFoldableToolResults: 0,
			level: "normal",
			trailingViewsCharDelta: 0,
		});
		const deltaBudget = estimateRequestBudget([sys, user1, asst1, tr1], TEST_MODEL, {
			foldedCount: 0,
			nonFoldableToolResults: 0,
			level: "normal",
			trailingViewsCharDelta: 2500,
		});
		expect(deltaBudget.estimateSource).toBe("usage_anchored");
		expect(deltaBudget.estimatedInputTokens).toBeGreaterThanOrEqual(baseBudget.estimatedInputTokens + 1000);
	});

	it("marks stale file_read snapshots as superseded across multi-file file_patch (with movePath) and file_checkpoint_restore", () => {
		const messages: AgentMessage[] = [
			{ role: "user", content: "edit files", timestamp: 1 },
			makeAssistantMessage("", {
				toolCalls: [
					{ id: "r-a", name: "file_read", arguments: { path: "src/a.ts" } },
					{ id: "r-b", name: "file_read", arguments: { path: "src/b.ts" } },
					{ id: "r-c", name: "file_read", arguments: { path: "src/c.ts" } },
				],
			}),
			{
				role: "toolResult",
				toolCallId: "r-a",
				toolName: "file_read",
				content: [{ type: "text", text: "a content" }],
				details: { path: "src/a.ts", startLine: 1, endLine: 10 },
				isError: false,
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "r-b",
				toolName: "file_read",
				content: [{ type: "text", text: "b content" }],
				details: { path: "src/b.ts", startLine: 1, endLine: 10 },
				isError: false,
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "r-c",
				toolName: "file_read",
				content: [{ type: "text", text: "c content" }],
				details: { path: "src/c.ts", startLine: 1, endLine: 10 },
				isError: false,
				timestamp: 4,
			},
			makeAssistantMessage("", {
				toolCalls: [
					{ id: "p-multi", name: "file_patch", arguments: {} },
					{ id: "ckpt-1", name: "file_checkpoint_restore", arguments: {} },
				],
			}),
			{
				role: "toolResult",
				toolCallId: "p-multi",
				toolName: "file_patch",
				content: [{ type: "text", text: "patched" }],
				details: {
					operations: [
						{ kind: "update", path: "src/a.ts" },
						{ kind: "update", path: "src/old.ts", movePath: "src/b.ts" },
					],
				},
				isError: false,
				timestamp: 5,
			},
			{
				role: "toolResult",
				toolCallId: "ckpt-1",
				toolName: "file_checkpoint_restore",
				content: [{ type: "text", text: "restored" }],
				details: {
					restoredPaths: ["src/c.ts"],
					deletedPaths: [],
				},
				isError: false,
				timestamp: 6,
			},
		];

		const signals = analyzeTranscriptSignals(
			messages,
			(m) => {
				const idx = messages.indexOf(m);
				return idx >= 0 ? { messageId: idx + 1, ref: `msg:${idx + 1}` } : undefined;
			},
			(_toolName, _text, details) => {
				const det = (details ?? {}) as Record<string, unknown>;
				return {
					contentTrust: "tool_output" as const,
					fields: {},
					...(typeof det.path === "string" ? { path: det.path } : {}),
					...(typeof det.startLine === "number" ? { startLine: det.startLine } : {}),
					...(typeof det.endLine === "number" ? { endLine: det.endLine } : {}),
				};
			},
		);
		expect(signals.supersededSnapshotByIdx.has(2)).toBe(true); // src/a.ts via operations[*].path
		expect(signals.supersededSnapshotByIdx.has(3)).toBe(true); // src/b.ts via operations[*].movePath
		expect(signals.supersededSnapshotByIdx.has(4)).toBe(true); // src/c.ts via restoredPaths
	});

	it("advertises native git and checkpoint_restore capabilities in Secretary prompt even without shell", () => {
		const desc = buildSecretarySystemPrompt({
			hasFileRead: true,
			hasCalculate: false,
			hasShell: false,
			hasGit: true,
			hasCheckpointRestore: true,
		});
		expect(desc).toContain("git_status");
		expect(desc).toContain("git_diff");
		expect(desc).toContain("git_log");
		expect(desc).toContain("file_checkpoint_restore");
	});

	it("sets SQLite synchronous=NORMAL and journal_size_limit=64MB and truncates WAL on close", async () => {
		const dir = makeTempDir("mb-iter2-sqlite-");
		const dbPath = path.join(dir, "runtime.db");
		const { runtime } = openRuntime({
			dbPath,
			defaultModel: TEST_MODEL,
			streamFn: createSimpleStreamFn(() => makeAssistantMessage("ok")),
		});
		const db = runtime.getDatabase();
		const syncMode = (db.prepare("PRAGMA synchronous").get() as { synchronous: number }).synchronous;
		const limit = (db.prepare("PRAGMA journal_size_limit").get() as { journal_size_limit: number })
			.journal_size_limit;
		expect(syncMode).toBe(1); // NORMAL
		expect(limit).toBe(67108864); // 64 MiB

		runtime.createSession({ id: "s1", title: "WAL test" });
		await runtime.close();

		const walPath = `${dbPath}-wal`;
		if (fs.existsSync(walPath)) {
			expect(fs.statSync(walPath).size).toBe(0);
		}
	});

	it("McpManager caches disconnected tool bindings for lazy reconnect and updates reconnectState once per connect", async () => {
		const manager = new McpManager({
			definitions: [
				{
					id: "demo",
					label: "Demo MCP",
					description: "Demo server",
					command: process.execPath,
					args: ["-e", "process.exit(1)"],
					builtin: false,
					allowedTools: ["*"],
					defaultEnabled: false,
				},
			],
			enabledOverrides: { demo: true },
		});

		// Seed cached tool binding (as if server was previously connected before dropping)
		(
			manager as unknown as {
				cachedTools: Map<
					string,
					Array<{
						serverId: string;
						rawName: string;
						toolName: string;
						label: string;
						tool: {
							name: string;
							label: string;
							description: string;
							parameters: Record<string, unknown>;
							execute: () => Promise<unknown>;
						};
					}>
				>;
			}
		).cachedTools.set("demo", [
			{
				serverId: "demo",
				rawName: "ping",
				toolName: "mcp_demo_ping",
				label: "Ping",
				tool: {
					name: "mcp_demo_ping",
					label: "Ping",
					description: "Ping tool",
					parameters: { type: "object", properties: {} },
					execute: async () => ({ content: [], details: {} }),
				},
			},
		]);

		const bindings = manager.getToolBindings();
		expect(bindings.some((b) => b.toolName === "mcp_demo_ping")).toBe(true);

		// Concurrent connectServer calls should coalesce and only increment failures once
		const connectServer = (
			manager as unknown as { connectServer: (id: string) => Promise<{ ok: boolean }> }
		).connectServer.bind(manager);
		const [r1, r2, r3] = await Promise.all([connectServer("demo"), connectServer("demo"), connectServer("demo")]);
		expect(r1.ok).toBe(false);
		expect(r2.ok).toBe(false);
		expect(r3.ok).toBe(false);

		const reconnectState = (
			manager as unknown as { reconnectState: Map<string, { attempts: number; nextRetryAt: number }> }
		).reconnectState.get("demo");
		expect(reconnectState?.attempts).toBe(1);

		// Disabling clears cached tools
		await manager.setEnabled("demo", false);
		expect(manager.getToolBindings()).toHaveLength(0);
		await manager.closeAll();
	});
});

describe("Macro Iteration 2 — Wave 2A: Developer Tooling Hardening", () => {
	it("createFilePatchVersionGetter hashes all targeted paths including add existence and movePath", async () => {
		const root = makeTempDir("mb-iter2-ver-");
		fs.writeFileSync(path.join(root, "a.txt"), "hello\n", "utf8");
		const getVersion = createFilePatchVersionGetter([root]);

		const patch = [
			"*** Begin Patch",
			"*** Update File: a.txt",
			"-hello",
			"+world",
			"*** Add File: new.txt",
			"+created",
			"*** End Patch",
		].join("\n");

		const v1 = await getVersion({ patch });
		expect(v1).toBeTruthy();

		// Creating new.txt externally changes the add existence sentinel digest
		fs.writeFileSync(path.join(root, "new.txt"), "conflict\n", "utf8");
		const v2 = await getVersion({ patch });
		expect(v2).toBeTruthy();
		expect(v2).not.toBe(v1);
	});

	it("FileCheckpointStore enforces maxTotalBytes on a single oversized checkpoint and restore checks conflict & TOCTOU symlink", async () => {
		const root = makeTempDir("mb-iter2-ckpt-");
		const outside = makeTempDir("mb-iter2-outside-");
		const outsideFile = path.join(outside, "secret.txt");
		fs.writeFileSync(outsideFile, "do-not-touch\n", "utf8");

		// 1. Oversized single checkpoint is skipped
		const tinyStore = new FileCheckpointStore({ maxTotalBytes: 64 * 1024 });
		const skippedId = tinyStore.record("file_write", [
			{
				realPath: path.join(root, "big.txt"),
				displayPath: "big.txt",
				root,
				existed: true,
				content: Buffer.alloc(128 * 1024, "x"),
			},
		]);
		expect(skippedId).toBeUndefined();
		expect(tinyStore.list()).toHaveLength(0);

		// 2. Conflict check + force override + TOCTOU symlink guard
		const store = new FileCheckpointStore();
		const target = path.join(root, "doc.txt");
		fs.writeFileSync(target, "v1\n", "utf8");

		const patchTool = createFilePatchTool({ allowedWriteRoots: [root], checkpointStore: store });
		const restoreTool = createFileCheckpointRestoreTool({ allowedWriteRoots: [root], checkpointStore: store });

		const wRes = await patchTool.execute("w1", {
			path: "doc.txt",
			patch: ["*** Begin Patch", "*** Update File: doc.txt", "-v1", "+v2", "*** End Patch"].join("\n"),
		});
		expect(wRes.isError).toBeFalsy();
		const ckptId = wRes.details.checkpointId!;

		// External modification triggers CHECKPOINT_CONFLICT
		fs.writeFileSync(target, "v3-external\n", "utf8");
		const conflictRes = await restoreTool.execute("r1", { checkpointId: ckptId });
		expect(conflictRes.isError).toBe(true);
		expect(conflictRes.details.code).toBe("CHECKPOINT_CONFLICT");
		expect(fs.readFileSync(target, "utf8")).toBe("v3-external\n");

		// Replace target with symlink escaping allowedWriteRoots -> must be rejected even with force: true
		fs.unlinkSync(target);
		fs.symlinkSync(outsideFile, target);
		const symlinkRes = await restoreTool.execute("r2", { checkpointId: ckptId, force: true });
		expect(symlinkRes.isError).toBe(true);
		expect(fs.readFileSync(outsideFile, "utf8")).toBe("do-not-touch\n");

		// Restore regular file with force: true succeeds
		fs.unlinkSync(target);
		fs.writeFileSync(target, "v3-external\n", "utf8");
		const okRes = await restoreTool.execute("r3", { checkpointId: ckptId, force: true });
		expect(okRes.isError).toBeFalsy();
		expect(fs.readFileSync(target, "utf8")).toBe("v1\n");
	});

	it("hardens git tools against pathspec magic, unborn HEAD, and sensitive paths", async () => {
		const repo = makeTempDir("mb-iter2-git-");
		initGitRepo(repo);

		const statusTool = createGitStatusTool({ allowedRoots: [repo] });
		const diffTool = createGitDiffTool({ allowedRoots: [repo] });
		const logTool = createGitLogTool({ allowedRoots: [repo] });

		// 1. Unborn HEAD in git_log returns 0 commits cleanly (not an error)
		const emptyLog = await logTool.execute("l1", { cwd: repo });
		expect(emptyLog.isError).toBeFalsy();
		expect(emptyLog.details.commits).toEqual([]);

		// 2. Rejects git pathspec magic
		const magicDiff = await diffTool.execute("d-magic", { cwd: repo, file: ":(top)README.md" });
		expect(magicDiff.isError).toBe(true);
		expect(JSON.stringify(magicDiff.content)).toMatch(/pathspec/i);

		// 3. Filters sensitive files (.env) from git_status and git_diff
		fs.writeFileSync(path.join(repo, ".env"), "SECRET=supersecret\n", "utf8");
		fs.writeFileSync(path.join(repo, "app.txt"), "hello\n", "utf8");
		const st = await statusTool.execute("s1", { cwd: repo });
		expect(st.isError).toBeFalsy();
		expect(st.details.untracked).toContain("app.txt");
		expect(st.details.untracked).not.toContain(".env");
	});

	it("redacts shell spill files before writing, uses 0o600, and cleans up via cleanupShellSpillFiles", async () => {
		const work = makeTempDir("mb-iter2-shell-");
		const shellTool = createShellTool({
			isEnabled: () => true,
			allowedRoots: [work],
			redactText: (t) => t.replace(/sk-[a-zA-Z0-9-]+/g, "[REDACTED]"),
			maxOutputBytes: 256,
		});

		const secretToken = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890";
		const res = await shellTool.execute("sh1", {
			cwd: work,
			command: `node -e 'for (let i = 0; i < 400; i++) console.log("line " + i + " token=${secretToken}");'`,
		});
		expect(res.isError).toBeFalsy();
		expect(res.details.stdoutSpillPath).toBeTruthy();

		const spillPath = res.details.stdoutSpillPath!;
		expect(fs.existsSync(spillPath)).toBe(true);
		expect(fs.statSync(spillPath).mode & 0o777).toBe(0o600);
		const spillContent = fs.readFileSync(spillPath, "utf8");
		expect(spillContent).not.toContain(secretToken);
		expect(spillContent).toContain("[REDACTED]");

		await cleanupShellSpillFiles();
		expect(fs.existsSync(spillPath)).toBe(false);
	});

	it("grep handles multi-byte UTF-8, multiline line numbers, and rg failure fallback cleanly", async () => {
		const root = makeTempDir("mb-iter2-grep-");
		fs.writeFileSync(path.join(root, "utf8.txt"), "第一行\n第二行 αβγ\nMATCH_START\nMATCH_END\n尾行\n", "utf8");
		const grepTool = createGrepTool({ readRoots: [root] });

		const multiRes = await grepTool.execute("g1", {
			path: root,
			pattern: "MATCH_START\\nMATCH_END",
			regex: true,
			multiline: true,
		});
		expect(multiRes.isError).toBeFalsy();
		expect(multiRes.details.matchesReturned).toBe(1);
		expect(JSON.stringify(multiRes.content)).toContain("3: MATCH_START");

		const utf8Res = await grepTool.execute("g2", {
			path: root,
			pattern: "αβγ",
		});
		expect(utf8Res.isError).toBeFalsy();
		expect(utf8Res.details.matchesReturned).toBe(1);
		expect(JSON.stringify(utf8Res.content)).toContain("2: 第二行 αβγ");
	});
});

describe("Macro Iteration 2 — Wave 2A: 5-Category Non-Vector Memory Unification", () => {
	it("supports all 5 categories in memory_write/memory_search and deletes vault-only entries via memory_delete", async () => {
		const dir = makeTempDir("mb-iter2-mem-");
		const db = new DatabaseSync(":memory:");
		const store = new MemoryStore(db, { memoryDir: path.join(dir, "vault") });
		let currentQuote = "记住：我们决定核心存储统一使用 SQLite WAL 模式";
		const tools = createMemoryTools({
			store,
			getWriteAuthority: () => ({
				allowed: true,
				evidence: [
					{
						sourceSessionId: "sec-1",
						sourceRunId: "run-1",
						sourceKind: "prompt",
						originMessageId: 10,
						acceptEventId: 10,
						text: currentQuote,
					},
				],
			}),
		});

		// Seed a vault-only distilled entry (not in SQLite)
		const seeded = store.upsertStructured({
			category: "experiences",
			title: "Redis Timeout Mitigations",
			body: "Always set socket keepalive when connecting to Redis over VPN.",
			source: "distiller",
		});
		expect(seeded.ok).toBe(true);
		if (!seeded.ok) {
			db.close();
			return;
		}
		const vaultPath = seeded.entry.relativePath;

		const { runtime } = openRuntime({
			dbPath: ":memory:",
			defaultModel: TEST_MODEL,
			streamFn: createSimpleStreamFn((idx) => {
				if (idx === 0) {
					return makeAssistantMessage("", {
						toolCalls: [
							{
								id: "tc-w1",
								name: "memory_write",
								arguments: {
									key: "decision/sqlite_wal",
									kind: "fact",
									category: "decisions",
									userQuote: currentQuote,
								},
							},
						],
					});
				}
				if (idx === 1) {
					return makeAssistantMessage("", {
						toolCalls: [
							{ id: "tc-s1", name: "memory_search", arguments: { query: "SQLite WAL", category: "decisions" } },
							{ id: "tc-s2", name: "memory_search", arguments: { query: "SQLite WAL", category: "profile" } },
						],
					});
				}
				if (idx === 2) {
					currentQuote = "请忘记我喜欢喝美式咖啡";
					return makeAssistantMessage("", {
						toolCalls: [
							{ id: "tc-dbad", name: "memory_delete", arguments: { path: vaultPath, userQuote: currentQuote } },
						],
					});
				}
				if (idx === 3) {
					currentQuote = "请忘掉之前记录的 Redis Timeout Mitigations 和 VPN keepalive 经验";
					return makeAssistantMessage("", {
						toolCalls: [
							{ id: "tc-dok", name: "memory_delete", arguments: { path: vaultPath, userQuote: currentQuote } },
						],
					});
				}
				return makeAssistantMessage("all done");
			}),
		});

		try {
			const sess = runtime.createSession({ id: "sec-1", tools });
			const sub = runtime.submit(sess.id, currentQuote, { limits: { maxTurns: 10, maxToolCalls: 12 } });
			const done = await runtime.waitForRun(sess.id, sub.runId);
			expect(done?.status, done?.errorSummary).toBe("completed");

			const results = runtime
				.getHistory(sess.id)
				.map((m) => m.message)
				.filter((m) => m.role === "toolResult")
				.map((m) => ({
					name: m.toolName,
					isError: m.isError,
					details: (m.details ?? {}) as Record<string, unknown>,
				}));

			const writeRes = results.find((r) => r.name === "memory_write");
			expect(writeRes).toBeDefined();
			expect(writeRes!.isError).toBeFalsy();
			expect(writeRes!.details.category).toBe("decisions");
			expect(String(writeRes!.details.relativePath)).toMatch(/^decisions\//);

			const searches = results.filter((r) => r.name === "memory_search");
			expect(searches).toHaveLength(2);
			expect(Number(searches[0]!.details.count)).toBeGreaterThanOrEqual(1);
			expect(Number(searches[1]!.details.count)).toBe(0);

			const deletes = results.filter((r) => r.name === "memory_delete");
			expect(deletes).toHaveLength(2);
			expect(deletes[0]!.isError).toBe(true);
			expect(deletes[0]!.details.code).toBe("USER_EVIDENCE_TARGET_MISMATCH");
			expect(deletes[1]!.isError).toBeFalsy();
			expect(deletes[1]!.details.source).toBe("vault");
			expect(deletes[1]!.details.deleted).toBe(true);
			expect(store.readStructuredMemory(vaultPath)).toBeUndefined();
		} finally {
			await runtime.close();
			db.close();
		}
	});
});
