import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	normalizeDesktopConfig,
	saveDesktopConfig,
	validateDesktopConfigForConnection,
} from "../src/desktop/main/config.ts";
import { DesktopController } from "../src/desktop/main/controller.ts";
import { extractApprovalPreview, parseUnifiedDiffLines } from "../src/desktop/main/diff.ts";
import { deleteMemoryView, listActiveMemoriesView } from "../src/desktop/main/memory-service.ts";
import { buildWorkerDetail } from "../src/desktop/main/projection.ts";
import {
	buildCronFromPreset,
	cancelScheduleById,
	createScheduleFromForm,
	listAllSchedules,
	updateScheduleFromForm,
} from "../src/desktop/main/schedule-service.ts";
import { listenFetchLoopback } from "../src/dev/loopback.ts";
import { MemoryStore } from "../src/memory/index.ts";
import { openRuntime, type RuntimeStreamEvent } from "../src/runtime/index.ts";
import { Scheduler } from "../src/scheduler/index.ts";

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

describe("desktop diff & approval preview parsing", () => {
	it("parses unified diff with old/new line numbers and handles empty input", () => {
		expect(parseUnifiedDiffLines("")).toEqual([]);
		const diff = [
			"--- a/notes/plan.md",
			"+++ b/notes/plan.md",
			"@@ -2,3 +2,3 @@",
			" keep line",
			"-old line",
			"+new line",
			" tail line",
		].join("\n");
		const parsed = parseUnifiedDiffLines(diff);
		expect(parsed.filter((l) => l.type === "del")[0]).toEqual({ type: "del", oldLine: 3, text: "old line" });
		expect(parsed.filter((l) => l.type === "add")[0]).toEqual({ type: "add", newLine: 3, text: "new line" });
	});

	it("extracts create-only file_write preview, truncation flag, and version mismatch warning", () => {
		const preview = extractApprovalPreview(
			"Approve CREATE-ONLY file_write (refuses overwrite):\nTarget: summary.md (12 bytes)\n--- preview ---\n# Hello\n…[truncated 100 chars]",
			"file_write",
			undefined,
		);
		expect(preview.targetPath).toBe("summary.md");
		expect(preview.previewText).toContain("# Hello");
		expect(preview.isTruncated).toBe(true);
		expect(preview.blocked).toBeUndefined();

		const conflict = extractApprovalPreview(
			"Approve file_patch on notes.md (VERSION MISMATCH expected=aaaa1111… actual=bbbb2222…, hunks=1):\n--- a/notes.md\n+++ b/notes.md\n@@ -1,1 +1,1 @@\n-old\n+new",
			"file_patch",
			undefined,
		);
		expect(conflict.blocked).toBe(true);
		expect(conflict.warning).toContain("外部修改");

		// Text matching VERSION MISMATCH / BLOCKED inside the actual Diff body must NOT trigger blocked!
		const benignBody = extractApprovalPreview(
			"Approve file_patch on docs/errors.md (version=1234567890ab… (matches), hunks=1):\n--- a/docs/errors.md\n+++ b/docs/errors.md\n@@ -1,1 +1,2 @@\n # Errors\n+Handle VERSION MISMATCH and BLOCKED: cleanly",
			"file_patch",
			undefined,
		);
		expect(benignBody.blocked).toBeUndefined();
		expect(benignBody.warning).toBeUndefined();

		// Filename containing spaces and parentheses must NOT truncate at the first " ("
		const spacedName = "docs/Q4 会议汇总 (终稿) — 核对版.md";
		const spacedPatch = extractApprovalPreview(
			`Approve file_patch on ${spacedName} (version=1234567890ab… (matches), hunks=1):\n--- a/${spacedName}\n+++ b/${spacedName}\n@@ -1,1 +1,2 @@\n # Title\n+Line`,
			"file_patch",
			undefined,
		);
		expect(spacedPatch.targetPath).toBe(spacedName);
		expect(spacedPatch.blocked).toBeUndefined();
	});

	it("preserves exact long filename with spaces and parentheses on ResolvedDecisionView.targetPath", async () => {
		const longSpacedPath = "归档资料/跨部门季度评审纪要与风险核对表 (最终确认版) 2026 第四季度补充说明文档.md";
		const { runtime } = openRuntime({
			dbPath: ":memory:",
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
		try {
			const sec = runtime.createSession({ id: "sec-p", role: "secretary", systemPrompt: "s" });
			const wrk = runtime.createSession({
				id: "wrk-p",
				role: "worker",
				parentSessionId: sec.id,
				title: "长名核对",
				systemPrompt: "w",
			});
			const longPrompt =
				`Approve file_patch on ${longSpacedPath} (version=abcdef123456… (matches), hunks=1):\n` +
				`${"前缀说明".repeat(80)}\n--- a/${longSpacedPath}\n+++ b/${longSpacedPath}`;
			const run = runtime.submit(wrk.id, "patch", { inputKind: "user" });
			const now = Date.now();
			const askId = "ask-long-spaced-1";
			runtime
				.getDatabase()
				.prepare(
					`INSERT INTO pending_requests
					 (id, session_id, run_id, epoch, kind, status, prompt, options_json, tool_call_id, tool_name, args_hash, args_summary_json, resource_version, decision_note, resolved_at, created_at)
					 VALUES (?, ?, ?, 1, 'approval', 'denied', ?, NULL, 'tc-1', 'file_patch', NULL, ?, NULL, ?, ?, ?)`,
				)
				.run(askId, wrk.id, run.runId, longPrompt, JSON.stringify({ path: longSpacedPath }), "暂不修改", now, now);
			const legacyPath = "Q4 汇报材料 (终稿).md";
			const legacyPrompt = `Approve file_patch on ${legacyPath} (version=abcdef123456… (matches), hunks=1):\n--- a/${legacyPath}\n+++ b/${legacyPath}`;
			runtime
				.getDatabase()
				.prepare(
					`INSERT INTO pending_requests
					 (id, session_id, run_id, epoch, kind, status, prompt, options_json, tool_call_id, tool_name, args_hash, args_summary_json, resource_version, decision_note, resolved_at, created_at)
					 VALUES (?, ?, ?, 1, 'approval', 'approved', ?, NULL, 'tc-2', 'file_patch', NULL, NULL, NULL, NULL, ?, ?)`,
				)
				.run("ask-legacy-spaced-2", wrk.id, run.runId, legacyPrompt, now + 1, now + 1);
			const detail = buildWorkerDetail(runtime, sec.id, wrk.id);
			expect(detail?.resolvedDecisions).toHaveLength(2);
			expect(detail?.resolvedDecisions[0].targetPath).toBe(longSpacedPath);
			expect(detail?.resolvedDecisions[0].decisionNote).toBe("暂不修改");
			expect(detail?.resolvedDecisions[1].targetPath).toBe(legacyPath);
		} finally {
			await runtime.close();
		}
	});
});

describe("desktop schedule & memory host services", () => {
	it("maps friendly presets to cron/once and manages schedules across two conversations with revision CAS", async () => {
		expect(
			buildCronFromPreset({ name: "a", message: "b", action: "notify", preset: "daily", timeOfDay: "08:30" }),
		).toEqual({
			kind: "cron",
			cron: "30 8 * * *",
		});
		expect(
			buildCronFromPreset({ name: "a", message: "b", action: "notify", preset: "weekdays", timeOfDay: "09:15" }),
		).toEqual({
			kind: "cron",
			cron: "15 9 * * 1-5",
		});
		expect(
			buildCronFromPreset({
				name: "a",
				message: "b",
				action: "notify",
				preset: "weekly",
				timeOfDay: "14:00",
				dayOfWeek: 5,
			}),
		).toEqual({
			kind: "cron",
			cron: "0 14 * * 5",
		});

		const { runtime } = openRuntime({
			dbPath: ":memory:",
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
		try {
			const s1 = runtime.createSession({ id: "sec-a", role: "secretary", systemPrompt: "s" });
			const s2 = runtime.createSession({ id: "sec-b", role: "secretary", systemPrompt: "s" });
			const sched = new Scheduler(runtime.getDatabase());

			const c1 = createScheduleFromForm(sched, s1.id, {
				name: "晨间简报",
				message: "整理今日待办",
				action: "notify",
				preset: "daily",
				timeOfDay: "09:00",
				timezone: "Asia/Shanghai",
			});
			expect(c1.ok).toBe(true);
			const c2 = createScheduleFromForm(sched, s2.id, {
				name: "目录巡检",
				message: "检查周报改动，有变化再通知",
				action: "run",
				preset: "weekdays",
				timeOfDay: "17:00",
				timezone: "Asia/Shanghai",
			});
			expect(c2.ok).toBe(true);

			const all = listAllSchedules(runtime, sched);
			expect(all.length).toBe(2);
			expect(all.map((x) => x.ownerSessionId).sort()).toEqual(["sec-a", "sec-b"]);

			if (c1.ok) {
				// Pause with valid revision works; stale revision is rejected.
				expect(
					updateScheduleFromForm(sched, s1.id, c1.schedule.id, c1.schedule.revision, { enabled: false }).ok,
				).toBe(true);
				expect(
					updateScheduleFromForm(sched, s1.id, c1.schedule.id, c1.schedule.revision, { enabled: true }).ok,
				).toBe(false);
				expect(cancelScheduleById(sched, s1.id, c1.schedule.id).ok).toBe(true);
			}
		} finally {
			await runtime.close();
		}
	});

	it("searches, lists, and deletes active memories without exposing deleted bodies", async () => {
		const { runtime } = openRuntime({
			dbPath: ":memory:",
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
		try {
			const sec = runtime.createSession({ id: "sec-1", role: "secretary", systemPrompt: "s" });
			const eventId = runtime.getLatestEventId() ?? 1;
			const store = new MemoryStore(runtime.getDatabase());
			const writeRes = store.upsert(
				{
					key: "report-style",
					title: "周报风格",
					content: "以后周报都用简洁要点",
					userQuote: "以后周报都用简洁要点",
					kind: "preference",
					pinned: true,
				},
				{ sourceSessionId: sec.id, sourceRunId: "run-1", acceptEventId: eventId, originMessageId: 1 },
			);
			expect(writeRes.ok).toBe(true);

			const list1 = listActiveMemoriesView(runtime, store, true);
			expect(list1.items.length).toBe(1);
			const searchHit = listActiveMemoriesView(runtime, store, true, "周报");
			expect(searchHit.items.length).toBe(1);
			expect(searchHit.items[0].content).toContain("简洁要点");

			const delRes = deleteMemoryView(runtime, store, "report-style", "sec-1");
			expect(delRes.ok).toBe(true);
			const afterDel = listActiveMemoriesView(runtime, store, true, "周报");
			expect(afterDel.items.length).toBe(0);
		} finally {
			await runtime.close();
		}
	});
});

describe("desktop config validation & secret hygiene", () => {
	it("allows loopback keyless, rejects remote keyless and pasted secret env names", () => {
		const tmp = makeTempDir("mb-desk-cfg-");
		const okCfg = normalizeDesktopConfig({
			baseUrl: "http://127.0.0.1:8080/v1",
			modelId: "local-test",
			authMode: "keyless",
			readDirs: [tmp],
		});
		expect(validateDesktopConfigForConnection(okCfg)).toBeUndefined();

		const remoteKeyless = normalizeDesktopConfig({
			baseUrl: "https://api.example.com/v1",
			modelId: "gpt-test",
			authMode: "keyless",
		});
		expect(validateDesktopConfigForConnection(remoteKeyless)).toContain("回环");

		const badEnv = normalizeDesktopConfig({
			baseUrl: "https://api.example.com/v1",
			modelId: "gpt-test",
			authMode: "env",
			apiKeyEnv: "sk-1234567890abcdef",
		});
		// Invalid env var name is normalized back to default env name, never persisted.
		expect(badEnv.apiKeyEnv).toBe("OPENAI_API_KEY");
		saveDesktopConfig(tmp, badEnv);
		const disk = fs.readFileSync(path.join(tmp, "desktop-config.json"), "utf8");
		expect(disk).not.toContain("sk-1234567890abcdef");
	});
});

describe("Runtime ephemeral stream redaction & isolation", () => {
	it("redacts secrets split across streamed chunks, excludes thinking, and clears on finish", async () => {
		const streamEvents: RuntimeStreamEvent[] = [];
		const baseModel = {
			id: "m",
			name: "m",
			api: "openai-responses" as const,
			provider: "test",
			baseUrl: "http://127.0.0.1:9999/v1",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		};

		const { runtime } = openRuntime({
			dbPath: ":memory:",
			defaultModel: baseModel,
			streamFn: async (_model, _ctx, _opts) => {
				const partial1: AssistantMessage = {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "secret internal reasoning" },
						{ type: "text", text: "Hello token sk-" },
					],
					api: "openai-responses",
					provider: "test",
					model: "m",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				};
				const partial2: AssistantMessage = {
					...partial1,
					content: [
						{ type: "thinking", thinking: "secret internal reasoning" },
						{ type: "text", text: "Hello token sk-ABCDEFGHIJKLMN123456 done" },
					],
				};
				async function* gen() {
					yield { type: "start" as const, partial: partial1 };
					yield { type: "text_delta" as const, contentIndex: 1, delta: "Hello token sk-", partial: partial1 };
					await new Promise((r) => setTimeout(r, 65));
					yield {
						type: "text_delta" as const,
						contentIndex: 1,
						delta: "ABCDEFGHIJKLMN123456 done",
						partial: partial2,
					};
					yield { type: "done" as const, reason: "stop" as const, message: partial2 };
				}
				const it = gen();
				return {
					[Symbol.asyncIterator]: () => it,
					result: async () => partial2,
				} as any;
			},
		});

		try {
			runtime.subscribeStream((ev) => streamEvents.push(ev));
			const sec = runtime.createSession({ id: "sec", role: "secretary", systemPrompt: "sys" });
			const noticeRun = runtime.submit(sec.id, "[SYSTEM_EVENT] quiet", { inputKind: "notice" });
			await runtime.waitForRun(sec.id, noticeRun.runId);
			expect(streamEvents.length).toBe(0);

			const userRun = runtime.submit(sec.id, "hi", { inputKind: "user" });
			await runtime.waitForRun(sec.id, userRun.runId);

			const streaming = streamEvents.filter((e) => e.phase === "streaming");
			expect(streaming.length).toBeGreaterThanOrEqual(1);
			for (const ev of streaming) {
				expect(ev.text).not.toContain("secret internal reasoning");
				expect(ev.text).not.toContain("ABCDEFGHIJKLMN123456");
			}
			expect(streaming.some((e) => e.text.includes("[REDACTED]"))).toBe(true);
			expect(streamEvents.at(-1)?.phase).toBe("clear");
		} finally {
			await runtime.close();
		}
	});
});

describe("DesktopController boundaries & projection", () => {
	it("enforces authorized preview roots, blocks sensitive files, and separates question/approval", async () => {
		const userData = makeTempDir("mb-ctrl-ud-");
		const workDir = makeTempDir("mb-ctrl-wd-");
		fs.writeFileSync(path.join(workDir, "ok.md"), "# 正常文档\n内容", "utf8");
		fs.writeFileSync(path.join(workDir, ".env"), "API_KEY=supersecretvalue123", "utf8");
		const loopback = await listenFetchLoopback();
		loopback.server.on("request", (_req, res) => {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end("data: [DONE]\n\n");
		});

		const ctrl = new DesktopController({
			userDataDir: userData,
			onPush: () => {},
		});
		try {
			const saveRes = await ctrl.saveConfig({
				baseUrl: loopback.baseUrl,
				modelId: "local-m",
				api: "openai-responses",
				authMode: "keyless",
				readDirs: [workDir],
				writeDirs: [workDir],
			});
			expect(saveRes.ok).toBe(true);

			const okPrev = await ctrl.previewArtifact("ok.md");
			expect(okPrev.ok).toBe(true);
			if (okPrev.ok) {
				expect(okPrev.contentKind).toBe("markdown");
				expect(okPrev.content).toContain("正常文档");
			}

			const travPrev = await ctrl.previewArtifact("../outside.txt");
			expect(travPrev.ok).toBe(false);

			const envPrev = await ctrl.previewArtifact(".env");
			expect(envPrev.ok).toBe(false);

			// Unauthorized session stop rejected
			const badStop = ctrl.stopRun("not-owned-session", "fake-run");
			expect(badStop.ok).toBe(false);
		} finally {
			await ctrl.dispose();
			await loopback.close();
		}
	});

	it("separates question vs approval, rejects denied file_write without disk write, and blocks stale re-approval", async () => {
		const userData = makeTempDir("mb-sep-ud-");
		const workDir = makeTempDir("mb-sep-wd-");
		const loopback = await listenFetchLoopback();
		loopback.server.on("request", (req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				const raw = Buffer.concat(chunks).toString("utf8");
				const body = raw ? JSON.parse(raw) : {};
				const inputItems = Array.isArray(body.input) ? body.input : [];
				const nonTimeItems = inputItems.filter(
					(it: any) => !(it?.role === "user" && JSON.stringify(it).includes("CURRENT_TIME_VIEW")),
				);
				const lastItem = nonTimeItems[nonTimeItems.length - 1];
				const lastText = JSON.stringify(lastItem ?? "");
				const inputStr = JSON.stringify(inputItems);
				const tools = (body.tools ?? []).map((t: { name?: string }) => t.name);
				const sendEvents = (events: Array<Record<string, unknown>>) => {
					res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
					for (const ev of events) {
						res.write(`event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`);
					}
					res.end();
				};
				const textResp = (text: string) => {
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
				const callResp = (name: string, args: Record<string, unknown>) => {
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

				if (tools.includes("session_create")) {
					if (lastItem?.role === "user" && lastText.includes("CHILD_SESSION_UPDATE")) {
						sendEvents(textResp("已核对后台状态。"));
						return;
					}
					if (lastItem?.role === "user" && lastText.includes("ask_me")) {
						sendEvents(callResp("ask_user", { question: "选哪种格式？", options: ["Markdown", "纯文本"] }));
						return;
					}
					if (lastItem?.role === "user" && lastText.includes("write_test")) {
						sendEvents(callResp("session_create", { title: "写入测试", task: "在可写目录创建 denied.md" }));
						return;
					}
					sendEvents(textResp("已受理。"));
					return;
				}
				if (tools.includes("file_write")) {
					if (inputStr.includes("APPROVAL_DENIED")) {
						sendEvents(textResp("已按拒绝取消写入。"));
						return;
					}
					sendEvents(callResp("file_write", { path: "denied.md", content: "should not exist" }));
					return;
				}
				sendEvents(textResp("ok"));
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
			});

			// 1. Secretary question cannot be processed via decideApproval
			expect(ctrl.sendMessage("ask_me").ok).toBe(true);
			let qCard = undefined as ReturnType<typeof ctrl.getSnapshot>["chat"][number] | undefined;
			for (let i = 0; i < 60; i++) {
				await new Promise((r) => setTimeout(r, 40));
				qCard = ctrl.getSnapshot().chat.find((c) => c.kind === "decision" && c.decisionKind === "question");
				if (qCard) break;
			}
			expect(qCard?.kind).toBe("decision");
			if (qCard?.kind === "decision") {
				const wrongApprove = ctrl.decideApproval(qCard.sessionId, qCard.askId, true);
				expect(wrongApprove.ok).toBe(false);
				expect(wrongApprove.error).toContain("提问");
				const rightAnswer = ctrl.answerQuestion(qCard.sessionId, qCard.askId, "Markdown");
				expect(rightAnswer.ok).toBe(true);
				expect(ctrl.answerQuestion(qCard.sessionId, qCard.askId, "纯文本").ok).toBe(false);
			}
			await new Promise((r) => setTimeout(r, 250));

			// 2. Worker approval cannot be processed via answerQuestion; deny writes NO file; stale approve fails
			expect(ctrl.sendMessage("write_test").ok).toBe(true);
			let aCard = undefined as ReturnType<typeof ctrl.getSnapshot>["chat"][number] | undefined;
			for (let i = 0; i < 80; i++) {
				await new Promise((r) => setTimeout(r, 40));
				aCard = ctrl.getSnapshot().chat.find((c) => c.kind === "decision" && c.decisionKind === "approval");
				if (aCard) break;
			}
			expect(aCard?.kind).toBe("decision");
			if (aCard?.kind === "decision") {
				const wrongAnswer = ctrl.answerQuestion(aCard.sessionId, aCard.askId, "同意");
				expect(wrongAnswer.ok).toBe(false);
				expect(wrongAnswer.error).toContain("审批");
				const denyRes = ctrl.decideApproval(aCard.sessionId, aCard.askId, false, "暂时不要写入");
				expect(denyRes.ok).toBe(true);
				expect(ctrl.decideApproval(aCard.sessionId, aCard.askId, true).ok).toBe(false);
			}
			await new Promise((r) => setTimeout(r, 400));
			expect(fs.existsSync(path.join(workDir, "denied.md"))).toBe(false);

			// 3. Switching conversations reuses the single Runtime and preserves history & settled decisions
			const firstSessionId = ctrl.getSnapshot().activeSessionId;
			const newConv = ctrl.createConversation();
			expect(newConv.ok).toBe(true);
			expect(newConv.sessionId).not.toBe(firstSessionId);
			expect(ctrl.getSnapshot().chat.length).toBe(0);
			expect(ctrl.selectConversation(firstSessionId).ok).toBe(true);
			expect(ctrl.getSnapshot().chat.some((c) => c.kind === "settled_decision")).toBe(true);
			expect(ctrl.getSnapshot().conversations.length).toBe(2);
		} finally {
			await ctrl.dispose();
			await loopback.close();
		}
	});

	it("blocks file_patch overwrite when external process modifies target file during pending approval", async () => {
		const userData = makeTempDir("mb-ext-ud-");
		const workDir = makeTempDir("mb-ext-wd-");
		const targetFile = path.join(workDir, "plan.md");
		const initial = "# 计划\n- 初稿\n";
		fs.writeFileSync(targetFile, initial, "utf8");
		const { createHash } = await import("node:crypto");
		const initialVer = createHash("sha256").update(initial, "utf8").digest("hex");

		const loopback = await listenFetchLoopback();
		loopback.server.on("request", (req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
				const inputItems = Array.isArray(body.input) ? body.input : [];
				const nonTimeItems = inputItems.filter(
					(it: any) => !(it?.role === "user" && JSON.stringify(it).includes("CURRENT_TIME_VIEW")),
				);
				const lastItem = nonTimeItems[nonTimeItems.length - 1];
				const lastText = JSON.stringify(lastItem ?? "");
				const tools = (body.tools ?? []).map((t: { name?: string }) => t.name);
				const sendEvents = (events: Array<Record<string, unknown>>) => {
					res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
					for (const ev of events) res.write(`event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`);
					res.end();
				};
				const textResp = (text: string) => {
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
				const callResp = (name: string, args: Record<string, unknown>) => {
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

				if (tools.includes("session_create")) {
					if (lastItem?.role === "user" && lastText.includes("update_plan")) {
						sendEvents(callResp("session_create", { title: "更新计划", task: "修改 plan.md" }));
						return;
					}
					sendEvents(textResp("好的。"));
					return;
				}
				if (tools.includes("file_patch")) {
					if (lastText.includes("APPROVAL_RESOURCE_CHANGED") || lastText.includes("VERSION_CONFLICT")) {
						sendEvents(textResp("检测到外部已修改文件，未覆盖。"));
						return;
					}
					sendEvents(
						callResp("file_patch", {
							path: "plan.md",
							expectedVersion: initialVer,
							patch: "*** Begin Patch\n*** Update File: plan.md\n@@\n - 初稿\n+- 助手改动\n*** End Patch",
						}),
					);
					return;
				}
				sendEvents(textResp("ok"));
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
			});
			expect(ctrl.sendMessage("update_plan").ok).toBe(true);
			let aCard = undefined as ReturnType<typeof ctrl.getSnapshot>["chat"][number] | undefined;
			for (let i = 0; i < 80; i++) {
				await new Promise((r) => setTimeout(r, 40));
				aCard = ctrl.getSnapshot().chat.find((c) => c.kind === "decision" && c.decisionKind === "approval");
				if (aCard) break;
			}
			expect(aCard?.kind).toBe("decision");
			// External edit happens while approval is pending!
			const externalText = "# 计划\n- 用户外部刚修改的内容\n";
			fs.writeFileSync(targetFile, externalText, "utf8");
			if (aCard?.kind === "decision") {
				expect(ctrl.decideApproval(aCard.sessionId, aCard.askId, true).ok).toBe(true);
			}
			await new Promise((r) => setTimeout(r, 450));
			expect(fs.readFileSync(targetFile, "utf8")).toBe(externalText);
		} finally {
			await ctrl.dispose();
			await loopback.close();
		}
	});
});
