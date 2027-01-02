import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_FOLD_ELIGIBLE_TOOLS } from "../src/context/index.ts";
import { extractApprovalPreview } from "../src/desktop/main/diff.ts";
import { listActiveMemoriesView } from "../src/desktop/main/memory-service.ts";
import { TOOL_LABEL } from "../src/desktop/renderer/lib/format.ts";
import type { StreamFn } from "../src/engine/index.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { createMemoryTools, MemoryStore, projectMemorySearchToolResult } from "../src/memory/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { createRedactor } from "../src/runtime/redact.ts";
import { BrowserSessionManager } from "../src/tools/browser.ts";
import { createFilePatchApprovalDescriber, FileCheckpointStore } from "../src/tools/file-ops.ts";
import { createFileReadTool } from "../src/tools/file-read.ts";
import {
	BUILTIN_TOOL_REGISTRY,
	getFoldEligibleToolNames,
	getReservedBuiltinToolNames,
	getRunCodeAllowedToolNames,
	getSubagentAllowedToolNames,
} from "../src/tools/registry.ts";
import { createRunCodeTool } from "../src/tools/run-code/index.ts";
import { RUN_CODE_ALLOWED_READONLY_TOOLS } from "../src/tools/run-code/types.ts";
import { createShellTool } from "../src/tools/shell.ts";
import { SUBAGENT_ALLOWED_READONLY_TOOLS } from "../src/tools/subagent.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

const TEST_MODEL: Model<"openai-responses"> = {
	id: "mock-iter3-model",
	name: "Mock Iter3",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "http://127.0.0.1:1/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
};

function makeAssistantMessage(
	text: string,
	options?: {
		toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
		stopReason?: "stop" | "toolUse" | "error" | "aborted";
	},
): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	if (text) content.push({ type: "text", text });
	for (const tc of options?.toolCalls ?? []) {
		content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments as any });
	}
	return {
		role: "assistant",
		content,
		api: TEST_MODEL.api,
		provider: TEST_MODEL.provider,
		model: TEST_MODEL.id,
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options?.stopReason ?? (options?.toolCalls?.length ? "toolUse" : "stop"),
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
					...makeAssistantMessage("", { stopReason: "error" }),
					errorMessage: err instanceof Error ? err.message : String(err),
				};
				stream.push({ type: "error", reason: "error", error: errMsg });
			}
		})();
		return stream;
	};
}

