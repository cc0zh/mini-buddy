import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { openRuntime } from "../../src/runtime/index.ts";
import { MemoryStore } from "../../src/memory/index.ts";

const SHOT_DIR = "C:\\tmp\\mini-buddy-m8-shots-v3-9fc185b1";
fs.mkdirSync(SHOT_DIR, { recursive: true });

function makeTmp(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(text) {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function writeSseResponses(res, events) {
	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
	let i = 0;
	const pump = () => {
		if (i >= events.length) {
			res.end();
			return;
		}
		const item = events[i++];
		res.write(`event: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`);
		if (item.delayMs) setTimeout(pump, item.delayMs);
		else setImmediate(pump);
	};
	pump();
}

function buildTextResponse(text, opts = {}) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const mid = `msg_${id}`;
	const split = Math.max(1, Math.floor(text.length / 2));
	const outItem = {
		id: mid,
		type: "message",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { id: mid, type: "message", role: "assistant", status: "in_progress", content: [] } },
		{ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text.slice(0, split), delayMs: opts.deltaDelayMs ?? 120 },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text.slice(split), delayMs: 50 },
		{ type: "response.content_part.done", output_index: 0, content_index: 0, part: { type: "output_text", text, annotations: [] } },
		{ type: "response.output_item.done", output_index: 0, item: outItem },
		{
			type: "response.completed",
			response: { id, object: "response", status: "completed", output: [outItem], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } },
		},
	];
}

function buildToolCallResponse(name, argsObj, callId = `call_${Math.random().toString(16).slice(2, 10)}`) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const argsStr = JSON.stringify(argsObj);
	const item = { id: `fc_${callId}`, type: "function_call", call_id: callId, name, arguments: argsStr, status: "completed" };
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
		{ type: "response.function_call_arguments.delta", output_index: 0, delta: argsStr },
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: { id, object: "response", status: "completed", output: [item], usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 } },
		},
	];
}

const RICH_REPORT_INITIAL = `# Q4 产品体验复盘与周报汇总

## 一、本周进展概览

已完成桌面端与后台跟进闭环，支持在关闭窗口后继续执行定时提醒并在需要决策时回到原对话。

| 模块 | 状态 | 关键能力 | 负责人 |
| :--- | :--- | :--- | :--- |
| 主对话与分栏 | 已完成 | 内嵌圆角白面板、流式输出、中文输入法防误发 | 小陈 |
| 定时委托 | 已完成 | 一次与周期预设、暂停/恢复/取消、静默检查 | 小陈 |
| 托盘与通知 | 已完成 | 关闭转后台、隐私摘要、点击仅导航不代批 | 小林 |
| 个人记忆 | 已完成 | 检索查看、停用保留数据、删除二次确认 | 小陈 |

## 二、重点行动清单

- [x] 完成审批按钮紧邻目标文件名提示
- [x] 完成托盘后台与跨会话提醒导航
- [ ] 周五评审前补充首轮真实用户试用记录
- [ ] 整理下一阶段 MCP 与内置技能接入计划
`;

