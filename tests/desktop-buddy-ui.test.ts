import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopController } from "../src/desktop/main/controller.ts";
import { collectAllLibraryArtifacts, searchConversationMessages } from "../src/desktop/main/projection.ts";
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
});
