import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWorkerDetail } from "../src/desktop/main/projection.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { RuntimeStore } from "../src/runtime/store.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

function makeModel() {
	return {
		id: "m",
		name: "m",
		api: "openai-responses" as const,
		provider: "t",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	};
}

async function setupWorker(dbPath: string, rootA: string, rootB: string) {
	const { runtime } = openRuntime({ dbPath, defaultModel: makeModel() });
	const store = new RuntimeStore(dbPath, runtime.getRedactor());
	const sec = runtime.createSession({ id: "sec-1", role: "secretary", systemPrompt: "s" });
	const wrk = runtime.createSession({
		id: "wrk-1",
		role: "worker",
		parentSessionId: sec.id,
		title: "同名文件审批核对",
		systemPrompt: "w",
	});
	const run1 = runtime.submit(wrk.id, "task 1", { inputKind: "user" });
	const runRow = store.getRun(wrk.id, run1.runId)!;
	const markCompleted = (runId: string) => {
		(store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
			.prepare("UPDATE runs SET status = 'completed', result_text = 'done', finished_at = ? WHERE id = ?")
			.run(Date.now(), runId);
	};
	const addDenied = (id: string, runId: string, targetPath: string, timestamp: number, toolCallId = `tc_${id}`) => {
		store.createPendingRequest({
			id,
			sessionId: wrk.id,
			runId,
			epoch: runRow.epoch,
			kind: "approval",
			prompt: `Approve CREATE-ONLY file_write (refuses overwrite):\nTarget: ${targetPath} (10 bytes)\n--- preview ---\n# Hi`,
			toolCallId,
			toolName: "file_write",
			argsSummary: { path: targetPath },
		});
		store.resolvePendingRequest({
			askId: id,
			sessionId: wrk.id,
			kind: "approval",
			status: "denied",
		});
		(store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
			.prepare("UPDATE pending_requests SET resolved_at = ? WHERE id = ?")
			.run(timestamp, id);
	};
	const addWriteSuccess = (
		runId: string,
		toolCallId: string,
		rootPath: string,
		relPath: string,
		timestamp: number,
	) => {
		store.appendMessage(
			wrk.id,
			{
				role: "toolResult",
				toolCallId,
				toolName: "file_write",
				content: [{ type: "text", text: "created" }],
				details: {
					ok: true,
					path: relPath,
					rootLabel: path.basename(rootPath),
					rootPath,
					bytesWritten: 10,
				},
				isError: false,
				timestamp,
			},
			runId,
			"tool",
		);
		(store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
			.prepare("UPDATE messages SET created_at = ? WHERE session_id = ? AND tool_call_id = ?")
			.run(timestamp, wrk.id, toolCallId);
	};
	return {
		runtime,
		store,
		secId: sec.id,
		wrkId: wrk.id,
		run1Id: run1.runId,
		markCompleted,
		addDenied,
		addWriteSuccess,
		roots: [rootA, rootB],
		close: async () => {
			store.close();
			await runtime.close();
		},
	};
}

describe("worker badge denial resolution uses exact target identity (never basename)", () => {
	it("does NOT clear denied A/docs/同名.md when B/项目B/同名.md succeeds", async () => {
		const dir = makeTempDir("mb-audit-1-");
		const rootA = path.join(dir, "A");
		const rootB = path.join(dir, "B");
		fs.mkdirSync(path.join(rootA, "docs"), { recursive: true });
		fs.mkdirSync(path.join(rootB, "项目B"), { recursive: true });
		const ctx = await setupWorker(path.join(dir, "d.sqlite"), rootA, rootB);
		try {
			ctx.addDenied("ask_a", ctx.run1Id, path.join(rootA, "docs", "同名.md"), 1000);
			ctx.addWriteSuccess(ctx.run1Id, "tc_b", rootB, "项目B/同名.md", 2000);
			ctx.markCompleted(ctx.run1Id);
			const detail = buildWorkerDetail(ctx.runtime, ctx.secId, ctx.wrkId, ctx.roots);
			expect(detail?.status).toBe("denied");
		} finally {
			await ctx.close();
		}
	});

	it("does NOT clear denied A/docs/同名.md when B/docs/同名.md succeeds (different root, same relPath)", async () => {
		const dir = makeTempDir("mb-audit-2-");
		const rootA = path.join(dir, "A");
		const rootB = path.join(dir, "B");
		fs.mkdirSync(path.join(rootA, "docs"), { recursive: true });
		fs.mkdirSync(path.join(rootB, "docs"), { recursive: true });
		const ctx = await setupWorker(path.join(dir, "d.sqlite"), rootA, rootB);
		try {
			ctx.addDenied("ask_a", ctx.run1Id, path.join(rootA, "docs", "同名.md"), 1000);
			ctx.addWriteSuccess(ctx.run1Id, "tc_b", rootB, "docs/同名.md", 2000);
			ctx.markCompleted(ctx.run1Id);
			const detail = buildWorkerDetail(ctx.runtime, ctx.secId, ctx.wrkId, ctx.roots);
			expect(detail?.status).toBe("denied");
		} finally {
			await ctx.close();
		}
	});

	it("does NOT clear denied A/docs/同名.md when A/sub/同名.md succeeds (same root, different subdir)", async () => {
		const dir = makeTempDir("mb-audit-3-");
		const rootA = path.join(dir, "A");
		const rootB = path.join(dir, "B");
		fs.mkdirSync(path.join(rootA, "docs"), { recursive: true });
		fs.mkdirSync(path.join(rootA, "sub"), { recursive: true });
		fs.mkdirSync(rootB, { recursive: true });
		const ctx = await setupWorker(path.join(dir, "d.sqlite"), rootA, rootB);
		try {
			ctx.addDenied("ask_a", ctx.run1Id, path.join(rootA, "docs", "同名.md"), 1000);
			ctx.addWriteSuccess(ctx.run1Id, "tc_sub", rootA, "sub/同名.md", 2000);
			ctx.markCompleted(ctx.run1Id);
			const detail = buildWorkerDetail(ctx.runtime, ctx.secId, ctx.wrkId, ctx.roots);
			expect(detail?.status).toBe("denied");
		} finally {
			await ctx.close();
		}
	});

	it("DOES clear denied A/docs/同名.md when EXACT same target A/docs/同名.md subsequently succeeds", async () => {
		const dir = makeTempDir("mb-audit-4-");
		const rootA = path.join(dir, "A");
		const rootB = path.join(dir, "B");
		fs.mkdirSync(path.join(rootA, "docs"), { recursive: true });
		fs.mkdirSync(rootB, { recursive: true });
		const ctx = await setupWorker(path.join(dir, "d.sqlite"), rootA, rootB);
		try {
			ctx.addDenied("ask_a", ctx.run1Id, path.join(rootA, "docs", "同名.md"), 1000);
			ctx.addWriteSuccess(ctx.run1Id, "tc_retry", rootA, "docs/同名.md", 2000);
			ctx.markCompleted(ctx.run1Id);
			const detail = buildWorkerDetail(ctx.runtime, ctx.secId, ctx.wrkId, ctx.roots);
			expect(detail?.status).toBe("completed");
		} finally {
			await ctx.close();
		}
	});

	it("stays denied when A/docs/同名.md succeeded FIRST and a later attempt on the same target was DENIED", async () => {
		const dir = makeTempDir("mb-audit-5-");
		const rootA = path.join(dir, "A");
		const rootB = path.join(dir, "B");
		fs.mkdirSync(path.join(rootA, "docs"), { recursive: true });
		fs.mkdirSync(rootB, { recursive: true });
		const ctx = await setupWorker(path.join(dir, "d.sqlite"), rootA, rootB);
		try {
			ctx.addWriteSuccess(ctx.run1Id, "tc_first", rootA, "docs/同名.md", 1000);
			ctx.addDenied("ask_later", ctx.run1Id, path.join(rootA, "docs", "同名.md"), 2000);
			ctx.markCompleted(ctx.run1Id);
			const detail = buildWorkerDetail(ctx.runtime, ctx.secId, ctx.wrkId, ctx.roots);
			expect(detail?.status).toBe("denied");
		} finally {
			await ctx.close();
		}
	});

	it("does NOT optimistically clear denial when relative target lacks unambiguous root identity across multiple roots", async () => {
		const dir = makeTempDir("mb-audit-6-");
		const rootA = path.join(dir, "A");
		const rootB = path.join(dir, "B");
		fs.mkdirSync(rootA, { recursive: true });
		fs.mkdirSync(rootB, { recursive: true });
		const ctx = await setupWorker(path.join(dir, "d.sqlite"), rootA, rootB);
		try {
			ctx.addDenied("ask_rel", ctx.run1Id, "docs/同名.md", 1000);
			ctx.addWriteSuccess(ctx.run1Id, "tc_b", rootB, "docs/同名.md", 2000);
			ctx.markCompleted(ctx.run1Id);
			const detail = buildWorkerDetail(ctx.runtime, ctx.secId, ctx.wrkId, ctx.roots);
			expect(detail?.status).toBe("denied");
		} finally {
			await ctx.close();
		}
	});

	it("returns completed for a new unrelated completed run after an earlier run was denied", async () => {
		const dir = makeTempDir("mb-audit-7-");
		const rootA = path.join(dir, "A");
		const rootB = path.join(dir, "B");
		fs.mkdirSync(path.join(rootA, "docs"), { recursive: true });
		fs.mkdirSync(rootB, { recursive: true });
		const ctx = await setupWorker(path.join(dir, "d.sqlite"), rootA, rootB);
		try {
			ctx.addDenied("ask_old", ctx.run1Id, path.join(rootA, "docs", "同名.md"), 1000);
			ctx.markCompleted(ctx.run1Id);
			const run2 = ctx.runtime.submit(ctx.wrkId, "unrelated follow-up", { inputKind: "user" });
			ctx.markCompleted(run2.runId);
			const detail = buildWorkerDetail(ctx.runtime, ctx.secId, ctx.wrkId, ctx.roots);
			expect(detail?.status).toBe("completed");
		} finally {
			await ctx.close();
		}
	});
});