describe("Macro Iteration 3 — Wave 3A: Runtime, Memory Unification, Tooling & Security Hardening", () => {
	it("deleteSession() cleanly aborts & awaits active run and compaction with zero FK errors", async () => {
		const dir = makeTempDir("mb-iter3-del-");
		const dbPath = path.join(dir, "runtime.db");

		let toolStarted!: () => void;
		const startedPromise = new Promise<void>((r) => {
			toolStarted = r;
		});

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: TEST_MODEL,
			streamFn: createSimpleStreamFn((idx) =>
				idx === 0
					? makeAssistantMessage("", { toolCalls: [{ id: "tc-slow", name: "slow_op", arguments: {} }] })
					: makeAssistantMessage("finished"),
			),
		});

		try {
			const sess = runtime.createSession({ id: "s-active-del", title: "Active Delete" });
			runtime.configureSession(sess.id, {
				tools: [
					{
						replay: "safe",
						tool: {
							name: "slow_op",
							label: "Slow Op",
							description: "Blocks until aborted",
							parameters: { type: "object", properties: {} } as any,
							execute: async (_id, _args, signal) => {
								toolStarted();
								await new Promise<void>((resolve) => {
									if (signal?.aborted) {
										resolve();
										return;
									}
									signal?.addEventListener("abort", () => resolve(), { once: true });
								});
								return { content: [{ type: "text", text: "aborted" }], details: {} };
							},
						},
					},
				],
			});

			runtime.submit(sess.id, "run slow op");
			await startedPromise;

			// Delete session while active run is in-flight — must abort, await settlement, and delete with zero FK errors.
			const deleted = await runtime.deleteSession(sess.id);
			expect(deleted).toBe(true);
			expect(runtime.getSession(sess.id)).toBeUndefined();
			expect(runtime.listRuns(sess.id)).toHaveLength(0);
			expect(runtime.getHistory(sess.id)).toHaveLength(0);

			// Deleting again is idempotent (returns false).
			expect(await runtime.deleteSession(sess.id)).toBe(false);
		} finally {
			await runtime.close();
		}
	});

	it("unifies memory_delete by path (no resurrection), vault-only listing, history scrub, and BM25F body search", async () => {
		const dir = makeTempDir("mb-iter3-mem-");
		const db = new DatabaseSync(":memory:");
		const vaultDir = path.join(dir, "vault");
		const store = new MemoryStore(db, { memoryDir: vaultDir });

		// 1. Write a SQLite+Vault memory, then delete it by `path` via memory_delete tool -> must NOT resurrect!
		let createdPath = "";
		const writeQuote = "记住我偏好使用 Zig 编译器进行嵌入式构建";
		const deleteQuote = "忘记我偏好使用 Zig 编译器进行嵌入式构建";
		const tools = createMemoryTools({
			store,
			getWriteAuthority: () => ({
				allowed: true,
				evidence: [
					{
						sourceSessionId: "s-mem",
						sourceRunId: "r-mem",
						sourceKind: "prompt",
						originMessageId: 1,
						acceptEventId: 1,
						text: writeQuote,
					},
					{
						sourceSessionId: "s-mem",
						sourceRunId: "r-mem",
						sourceKind: "prompt",
						originMessageId: 2,
						acceptEventId: 2,
						text: deleteQuote,
					},
				],
			}),
		});

		const { runtime: memRt } = openRuntime({
			dbPath: path.join(dir, "mem-rt.db"),
			defaultModel: TEST_MODEL,
			streamFn: createSimpleStreamFn((idx) => {
				if (idx === 0) {
					return makeAssistantMessage("", {
						toolCalls: [
							{
								id: "tc-w1",
								name: "memory_write",
								arguments: {
									key: "pref/zig",
									kind: "preference",
									userQuote: writeQuote,
								},
							},
						],
					});
				}
				if (idx === 1) {
					const entry = store.getVault()?.readByKey("pref/zig");
					createdPath = entry?.relativePath ?? "";
					return makeAssistantMessage("", {
						toolCalls: [
							{
								id: "tc-d1",
								name: "memory_delete",
								arguments: {
									path: createdPath,
									userQuote: deleteQuote,
								},
							},
						],
					});
				}
				return makeAssistantMessage("done");
			}),
		});
		try {
			const s = memRt.createSession({ id: "s-mem", role: "secretary" });
			memRt.configureSession(s.id, { tools });
			const run = memRt.submit(s.id, writeQuote);
			await memRt.waitForRun(s.id, run.runId);
			const toolResults = memRt.getHistory(s.id).filter((m) => m.role === "toolResult");
			expect(JSON.stringify(toolResults[0]?.message)).toContain('"ok":true');
			expect(JSON.stringify(toolResults[1]?.message)).toContain('"ok":true');

			expect(createdPath).toMatch(/^preferences\//);

			// SQLite row must ALSO be deleted (no resurrection on reopen!)
			expect(store.listActive().some((r) => r.key === "pref/zig")).toBe(false);
			expect(store.readStructuredMemory(createdPath)).toBeUndefined();

			const storeReopened = new MemoryStore(db, { memoryDir: vaultDir });
			expect(storeReopened.listActive().some((r) => r.key === "pref/zig")).toBe(false);
			expect(storeReopened.readStructuredMemory(createdPath)).toBeUndefined();

			// 2. Vault-only distilled memory (no SQLite row) MUST appear in listActiveMemoriesView & BM25F body search
			const vault = storeReopened.getVault()!;
			const distilled = vault.upsertEntry({
				category: "experiences",
				title: "Deployment Note",
				body: "Always run alembic_upgrade_head_9921 before restarting the staging worker pool.",
				source: "distiller",
			});
			expect(distilled.ok).toBe(true);
			if (!distilled.ok) return;

			// BM25F body search finds token that only exists in `body` (not title/keywords/aliases)
			const bodyHits = vault.recallPointers("alembic_upgrade_head_9921", { limit: 5 });
			expect(bodyHits.some((h) => h.relativePath === distilled.entry.relativePath)).toBe(true);

			// listActiveMemoriesView includes the vault-only entry in both full list and search
			const listedAll = listActiveMemoriesView(memRt, storeReopened, true);
			expect(listedAll.items.some((m) => m.key === distilled.entry.relativePath)).toBe(true);
			const listedSearch = listActiveMemoriesView(memRt, storeReopened, true, "alembic_upgrade_head_9921");
			expect(listedSearch.items.some((m) => m.key === distilled.entry.relativePath)).toBe(true);

			// 3. projectMemorySearchToolResult scrubs deleted vault-only hits from historical tool results
			const historicalHitJson = JSON.stringify({
				ok: true,
				hits: [
					{
						key: createdPath,
						relativePath: createdPath,
						version: 1,
						source: "vault",
						category: "preferences",
						title: "Zig Pref",
						abstract: "Uses Zig compiler",
					},
					{
						key: distilled.entry.relativePath,
						relativePath: distilled.entry.relativePath,
						version: distilled.entry.frontmatter.version ?? 1,
						source: "vault",
						category: "experiences",
						title: "Deployment Note",
						abstract: "Always run alembic_upgrade_head_9921",
					},
				],
			});
			const projectedMsg = projectMemorySearchToolResult(storeReopened, {
				role: "toolResult",
				toolCallId: "tc-ms-1",
				toolName: "memory_search",
				content: [{ type: "text", text: historicalHitJson }],
				isError: false,
				timestamp: Date.now(),
			});
			const projectedText =
				projectedMsg.role === "toolResult" && projectedMsg.content[0]?.type === "text"
					? projectedMsg.content[0].text
					: "";
			expect(projectedText).not.toContain("Uses Zig compiler");
			expect(projectedText).toContain("alembic_upgrade_head_9921");
		} finally {
			await memRt.close();
			db.close();
		}
	});

	it("handles file_patch optional expectedVersion without false VERSION MISMATCH, multi-file unified diff preview, and disk-backed checkpoints", async () => {
		const dir = makeTempDir("mb-iter3-patch-");
		const fileA = path.join(dir, "a.txt");
		const fileB = path.join(dir, "b.txt");
		fs.writeFileSync(fileA, "line1\noldA\nline3\n", "utf8");
		fs.writeFileSync(fileB, "hello\noldB\nworld\n", "utf8");

		const describeApproval = createFilePatchApprovalDescriber([dir]);

		// 1. Omitted expectedVersion must NOT emit VERSION MISMATCH or block Approve
		const singlePatch = [
			"*** Begin Patch",
			"*** Update File: a.txt",
			"@@",
			" line1",
			"-oldA",
			"+newA",
			" line3",
			"*** End Patch",
		].join("\n");
		const singlePrompt = await describeApproval({ path: "a.txt", patch: singlePatch });
		expect(singlePrompt).not.toContain("VERSION MISMATCH");
		expect(singlePrompt).toContain("version=");
		const singlePreview = extractApprovalPreview(singlePrompt, "file_patch", { path: "a.txt" });
		expect(singlePreview.blocked).toBeFalsy();
		expect(singlePreview.diffLines?.some((l) => l.type === "add" && l.text === "newA")).toBe(true);

		// Explicit wrong expectedVersion MUST still emit VERSION MISMATCH and block
		const mismatchPrompt = await describeApproval({
			path: "a.txt",
			patch: singlePatch,
			expectedVersion: "wrong-etag",
		});
		expect(mismatchPrompt).toContain("VERSION MISMATCH");
		const mismatchPreview = extractApprovalPreview(mismatchPrompt, "file_patch", { path: "a.txt" });
		expect(mismatchPreview.blocked).toBe(true);

		// 2. Multi-file patch produces unified diffs for all files so DecisionCard renders DiffView
		const multiPatch = [
			"*** Begin Patch",
			"*** Update File: a.txt",
			"@@",
			" line1",
			"-oldA",
			"+updatedA",
			" line3",
			"*** Update File: b.txt",
			"@@",
			" hello",
			"-oldB",
			"+updatedB",
			" world",
			"*** Add File: c.txt",
			"+brand new file",
			"*** End Patch",
		].join("\n");
		const multiPrompt = await describeApproval({ patch: multiPatch });
		expect(multiPrompt).toContain("--- a/a.txt");
		expect(multiPrompt).toContain("+++ b/a.txt");
		expect(multiPrompt).toContain("--- a/b.txt");
		expect(multiPrompt).toContain("+++ b/b.txt");
		expect(multiPrompt).toContain("+++ b/c.txt");
		const multiPreview = extractApprovalPreview(multiPrompt, "file_patch", {});
		expect(multiPreview.blocked).toBeFalsy();
		expect(multiPreview.diffLines?.some((l) => l.type === "add" && l.text === "updatedA")).toBe(true);
		expect(multiPreview.diffLines?.some((l) => l.type === "add" && l.text === "updatedB")).toBe(true);
		expect(multiPreview.diffLines?.some((l) => l.type === "add" && l.text === "brand new file")).toBe(true);

		// 3. Disk-backed FileCheckpointStore survives store re-open
		const persistDir = path.join(dir, "checkpoints");
		const store1 = new FileCheckpointStore({ persistDir });
		const cpId = store1.record("file_patch", [
			{
				root: dir,
				realPath: fileA,
				displayPath: "a.txt",
				existed: true,
				content: Buffer.from("line1\noldA\nline3\n"),
				mode: 0o644,
			},
		]);
		expect(cpId).toBeTruthy();

		// Reopen store from disk in a fresh instance
		const store2 = new FileCheckpointStore({ persistDir });
		const reloaded = store2.get(cpId!);
		expect(reloaded).toBeDefined();
		expect(reloaded?.entries[0]?.content?.toString("utf8")).toBe("line1\noldA\nline3\n");
	});

	it("redacts PEM, AWS AKIA, GitHub PAT, JWT, URL basic-auth, 64KiB spill boundary, and truncation boundary secrets", async () => {
		const pem =
			"-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeydata1234567890\n-----END RSA PRIVATE KEY-----";
		const aws = "AKIAIOSFODNN7EXAMPLE";
		const ghPat = "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789";
		const ghClassic = "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD";
		const jwt =
			"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
		const urlAuth = "https://alice:superSecretPass99@git.example.com/org/repo.git";

		const redactor = createRedactor();
		const combined = [pem, aws, ghPat, ghClassic, jwt, urlAuth].join("\n");
		const redacted = redactor.text(combined, 10_000);
		expect(redacted).not.toContain("MIIEowIBAAKCAQEA");
		expect(redacted).not.toContain(aws);
		expect(redacted).not.toContain("11ABCDEFG0123456789");
		expect(redacted).not.toContain("1234567890abcdefghijklmnopqrstuvwxyzABCD");
		expect(redacted).not.toContain("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c");
		expect(redacted).not.toContain("superSecretPass99");

		// Test 64KiB spill boundary & truncation boundary via real shell tool with redactText
		const workDir = makeTempDir("mb-iter3-shell-");
		const shellTool = createShellTool({
			isEnabled: () => true,
			allowedRoots: [workDir],
			redactText: (t, max) => redactor.text(t, max),
		});

		// Emit a single giant >64KiB line with secrets straddling BOTH cutIdx (~65280) AND the 65536-byte forced flush boundary
		const cutIdxSecret = "AKIAIOSFODNN7EXAMPLE";
		const chunkBoundarySecret = "AKIAI44QH8DHBEXAMPLE";
		const prefixLen = 65274; // space at 65274, cutIdxSecret spans 65275..65295 (straddling cutIdx = 65280)
		const gapLen = 65528 - (prefixLen + 1 + cutIdxSecret.length + 1); // space at 65528, chunkBoundarySecret spans 65529..65549 (straddling 65536)
		const res = await shellTool.execute("tc-sh-redact", {
			command: `node -e 'process.stdout.write("A".repeat(${prefixLen}) + " ${cutIdxSecret} " + "M".repeat(${gapLen}) + " ${chunkBoundarySecret} " + "B".repeat(2000) + "\\n")'`,
		});
		const outText = (res.content[0] as { text: string }).text;
		expect(outText).not.toContain(cutIdxSecret);
		expect(outText).not.toContain(chunkBoundarySecret);
		const spillPath = (res.details as { stdoutSpillPath?: string }).stdoutSpillPath;
		expect(spillPath).toBeTruthy();
		expect(fs.existsSync(spillPath!)).toBe(true);
		const spillContent = fs.readFileSync(spillPath!, "utf8");
		expect(spillContent).not.toContain(cutIdxSecret);
		expect(spillContent).not.toContain(chunkBoundarySecret);
		expect(spillContent).toContain("[REDACTED]");
	});

	it("McpManager.closeAll() and BrowserSessionManager.close() settle cleanly mid-connect/mid-launch", async () => {
		// 1. McpManager mid-connect teardown
		const manager = new McpManager({
			definitions: [
				{
					id: "slow-mcp",
					label: "Slow MCP",
					description: "Slow test server",
					builtin: false,
					defaultEnabled: true,
					command: process.execPath,
					args: ["-e", "setTimeout(() => {}, 30000)"],
					allowedTools: [],
					timeoutMs: 5_000,
				},
			],
		});

		const connectPromise = manager.startAll().catch(() => {});
		await new Promise((r) => setTimeout(r, 30));
		const closeStartedAt = Date.now();
		await manager.closeAll();
		await connectPromise;
		expect(Date.now() - closeStartedAt).toBeLessThan(2_000);
		expect(manager.getStatuses().every((s) => s.status !== "connected")).toBe(true);

		// 2. BrowserSessionManager mid-launch teardown
		const browser = new BrowserSessionManager({
			userDataDir: makeTempDir("mb-iter3-browser-"),
			executablePath: "/nonexistent/chromium-binary-for-test",
		});
		const pagePromise = browser.getPage().catch((e) => e);
		await browser.close();
		await pagePromise;
		expect(browser.isRunning()).toBe(false);
	});

	it("keeps BUILTIN_TOOL_REGISTRY consistent across reserved, subagent, run_code, fold-eligible, and UI labels", () => {
		const names = BUILTIN_TOOL_REGISTRY.map((t) => t.name);
		expect(new Set(names).size).toBe(names.length);

		// Derived sets match registry exactly
		expect(Array.from(getReservedBuiltinToolNames()).sort()).toEqual(
			BUILTIN_TOOL_REGISTRY.filter((t) => t.reserved)
				.map((t) => t.name)
				.sort(),
		);
		expect(Array.from(SUBAGENT_ALLOWED_READONLY_TOOLS).sort()).toEqual(
			Array.from(getSubagentAllowedToolNames()).sort(),
		);
		expect(Array.from(RUN_CODE_ALLOWED_READONLY_TOOLS).sort()).toEqual(
			Array.from(getRunCodeAllowedToolNames()).sort(),
		);
		expect([...DEFAULT_FOLD_ELIGIBLE_TOOLS].sort()).toEqual([...getFoldEligibleToolNames()].sort());

		// git_diff & git_log are fold-eligible
		expect(DEFAULT_FOLD_ELIGIBLE_TOOLS).toContain("git_diff");
		expect(DEFAULT_FOLD_ELIGIBLE_TOOLS).toContain("git_log");

		// All built-in tools have non-empty Chinese UI labels in TOOL_LABEL
		for (const meta of BUILTIN_TOOL_REGISTRY) {
			expect(TOOL_LABEL[meta.name]).toBe(meta.labelZh);
			expect(TOOL_LABEL[meta.name]?.length).toBeGreaterThan(0);
		}
		expect(TOOL_LABEL.glob).toBeTruthy();
		expect(TOOL_LABEL.grep).toBeTruthy();
		expect(TOOL_LABEL.git_diff).toBeTruthy();
		expect(TOOL_LABEL.file_checkpoint_restore).toBeTruthy();
		expect(TOOL_LABEL.subagent).toBeTruthy();
		expect(TOOL_LABEL.browser).toBeTruthy();
	});

	it("preserves redacted file_read bodyStartOffset inside run_code so projectToolResult returns redacted content instead of data: null", async () => {
		const workDir = makeTempDir("mb-iter3-runcode-redact-");
		const sampleFile = path.join(workDir, "notes.txt");
		const rawSecret = "AKIAIOSFODNN7EXAMPLE";
		fs.writeFileSync(sampleFile, `hello world\nkey=${rawSecret}\nfooter=ok\n`, "utf8");

		const redactor = createRedactor();
		const fileReadTool = createFileReadTool({ allowedRoots: [workDir] });
		const runCodeTool = createRunCodeTool({
			isEnabled: () => true,
			getCandidateTools: () => [{ tool: fileReadTool, replay: "safe", requiresApproval: false }],
			redactText: (t, max) => redactor.text(t, max),
		});

		const res = await runCodeTool.execute("tc-rc-redact", {
			code: `
				const r = await tools.file_read({ path: "notes.txt" });
				return {
					ok: r.ok,
					hasData: r.data !== null,
					content: r.data ? r.data.content : null,
				};
			`,
		});
		const outText = (res.content[0] as { text: string }).text;
		expect(res.isError).not.toBe(true);
		expect(outText).toContain('"hasData":true');
		expect(outText).toContain("hello world");
		expect(outText).toContain("[REDACTED]");
		expect(outText).toContain("footer=ok");
		expect(outText).not.toContain(rawSecret);
	});

	it("carries vault frontmatter version on vault-only memory_search hits so v2 memories are not falsely scrubbed as superseded", async () => {
		const dir = makeTempDir("mb-iter3-vault-v2-");
		const dbPath = path.join(dir, "memory.sqlite");
		const memDir = path.join(dir, "memory");
		const db = new DatabaseSync(dbPath);
		const store = new MemoryStore(db, { memoryDir: memDir });
		try {
			// Create a vault-only distilled memory (v1) and update it to v2
			const v1 = store.upsertStructured({
				category: "preferences",
				title: "Preferred test runner",
				abstract: "Prefers Vitest for unit tests",
				body: "Always use Vitest for TypeScript unit tests.",
				keywords: ["vitest", "testing"],
				source: "distiller:test",
				version: 1,
			});
			expect(v1.ok).toBe(true);
			if (!v1.ok) throw new Error("expected v1 upsert ok");
			const v2 = store.upsertStructured({
				category: "preferences",
				slug: v1.entry.slug,
				title: "Preferred test runner",
				abstract: "Prefers Vitest with watch disabled in CI",
				body: "Use `pnpm exec vitest run` for deterministic CI runs.",
				keywords: ["vitest", "testing", "ci"],
				source: "distiller:test",
				version: 2,
			});
			expect(v2.ok).toBe(true);
			if (!v2.ok) throw new Error("expected v2 upsert ok");
			expect(v2.entry.frontmatter.version).toBe(2);

			const tools = createMemoryTools({
				store,
				getWriteAuthority: () => ({ allowed: false, code: "MEMORY_ROLE_FORBIDDEN", reason: "read-only test" }),
			});
			const searchTool = tools.find((t) => t.tool.name === "memory_search")!.tool;
			const searchRes = await searchTool.execute("tc-ms-v2", { query: "vitest" });
			const searchText = (searchRes.content[0] as { text: string }).text;
			const parsedSearch = JSON.parse(searchText) as {
				ok: boolean;
				hits: Array<{ source?: string; version?: number; relativePath?: string; stale?: boolean; reason?: string }>;
			};
			expect(parsedSearch.ok).toBe(true);
			const vaultHit = parsedSearch.hits.find((h) => h.source === "vault");
			expect(vaultHit).toBeTruthy();
			expect(vaultHit?.version).toBe(2);

			const toolResultMsg = {
				role: "toolResult" as const,
				toolCallId: "tc-ms-v2",
				toolName: "memory_search",
				content: searchRes.content,
				details: searchRes.details,
				isError: false,
				timestamp: Date.now(),
			};

			// Current version is 2, hit version is 2 -> MUST NOT be marked stale/superseded
			const projectedV2 = projectMemorySearchToolResult(store, toolResultMsg, { mode: "active" });
			const projectedV2Text = (projectedV2.content[0] as { text: string }).text;
			const projectedV2Json = JSON.parse(projectedV2Text) as {
				hits: Array<{ source?: string; version?: number; stale?: boolean; reason?: string }>;
			};
			const hitAfterV2 = projectedV2Json.hits.find((h) => h.source === "vault");
			expect(hitAfterV2?.stale).toBeUndefined();
			expect(hitAfterV2?.reason).toBeUndefined();
			expect(hitAfterV2?.version).toBe(2);

			// Once updated to v3, the old v2 hit MUST be marked stale/superseded
			store.upsertStructured({
				category: "preferences",
				slug: v1.entry.slug,
				title: "Preferred test runner",
				abstract: "Prefers Vitest v3",
				body: "Use Vitest with strict coverage.",
				keywords: ["vitest", "testing"],
				source: "distiller:test",
				version: 3,
			});
			const projectedV3 = projectMemorySearchToolResult(store, toolResultMsg, { mode: "active" });
			const projectedV3Text = (projectedV3.content[0] as { text: string }).text;
			const projectedV3Json = JSON.parse(projectedV3Text) as {
				hits: Array<{ stale?: boolean; reason?: string; currentVersion?: number }>;
			};
			expect(projectedV3Json.hits[0]?.stale).toBe(true);
			expect(projectedV3Json.hits[0]?.reason).toBe("superseded");
			expect(projectedV3Json.hits[0]?.currentVersion).toBe(3);
		} finally {
			db.close();
		}
	});
});
