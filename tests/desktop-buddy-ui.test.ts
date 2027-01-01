import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopController } from "../src/desktop/main/controller.ts";
import {
	buildDesktopSnapshot,
	buildWorkerDetail,
	collectAllLibraryArtifacts,
	searchConversationMessages,
} from "../src/desktop/main/projection.ts";
import { formatFriendlyScheduleTime, shouldShowOwnerTitle } from "../src/desktop/renderer/lib/format.ts";
import { listenFetchLoopback } from "../src/dev/loopback.ts";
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

describe("buddy-ui root-disambiguated artifacts and search", () => {
	it("refuses ambiguous same-name relative paths and resolves accurately with root hints", async () => {
		const userData = makeTempDir("mb-ui-ud-");
		const dirA = makeTempDir("mb-ui-dirA-");
		const dirB = makeTempDir("mb-ui-dirB-");
		const outsideDir = makeTempDir("mb-ui-out-");
		fs.writeFileSync(path.join(dirA, "notes.md"), "# 来自目录 A\n内容 A", "utf8");
		fs.writeFileSync(path.join(dirB, "notes.md"), "# 来自目录 B\n内容 B", "utf8");
		const outsideFile = path.join(outsideDir, "secret.md");
		fs.writeFileSync(outsideFile, "不应读取", "utf8");

		const loopback = await listenFetchLoopback();
		loopback.server.on("request", (_req, res) => {
			res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
			res.end();
		});

		const ctrl = new DesktopController({ userDataDir: userData, onPush: () => {} });
		try {
			await ctrl.saveConfig({
				baseUrl: loopback.baseUrl,
				modelId: "local-m",
				api: "openai-responses",
				authMode: "keyless",
				readDirs: [dirA, dirB],
				writeDirs: [],
			});

			const ambiguous = await ctrl.previewArtifact("notes.md");
			expect(ambiguous.ok).toBe(false);
			if (!ambiguous.ok) expect(ambiguous.error).toContain("同名文件");

			const byLabelB = await ctrl.previewArtifact("notes.md", undefined, { rootLabel: path.basename(dirB) });
			expect(byLabelB.ok).toBe(true);
			if (byLabelB.ok) expect(byLabelB.content).toContain("内容 B");

			const byPathA = await ctrl.previewArtifact("notes.md", undefined, { rootPath: dirA });
			expect(byPathA.ok).toBe(true);
			if (byPathA.ok) expect(byPathA.content).toContain("内容 A");

			const revealAmbiguous = await ctrl.resolveAuthorizedFileForReveal("notes.md");
			expect(revealAmbiguous.ok).toBe(false);

			const revealB = await ctrl.resolveAuthorizedFileForReveal("notes.md", { rootPath: dirB });
			expect(revealB.ok).toBe(true);
			if (revealB.ok)
				expect(revealB.realPath.toLowerCase()).toBe(path.join(fs.realpathSync(dirB), "notes.md").toLowerCase());

			const revealOutside = await ctrl.resolveAuthorizedFileForReveal(outsideFile);
			expect(revealOutside.ok).toBe(false);

			const attached = await ctrl.authorizeSelectedFiles([path.join(dirA, "notes.md"), outsideFile]);
			expect(attached.files).toHaveLength(1);
			expect(attached.files[0].rootLabel).toBe(path.basename(dirA));
			expect(attached.rejectedCount).toBe(1);
		} finally {
			await ctrl.dispose();
			await loopback.close();
		}
	});

	it("keeps same-name artifacts from different roots separate and searches redacted chat messages", async () => {
		const dir = makeTempDir("mb-ui-db-");
		const dbPath = path.join(dir, "test.sqlite");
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
			const run = runtime.submit(sec.id, "整理季度报告和核对清单", { inputKind: "user" });
			store.appendMessage(
				sec.id,
				{ role: "user", content: "整理季度报告和核对清单", timestamp: Date.now() },
				run.runId,
				"user",
			);
			store.appendMessage(
				sec.id,
				{
					role: "assistant",
					content: [{ type: "text", text: "好的，已生成两份同名报告：目录 A 与目录 B。" }],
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
					timestamp: Date.now() + 1,
				},
				run.runId,
				"model",
			);
			const wrk = runtime.createSession({
				id: "wrk-1",
				role: "worker",
				parentSessionId: sec.id,
				title: "双目录写入",
				systemPrompt: "w",
			});
			const wrkRun = runtime.submit(wrk.id, "write both", { inputKind: "user" });
			store.appendMessage(
				wrk.id,
				{
					role: "toolResult",
					toolCallId: "tc-a",
					toolName: "file_write",
					content: [{ type: "text", text: "created A" }],
					details: { ok: true, path: "notes.md", rootLabel: "dirA", rootPath: "C:\\work\\dirA", bytesWritten: 10 },
					isError: false,
					timestamp: Date.now(),
				},
				wrkRun.runId,
				"tool",
			);
			store.appendMessage(
				wrk.id,
				{
					role: "toolResult",
					toolCallId: "tc-b",
					toolName: "file_write",
					content: [{ type: "text", text: "created B" }],
					details: { ok: true, path: "notes.md", rootLabel: "dirB", rootPath: "C:\\work\\dirB", bytesWritten: 20 },
					isError: false,
					timestamp: Date.now() + 5,
				},
				wrkRun.runId,
				"tool",
			);

			const library = collectAllLibraryArtifacts(runtime, () => true);
			expect(library).toHaveLength(2);
			expect(library.map((i) => i.rootLabel).sort()).toEqual(["dirA", "dirB"]);

			const hits = searchConversationMessages(runtime, "同名报告");
			expect(hits).toHaveLength(1);
			expect(hits[0].role).toBe("assistant");
			expect(hits[0].sessionId).toBe("sec-1");

			expect(searchConversationMessages(runtime, "   ")).toEqual([]);
		} finally {
			store?.close();
			await runtime.close();
		}
	});

	it("disambiguates two different parent directories that share the same basename", async () => {
		const userData = makeTempDir("mb-ui-samebase-ud-");
		const parentAlpha = makeTempDir("mb-ui-alpha-");
		const parentBeta = makeTempDir("mb-ui-beta-");
		const dirAlphaNotes = path.join(parentAlpha, "notes");
		const dirBetaNotes = path.join(parentBeta, "notes");
		fs.mkdirSync(dirAlphaNotes, { recursive: true });
		fs.mkdirSync(dirBetaNotes, { recursive: true });
		fs.writeFileSync(path.join(dirAlphaNotes, "report.md"), "# Alpha Notes\nALPHA-ONLY", "utf8");
		fs.writeFileSync(path.join(dirBetaNotes, "report.md"), "# Beta Notes\nBETA-ONLY", "utf8");

		const loopback = await listenFetchLoopback();
		loopback.server.on("request", (_req, res) => {
			res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
			res.end();
		});

		const ctrl = new DesktopController({ userDataDir: userData, onPush: () => {} });
		try {
			await ctrl.saveConfig({
				baseUrl: loopback.baseUrl,
				modelId: "local-m",
				api: "openai-responses",
				authMode: "keyless",
				readDirs: [dirAlphaNotes, dirBetaNotes],
				writeDirs: [],
			});

			// rootLabel="notes" alone is ambiguous between alpha/notes and beta/notes -> MUST refuse!
			const ambiguousLabel = await ctrl.previewArtifact("report.md", undefined, { rootLabel: "notes" });
			expect(ambiguousLabel.ok).toBe(false);
			if (!ambiguousLabel.ok) {
				expect(ambiguousLabel.error).toContain("同名文件");
				expect(ambiguousLabel.error).toContain(`${path.basename(parentAlpha)}/notes`);
				expect(ambiguousLabel.error).toContain(`${path.basename(parentBeta)}/notes`);
			}

			// Exact rootPath disambiguates strictly even with identical basenames.
			const exactBeta = await ctrl.previewArtifact("report.md", undefined, { rootPath: dirBetaNotes });
			expect(exactBeta.ok).toBe(true);
			if (exactBeta.ok) expect(exactBeta.content).toContain("BETA-ONLY");

			const exactAlpha = await ctrl.previewArtifact("report.md", undefined, { rootPath: dirAlphaNotes });
			expect(exactAlpha.ok).toBe(true);
			if (exactAlpha.ok) expect(exactAlpha.content).toContain("ALPHA-ONLY");
		} finally {
			await ctrl.dispose();
			await loopback.close();
		}
	});

	it("formats schedule times concisely without seconds and deduplicates overlapping owner titles", () => {
		const now = new Date(2027, 0, 1, 12, 0, 0).getTime();
		const today = new Date(2027, 0, 1, 18, 0, 0).getTime();
		const tomorrow = new Date(2027, 0, 2, 9, 30, 0).getTime();
		const later = new Date(2027, 0, 5, 14, 5, 0).getTime();
		expect(formatFriendlyScheduleTime(today, undefined, now)).toBe("今天 18:00");
		expect(formatFriendlyScheduleTime(tomorrow, undefined, now)).toBe("明天 09:30");
		expect(formatFriendlyScheduleTime(later, undefined, now)).toBe("1月5日 14:05");

		expect(shouldShowOwnerTitle("双目录会议简报整理", "双目录整理简报")).toBe(false);
		expect(shouldShowOwnerTitle("双目录会议简报整理", "新对话")).toBe(false);
		expect(shouldShowOwnerTitle("季度预算汇总", "下周跨部门评审准备")).toBe(true);
	});

	it("partitions notifications from long chat history and preserves pending decisions without evicting conclusions", async () => {
		const dir = makeTempDir("mb-ui-hist-");
		const dbPath = path.join(dir, "hist.sqlite");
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
			const sec = runtime.createSession({ id: "sec-h", role: "secretary", systemPrompt: "s" });
			const run = runtime.submit(sec.id, "历史起点", { inputKind: "user" });
			for (let i = 0; i < 117; i++) {
				store.appendMessage(
					sec.id,
					{ role: "user", content: i === 0 ? "EARLIEST_CONCLUSION_MARKER" : `msg-${i}`, timestamp: 1000 + i * 10 },
					run.runId,
					"user",
				);
			}
			const notes = Array.from({ length: 50 }, (_, i) => ({
				kind: "notification" as const,
				id: `note-${i}`,
				severity: "report" as const,
				title: `通知 ${i}`,
				text: "进度",
				createdAt: 5000 + i,
			}));
			const snap = buildDesktopSnapshot({
				runtime,
				secretarySessionId: sec.id,
				config: {
					baseUrl: "http://127.0.0.1:1/v1",
					modelId: "m",
					api: "openai-responses",
					authMode: "keyless",
					apiKeyEnv: "OPENAI_API_KEY",
					readDirs: [],
					writeDirs: [],
					theme: "light",
					configured: true,
					envVarPresent: false,
					dbPath,
					isLoopback: true,
				},
				notifications: notes,
			});
			const coreMsgs = snap.chat.filter((c) => c.kind === "user");
			const noteMsgs = snap.chat.filter((c) => c.kind === "notification");
			expect(coreMsgs).toHaveLength(117);
			expect(coreMsgs.some((c) => c.kind === "user" && c.text.includes("EARLIEST_CONCLUSION_MARKER"))).toBe(true);
			expect(noteMsgs).toHaveLength(20);
			expect(snap.hasOlderChat).toBeUndefined();
		} finally {
			store?.close();
			await runtime.close();
		}
	});

	it("disambiguates same-name parent directories in buildWorkerDetail for mixed read/write roots", async () => {
		const dir = makeTempDir("mb-ui-wdet-");
		const pA = path.join(dir, "同父名A");
		const pB = path.join(dir, "同父名B");
		const rootA = path.join(pA, "docs");
		const rootB = path.join(pB, "docs");
		fs.mkdirSync(rootA, { recursive: true });
		fs.mkdirSync(rootB, { recursive: true });
		const dbPath = path.join(dir, "wdet.sqlite");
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
			const sec = runtime.createSession({ id: "sec-w", role: "secretary", systemPrompt: "s" });
			const wrk = runtime.createSession({
				id: "wrk-w",
				role: "worker",
				parentSessionId: sec.id,
				title: "写入同名文档",
				systemPrompt: "w",
			});
			const r = runtime.submit(wrk.id, "write", { inputKind: "user" });
			store.appendMessage(
				wrk.id,
				{
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "file_write",
					content: [{ type: "text", text: "created" }],
					details: { ok: true, path: "同名测试.md", rootLabel: "docs", rootPath: rootB, bytesWritten: 42 },
					isError: false,
					timestamp: Date.now(),
				},
				r.runId,
				"tool",
			);
			const detail = buildWorkerDetail(runtime, sec.id, wrk.id, [rootA, rootB]);
			expect(detail?.artifacts).toHaveLength(1);
			expect(detail?.artifacts[0].displayRoot).toBe("同父名B/docs");
		} finally {
			store?.close();
			await runtime.close();
		}
	});

	it("guards host restart across memory/folders/web/stale-signature while allowing non-restart theme saves and idle changes", async () => {
		const userData = makeTempDir("mb-ui-guard-ud-");
		const workDir = makeTempDir("mb-ui-guard-wd-");
		const extraDir = makeTempDir("mb-ui-guard-ex-");
		const loopback = await listenFetchLoopback();
		loopback.server.on("request", (req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
				const tools = (body.tools ?? []).map((t: { name?: string }) => t.name);
				const send = (events: Array<Record<string, unknown>>) => {
					res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
					for (const ev of events) res.write(`event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`);
					res.end();
				};
				const makeCall = (name: string, args: Record<string, unknown>) => {
					const id = `r_${Math.random().toString(16).slice(2, 8)}`;
					const cid = `c_${Math.random().toString(16).slice(2, 8)}`;
					const item = {
						id: `fc_${cid}`,
						type: "function_call",
						call_id: cid,
						name,
						arguments: JSON.stringify(args),
						status: "completed",
					};
					return [
						{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
						{ type: "response.output_item.done", output_index: 0, item },
						{
							type: "response.completed",
							response: {
								id,
								object: "response",
								status: "completed",
								output: [item],
								usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
							},
						},
					];
				};
				const makeText = (text: string) => {
					const id = `r_${Math.random().toString(16).slice(2, 8)}`;
					const out = {
						id: `m_${id}`,
						type: "message",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text, annotations: [] }],
					};
					return [
						{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
						{ type: "response.output_item.done", output_index: 0, item: out },
						{
							type: "response.completed",
							response: {
								id,
								object: "response",
								status: "completed",
								output: [out],
								usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
							},
						},
					];
				};
				if (tools.includes("session_create") && JSON.stringify(body.input).includes("create_pending")) {
					send(makeCall("session_create", { title: "待审批任务", task: "写入 guard.md" }));
					return;
				}
				if (tools.includes("file_write")) {
					send(makeCall("file_write", { path: "guard.md", content: "# Guard\n" }));
					return;
				}
				send(makeText("ok"));
			});
		});

		const ctrl = new DesktopController({ userDataDir: userData, onPush: () => {} });
		try {
			await ctrl.saveConfig({
				baseUrl: loopback.baseUrl,
				modelId: "local-m",
				api: "openai-responses",
				authMode: "keyless",
				readDirs: [workDir],
				writeDirs: [workDir],
				memoryEnabled: true,
			});
			// Idle counter-example: NO confirmation needed when nothing is active!
			const idleToggle = await ctrl.setMemoryEnabled(false);
			expect(idleToggle.ok).toBe(true);
			expect(ctrl.getSnapshot().config.memoryEnabled).toBe(false);

			// Create Session A with a live pending approval, then switch to idle Session B!
			expect(ctrl.sendMessage("create_pending").ok).toBe(true);
			for (let i = 0; i < 80; i++) {
				await new Promise((r) => setTimeout(r, 30));
				if (ctrl.getHostRestartImpact().pendingCount > 0) break;
			}
			expect(ctrl.getHostRestartImpact().pendingCount).toBeGreaterThanOrEqual(1);
			const createdB = ctrl.createConversation();
			expect(createdB.ok).toBe(true);

			// Non-restart change (theme) succeeds directly even while A has pending approval!
			const themeSave = await ctrl.saveConfig({ theme: "dark" });
			expect(themeSave.ok).toBe(true);
			expect(themeSave.needsRestartConfirm).toBeUndefined();

			// Restarting paths MUST refuse without confirmation and leave config untouched!
			const memBlocked = await ctrl.setMemoryEnabled(true);
			expect(memBlocked.ok).toBe(false);
			expect(memBlocked.needsRestartConfirm).toBe(true);
			expect(ctrl.getSnapshot().config.memoryEnabled).toBe(false);

			const dirBlocked = await ctrl.saveConfig({ readDirs: [workDir, extraDir] });
			expect(dirBlocked.ok).toBe(false);
			expect(dirBlocked.needsRestartConfirm).toBe(true);
			expect(ctrl.getSnapshot().config.readDirs).toEqual([workDir]);

			const webBlocked = await ctrl.saveConfig({ webEnabled: true });
			expect(webBlocked.ok).toBe(false);
			expect(webBlocked.needsRestartConfirm).toBe(true);
			expect(ctrl.getSnapshot().config.webEnabled).toBe(false);

			// Stale signature MUST be rejected!
			const staleTry = await ctrl.setMemoryEnabled(true, { forceRestart: true, expectedSignature: "stale-sig" });
			expect(staleTry.ok).toBe(false);
			expect(staleTry.needsRestartConfirm).toBe(true);
			expect(ctrl.getSnapshot().config.memoryEnabled).toBe(false);

			// Explicit confirmation with EXACT live signature succeeds!
			const freshImpact = ctrl.getHostRestartImpact();
			const confirmed = await ctrl.setMemoryEnabled(true, {
				forceRestart: true,
				expectedSignature: freshImpact.signature,
			});
			expect(confirmed.ok).toBe(true);
			expect(ctrl.getSnapshot().config.memoryEnabled).toBe(true);
		} finally {
			await ctrl.dispose();
			await loopback.close();
		}
	});
});
