import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDesktopSnapshot } from "../src/desktop/main/projection.ts";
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

function makeConfig(dbPath: string) {
	return {
		baseUrl: "http://127.0.0.1:1/v1",
		modelId: "m",
		api: "openai-responses" as const,
		authMode: "keyless" as const,
		apiKeyEnv: "OPENAI_API_KEY",
		readDirs: [] as string[],
		writeDirs: [] as string[],
		theme: "light" as const,
		configured: true,
		envVarPresent: false,
		dbPath,
		isLoopback: true,
	};
}

function seedDispatchBatch(
	store: RuntimeStore,
	secId: string,
	runId: string,
	toolCallId: string,
	workerId: string,
	workerRunId: string,
) {
	store.recordToolOutcomeAtomic({
		id: `exec_${toolCallId}`,
		sessionId: secId,
		runId,
		toolCallId,
		toolName: "session_create",
		argsHash: "h1",
		argsSummary: { title: "起草周报" },
		replayPolicy: "never",
		status: "completed",
		message: {
			role: "toolResult",
			toolCallId,
			toolName: "session_create",
			content: [{ type: "text", text: "dispatched" }],
			details: { ok: true, status: "queued", sessionId: workerId, runId: workerRunId },
			isError: false,
			timestamp: Date.now(),
		},
		authSource: "tool",
		isError: false,
		durationMs: 12,
	});
}

describe("structural auto-acceptance receipt handling", () => {
	it("hides kernel-synthesized zero-token receipt when corresponding worker card is visible", async () => {
		const dir = makeTempDir("mb-rcpt-1-");
		const dbPath = path.join(dir, "d.sqlite");
		const { runtime } = openRuntime({
			dbPath,
			defaultModel: {
				id: "m",
				name: "m",
				api: "openai-responses",
				provider: "t",
				baseUrl: "http://127.0.0.1:1/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 1024,
			},
		});
		let store: RuntimeStore | undefined;
		try {
			store = new RuntimeStore(dbPath, runtime.getRedactor());
			const sec = runtime.createSession({ id: "sec-1", role: "secretary", systemPrompt: "s" });
			const wrk = runtime.createSession({
				id: "wrk_abc",
				role: "worker",
				parentSessionId: sec.id,
				title: "起草周报",
				systemPrompt: "w",
			});
			const run = runtime.submit(sec.id, "整理周报", { inputKind: "user" });
			const wrkRunId = "run_xyz";
			const exactText = `已受理并交办后台执行（wrk_abc:${wrkRunId}），完成后汇报；当前尚未交付。`;
			seedDispatchBatch(store, sec.id, run.runId, "tc_disp_1", wrk.id, wrkRunId);
			store.appendMessage(
				sec.id,
				{
					role: "assistant",
					content: [{ type: "text", text: exactText }],
					api: "openai-responses",
					provider: "t",
					model: "m",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now() + 5,
				},
				run.runId,
				"model",
			);

			const snap = buildDesktopSnapshot({
				runtime,
				secretarySessionId: sec.id,
				config: makeConfig(dbPath),
				notifications: [],
			});
			expect(snap.workers.some((w) => w.sessionId === "wrk_abc")).toBe(true);
			expect(snap.chat.some((c) => c.kind === "assistant" && c.text.includes("wrk_abc"))).toBe(false);
		} finally {
			store?.close();
			await runtime.close();
		}
	});

	it("replaces kernel auto-receipt with human-friendly copy when no worker card exists yet", async () => {
		const dir = makeTempDir("mb-rcpt-2-");
		const dbPath = path.join(dir, "d.sqlite");
		const { runtime } = openRuntime({
			dbPath,
			defaultModel: {
				id: "m",
				name: "m",
				api: "openai-responses",
				provider: "t",
				baseUrl: "http://127.0.0.1:1/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 1024,
			},
		});
		let store: RuntimeStore | undefined;
		try {
			store = new RuntimeStore(dbPath, runtime.getRedactor());
			const sec = runtime.createSession({ id: "sec-1", role: "secretary", systemPrompt: "s" });
			const run = runtime.submit(sec.id, "整理周报", { inputKind: "user" });
			const exactText = "已受理并交办后台执行（wrk_ghost:run_ghost），完成后汇报；当前尚未交付。";
			seedDispatchBatch(store, sec.id, run.runId, "tc_disp_g", "wrk_ghost", "run_ghost");
			store.appendMessage(
				sec.id,
				{
					role: "assistant",
					content: [{ type: "text", text: exactText }],
					api: "openai-responses",
					provider: "t",
					model: "m",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now() + 5,
				},
				run.runId,
				"model",
			);

			const snap = buildDesktopSnapshot({
				runtime,
				secretarySessionId: sec.id,
				config: makeConfig(dbPath),
				notifications: [],
			});
			const asst = snap.chat.find((c) => c.kind === "assistant");
			expect(asst?.kind).toBe("assistant");
			if (asst?.kind === "assistant") {
				expect(asst.text).toBe("已交办后台处理，完成后会向你汇报。");
				expect(asst.text).not.toContain("wrk_ghost");
			}
		} finally {
			store?.close();
			await runtime.close();
		}
	});

	it("NEVER hides real user message or real LLM reply (non-zero usage) containing the exact same text", async () => {
		const dir = makeTempDir("mb-rcpt-3-");
		const dbPath = path.join(dir, "d.sqlite");
		const { runtime } = openRuntime({
			dbPath,
			defaultModel: {
				id: "m",
				name: "m",
				api: "openai-responses",
				provider: "t",
				baseUrl: "http://127.0.0.1:1/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 1024,
			},
		});
		let store: RuntimeStore | undefined;
		try {
			store = new RuntimeStore(dbPath, runtime.getRedactor());
			const sec = runtime.createSession({ id: "sec-1", role: "secretary", systemPrompt: "s" });
			const wrk = runtime.createSession({
				id: "wrk_real",
				role: "worker",
				parentSessionId: sec.id,
				title: "真实引用",
				systemPrompt: "w",
			});
			const run = runtime.submit(sec.id, "quote test", { inputKind: "user" });
			const sameText = "已受理并交办后台执行（wrk_real:run_real），完成后汇报；当前尚未交付。";
			seedDispatchBatch(store, sec.id, run.runId, "tc_real", wrk.id, "run_real");
			store.appendMessage(sec.id, { role: "user", content: sameText, timestamp: Date.now() }, run.runId, "user");
			store.appendMessage(
				sec.id,
				{
					role: "assistant",
					content: [{ type: "text", text: sameText }],
					api: "openai-responses",
					provider: "t",
					model: "m",
					usage: {
						input: 12,
						output: 18,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 30,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now() + 10,
				},
				run.runId,
				"model",
			);

			const snap = buildDesktopSnapshot({
				runtime,
				secretarySessionId: sec.id,
				config: makeConfig(dbPath),
				notifications: [],
			});
			expect(snap.chat.some((c) => c.kind === "user" && c.text === sameText)).toBe(true);
			expect(snap.chat.some((c) => c.kind === "assistant" && c.text === sameText)).toBe(true);
		} finally {
			store?.close();
			await runtime.close();
		}
	});
});