async function startMockGateway(writeDir) {
	const existingReport = path.join(writeDir, "周报汇总.md");
	const state = { reportVersion: sha256(RICH_REPORT_INITIAL), denyTried: false };

	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			let body = {};
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				// ignore
			}
			const inputItems = Array.isArray(body.input) ? body.input : [];
			const lastItem = inputItems[inputItems.length - 1];
			const lastText = JSON.stringify(lastItem ?? "");
			const toolNames = (body.tools ?? []).map((t) => t.name ?? t.function?.name).filter(Boolean);
			const isSecretary = toolNames.includes("session_create");
			const isWorker = toolNames.includes("file_write") || toolNames.includes("file_read");

			if (isSecretary) {
				if (lastItem?.role === "user" && lastText.includes("CHILD_SESSION_UPDATE")) {
					if (lastText.includes("waiting_approval")) {
						writeSseResponses(res, buildTextResponse("文档改动已就绪，请核对上方文件名与变更后确认。"));
						return;
					}
					if (lastText.includes("run.completed")) {
						writeSseResponses(res, buildTextResponse("已完成整理并更新 `周报汇总.md`，可点击底部直达按钮打开。"));
						return;
					}
					writeSseResponses(res, buildTextResponse("已同步后台进度。"));
					return;
				}
				if (lastItem?.type === "function_call_output" && lastText.includes("已受理并入队")) {
					writeSseResponses(res, buildTextResponse("好的，已经交到后台处理，你可以继续沟通或切到其他对话。"));
					return;
				}
				if (lastItem?.type === "function_call_output" && lastText.includes("简洁要点版")) {
					writeSseResponses(res, buildTextResponse("收到，后续会按「简洁要点版」来整理周会摘要。"));
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("新建草稿被拒测试")) {
					writeSseResponses(
						res,
						buildToolCallResponse("session_create", {
							title: "草稿新建测试",
							task: "在可写目录新建 draft-should-deny.md。",
						}),
					);
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("更新周报汇总")) {
					writeSseResponses(
						res,
						buildToolCallResponse("session_create", {
							title: "Q4 周报汇总更新",
							task: "读取并更新 周报汇总.md 的行动清单。",
						}),
					);
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("确认汇报风格")) {
					writeSseResponses(
						res,
						buildToolCallResponse("ask_user", {
							question: "本次评审周报希望采用哪种风格？",
							options: ["简洁要点版（面向团队内部）", "完整复盘版（保留表格细节）"],
						}),
					);
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("流式密钥检查")) {
					writeSseResponses(
						res,
						buildTextResponse("流式验证：令牌 sk-V3SECRET1122334455ZZZ 已完成保护。", { deltaDelayMs: 180 }),
					);
					return;
				}
				writeSseResponses(res, buildTextResponse("好的，我会帮你继续跟进。"));
				return;
			}

			if (isWorker) {
				if (lastText.includes("APPROVAL_DENIED") || lastText.includes("denied by user")) {
					writeSseResponses(res, buildTextResponse("已收到拒绝，未创建或修改文件。"));
					return;
				}
				if (lastText.includes("[file_patch] updated")) {
					state.reportVersion = sha256(fs.readFileSync(existingReport, "utf8"));
					writeSseResponses(res, buildTextResponse("已完成 `周报汇总.md` 更新。"));
					return;
				}
				if (inputItems.some((it) => it?.role === "user" && JSON.stringify(it).includes("draft-should-deny"))) {
					writeSseResponses(
						res,
						buildToolCallResponse("file_write", { path: "draft-should-deny.md", content: "# 未批准草稿\n" }),
					);
					return;
				}
				if (lastText.includes("Q4 产品体验复盘")) {
					writeSseResponses(
						res,
						buildToolCallResponse("file_patch", {
							path: "周报汇总.md",
							expectedVersion: state.reportVersion,
							patch:
								"*** Begin Patch\n*** Update File: 周报汇总.md\n@@\n - [ ] 周五评审前补充首轮真实用户试用记录\n-- [ ] 整理下一阶段 MCP 与内置技能接入计划\n+- [ ] 整理下一阶段 MCP 与内置技能接入计划（含验收标准）\n+- [ ] 复核托盘后台提醒与跨会话跳转体验\n*** End Patch",
						}),
					);
					return;
				}
				writeSseResponses(res, buildToolCallResponse("file_read", { path: "周报汇总.md" }));
				return;
			}
			writeSseResponses(res, buildTextResponse("ok"));
		});
	});

	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	return {
		baseUrl: `http://127.0.0.1:${addr.port}/v1`,
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

function seedMemoriesAndSchedules(dbPath) {
	const { runtime } = openRuntime({
		dbPath,
		defaultModel: {
			id: "local-assistant",
			name: "local-assistant",
			api: "openai-responses",
			provider: "custom",
			baseUrl: "http://127.0.0.1:1/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 1024,
		},
	});
	try {
		const store = new MemoryStore(runtime.getDatabase());
		store.upsert(
			{
				key: "weekly-report-tone",
				title: "周报表达风格",
				content: "以后周报都采用简洁要点风格，重点标出风险和下周计划",
				userQuote: "以后周报都采用简洁要点风格，重点标出风险和下周计划",
				kind: "preference",
				pinned: true,
			},
			{ sourceSessionId: "secretary-main", sourceRunId: "seed-1", acceptEventId: 1, originMessageId: 1 },
		);
		store.upsert(
			{
				key: "review-meeting-time",
				title: "桌面评审时间",
				content: "固定每周五下午两点进行桌面端体验评审",
				userQuote: "固定每周五下午两点进行桌面端体验评审",
				kind: "fact",
				pinned: false,
			},
			{ sourceSessionId: "secretary-main", sourceRunId: "seed-2", acceptEventId: 2, originMessageId: 2 },
		);
	} finally {
		void runtime.close();
	}
}

async function run() {
	const userDataDir = makeTmp("mb-e2e-v3-ud-");
	const readDir = makeTmp("mb-e2e-v3-read-");
	const writeDir = makeTmp("mb-e2e-v3-write-");
	fs.writeFileSync(path.join(readDir, "会议记录.txt"), "周五下午两点进行桌面端体验评审。\n", "utf8");
	fs.writeFileSync(path.join(writeDir, "周报汇总.md"), RICH_REPORT_INITIAL, "utf8");

	const dbPath = path.join(userDataDir, "mini-buddy.sqlite");
	const lockPath = `${dbPath}.lock`;
	const gw = await startMockGateway(writeDir);
	const mainEntry = path.resolve("dist/desktop/main.mjs");

	// Seed realistic config directly so we start clean with realistic memories.
	fs.writeFileSync(
		path.join(userDataDir, "desktop-config.json"),
		JSON.stringify(
			{
				baseUrl: gw.baseUrl,
				modelId: "local-assistant",
				api: "openai-responses",
				authMode: "keyless",
				apiKeyEnv: "OPENAI_API_KEY",
				readDirs: [readDir],
				writeDirs: [writeDir],
				theme: "light",
				memoryEnabled: true,
				hideHintShown: false,
			},
			null,
			2,
		),
		"utf8",
	);

	let app;
	try {
		app = await electron.launch({
			args: [mainEntry, `--user-data-dir=${userDataDir}`],
			env: { ...process.env, MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" },
		});
		const win = await app.firstWindow();
		await win.setViewportSize({ width: 1320, height: 820 });
		await win.waitForSelector(".starter-btn");

		// Verify real Windows Tray was created!
		const trayOk = await app.evaluate(() => globalThis.__mbE2E.isTrayAvailable());
		assert.equal(trayOk, true, "Windows system tray must initialize");
		console.log("TRAY_INITIALIZED true");

		// 1. Create realistic Schedules via UI & capture SHOT 1: Schedules management view
		await win.getByRole("button", { name: "定时委托" }).click();
		await win.getByRole("button", { name: "新建委托" }).click();
		await win.fill("#sch-name", "周五评审前准备提醒");
		await win.selectOption("#sch-preset", "weekly");
		await win.selectOption("#sch-dow", "5");
		await win.fill("#sch-time", "13:30");
		await win.fill("#sch-msg", "核对本周体验问题清单与桌面演示环境");
		await win.getByRole("button", { name: "创建" }).click();
		await win.waitForSelector('[data-testid^="schedule-card-"]');

		// Also create a conditional run schedule and pause it for rich status contrast
		await win.getByRole("button", { name: "新建委托" }).click();
		await win.fill("#sch-name", "周报目录变化检查");
		await win.selectOption("#sch-action", "run");
		await win.selectOption("#sch-preset", "weekdays");
		await win.fill("#sch-time", "17:00");
		await win.fill("#sch-msg", "检查周报汇总是否有更新，有变化再通知我，无变化保持安静");
		await win.getByRole("button", { name: "创建" }).click();
		await win.waitForFunction(() => document.querySelectorAll('[data-testid^="schedule-card-"]').length >= 2);
		await win.locator('[data-testid^="schedule-card-"]').nth(1).getByRole("button", { name: "暂停" }).click();
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "01-schedules-light.png") });
		console.log("SHOT 01-schedules-light.png saved");

		// SHOT 5: Narrow window (860x640) on Schedules view verifying clean layout
		await win.setViewportSize({ width: 860, height: 640 });
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "05-narrow-window-schedules.png") });
		console.log("SHOT 05-narrow-window-schedules.png saved");
		await win.setViewportSize({ width: 1320, height: 820 });

		// Close app cleanly, seed realistic memories, reopen to verify Memory view & screenshot
		await app.evaluate(() => globalThis.__mbE2E.quitApp());
		await app.close().catch(() => {});
		app = undefined;
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(fs.existsSync(lockPath), false, "Owner lock must be released on explicit quit");

		seedMemoriesAndSchedules(dbPath);
		await new Promise((r) => setTimeout(r, 150));

		app = await electron.launch({
			args: [mainEntry, `--user-data-dir=${userDataDir}`],
			env: { ...process.env, MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" },
		});
		const win2 = await app.firstWindow();
		await win2.setViewportSize({ width: 1320, height: 820 });
		await win2.waitForSelector(".starter-btn");

		// 2. Open Memory view -> search -> capture SHOT 2 (with inline delete confirm open!)
		await win2.getByRole("button", { name: "记忆" }).click();
		await win2.waitForSelector('[data-testid="memory-card-weekly-report-tone"]');
		await win2.locator('[data-testid="memory-card-review-meeting-time"]').getByRole("button", { name: "删除" }).click();
		await win2.waitForTimeout(180);
		await win2.screenshot({ path: path.join(SHOT_DIR, "02-memory-light.png") });
		console.log("SHOT 02-memory-light.png saved");
		await win2.getByRole("button", { name: "取消" }).click();

		// 3. Test real file_write DENY in main chat -> verifies file is NOT created!
		await win2.locator(".nav-new").click();
		const c2 = win2.locator(".composer textarea");
		await c2.fill("新建草稿被拒测试");
		await win2.getByRole("button", { name: "发送" }).click();
		await win2.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });
		await win2.getByRole("button", { name: "拒绝" }).click();
		await win2.waitForSelector('[data-testid^="settled-decision-"]', { timeout: 10_000 });
		assert.equal(fs.existsSync(path.join(writeDir, "draft-should-deny.md")), false, "Denied file_write must NOT create file");
		console.log("DENY_NO_WRITE_OK");

		// 4. Cross-session + Close-to-Tray + Background short-timer reminder + Notification click navigation!
		const sessionA = await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId());
		// Create a real short-timer once reminder (1.2s) owned by Session A via schedule_add IPC!
		await win2.evaluate(async (sid) => {
			const res = await window.miniBuddy.createSchedule(
				{
					name: "后台短时提醒验证",
					message: "请回到原对话查看待确认文档",
					action: "notify",
					preset: "once_at",
					at: String(Date.now() + 1400),
				},
				sid,
			);
			if (!res.ok) throw new Error(res.error);
		}, sessionA);

		// Also create a pending approval in Session A (update 周报汇总.md) + simultaneous question!
		await c2.fill("更新周报汇总");
		await win2.getByRole("button", { name: "发送" }).click();
		await win2.waitForFunction(
			() => document.querySelector(".decision-footer-target")?.textContent?.includes("周报汇总.md"),
			null,
			{ timeout: 15_000 },
		);

		// Verify adjacent action footer shows filename clearly!
		const footerTarget = await win2.locator(".decision-footer-target").innerText();
		assert.equal(footerTarget.includes("周报汇总.md"), true, `Expected 周报汇总.md in footer, got: ${footerTarget}`);

		// Switch to Session B and CLOSE window -> should hide to tray (NOT quit, lock stays held!)
		await win2.locator(".nav-new").click();
		await win2.waitForSelector(".starter-btn");
		await app.evaluate(() => globalThis.__mbE2E.closeWindow());
		await new Promise((r) => setTimeout(r, 300));
		const visibleAfterClose = await app.evaluate(() => globalThis.__mbE2E.isWindowVisible());
		assert.equal(visibleAfterClose, false, "Closing window with tray available must hide to tray");
		assert.equal(fs.existsSync(lockPath), true, "Lock must stay held while running in tray background");

		// Wait for real background reminder timer to fire while hidden!
		let reminderNote = null;
		for (let i = 0; i < 40; i++) {
			const captured = await app.evaluate(() => globalThis.__mbE2E.getNotifications());
			reminderNote = captured.find((n) => n.kind === "reminder" && n.sessionId === sessionA);
			if (reminderNote) break;
			await new Promise((r) => setTimeout(r, 150));
		}
		assert.ok(reminderNote, "Background reminder must fire while window is hidden to tray");
		assert.equal(reminderNote.body.includes("sk-"), false, "OS notification must stay privacy-safe");
		console.log("BACKGROUND_NOTIFY_CAPTURED", reminderNote.title, reminderNote.body);

		// Simulate clicking the OS notification -> restores window & navigates to Session A WITHOUT auto-approving!
		const clicked = await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), reminderNote.id);
		assert.equal(clicked, true);
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(await app.evaluate(() => globalThis.__mbE2E.isWindowVisible()), true);
		assert.equal(await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId()), sessionA);
		// Approval in Session A MUST still be pending (click ONLY navigates, never approves)!
		assert.equal(await win2.locator('[data-testid^="approval-card-"]').count(), 1, "Notification click must NOT auto-approve");

		// Also add a simultaneous Question card and capture SHOT 3!
		await win2.locator(".composer textarea").fill("确认汇报风格");
		await win2.getByRole("button", { name: "发送" }).click();
		await win2.waitForSelector('[data-testid^="question-card-"]', { timeout: 15_000 });
		await win2.waitForTimeout(200);
		await win2.screenshot({ path: path.join(SHOT_DIR, "03-decision-card-light.png") });
		console.log("SHOT 03-decision-card-light.png saved");

		// Resolve question and approve file_patch -> check real disk update + settled "已允许 · 已执行" label!
		await win2.locator('[data-testid^="question-card-"] .option-btn').first().click();
		await win2.getByRole("button", { name: "提交回答" }).click();
		await win2.getByRole("button", { name: "允许本次" }).click();
		let patched = "";
		for (let i = 0; i < 60; i++) {
			patched = fs.readFileSync(path.join(writeDir, "周报汇总.md"), "utf8");
			if (patched.includes("复核托盘后台提醒")) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.equal(patched.includes("复核托盘后台提醒"), true, "file_patch must update 周报汇总.md");
		await win2.waitForFunction(() => document.body.innerText.includes("已允许 · 已执行"), null, { timeout: 8_000 });

		// Open dark-mode wide artifact preview & capture SHOT 4!
		await win2.evaluate(() => window.miniBuddy.setTheme("dark"));
		await win2.locator(".artifact-quick-chip").click();
		await win2.waitForSelector(".doc-sheet table", { timeout: 10_000 });
		await win2.waitForTimeout(240);
		await win2.screenshot({ path: path.join(SHOT_DIR, "04-dark-artifact-preview.png") });
		console.log("SHOT 04-dark-artifact-preview.png saved");

		// Verify streaming preview + split-chunk redaction + zero duplicate
		await win2.evaluate(() => window.miniBuddy.setTheme("light"));
		await win2.locator(".nav-new").click();
		await win2.locator(".composer textarea").fill("流式密钥检查");
		await win2.getByRole("button", { name: "发送" }).click();
		const sawStream = await win2
			.waitForSelector('[data-testid="streaming-preview"]', { timeout: 6_000 })
			.then(() => true)
			.catch(() => false);
		assert.equal(sawStream, true, "Streaming preview must appear before persistence");
		await win2.waitForFunction(() => document.body.innerText.includes("已完成保护"), null, { timeout: 10_000 });
		const finalText = await win2.locator(".chat-column").innerText();
		assert.equal(finalText.includes("V3SECRET1122334455ZZZ"), false, "Secret must stay redacted");
		assert.equal(finalText.split("流式验证").length - 1, 1, "No duplicate persisted reply after streaming");

		// Explicit full quit -> releases lock cleanly!
		await app.evaluate(() => globalThis.__mbE2E.quitApp());
		await app.close().catch(() => {});
		app = undefined;
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(fs.existsSync(lockPath), false, "Owner lock must be released on explicit quit");

		for (const s of fs.readdirSync(SHOT_DIR).filter((f) => f.endsWith(".png"))) {
			const sz = fs.statSync(path.join(SHOT_DIR, s)).size;
			assert.ok(sz > 1000 && sz < 10 * 1024 * 1024, `Invalid shot size: ${s}`);
			console.log(`VERIFIED_SHOT ${s} ${sz}B`);
		}
		console.log("DESKTOP_V3_E2E_PASSED");
	} finally {
		if (app) await app.close().catch(() => {});
		await gw.close().catch(() => {});
		fs.rmSync(userDataDir, { recursive: true, force: true });
		fs.rmSync(readDir, { recursive: true, force: true });
		fs.rmSync(writeDir, { recursive: true, force: true });
	}
}

run().catch((err) => {
	console.error("DESKTOP_V3_E2E_FAILED:", err);
	process.exitCode = 1;
});
