import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { MemoryStore } from "../../src/memory/index.ts";
import { openRuntime } from "../../src/runtime/index.ts";

const SHOT_DIR = process.env.DESKTOP_E2E_SHOT_DIR || path.join(os.tmpdir(), "mini-buddy-m8-shots-v4-9fc185b1");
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

const MEETING_NOTES_SOURCE = `# Q2 跨时区产品同步会议记录（合成样例）

- **会议参考日期**：2026-06-15（北京时间 09:30 启动）
- **参会地点**：上海（Asia/Shanghai）、旧金山（America/Los_Angeles）、伦敦（Europe/London）
- **待核对事项**：
  1. 确认北京 2026-06-15 09:30 对应的旧金山当地时间与夏令时偏移。
  2. 找出上海与伦敦在 2026-06-15 工作时段（09:00–18:00）的共同重叠窗口，用于下轮评审。

## 讨论纪要

1. **已敲定**：桌面端先保持“内置只读扩展服务 + 主进程白名单控制”边界，不直接开放任意命令行启动。（林涛提出，全体同意）
2. **已敲定**：所有文件写入与修订必须由用户逐次核对并批准后落盘。（陈默确认）
3. **行动项**：小周负责在 2026-06-18 前补充跨时区评审邀请；小陈负责完成首轮用户试用记录整理。
4. **待确认**：伦敦侧是否需要在 16:00–18:00（北京时间）窗口内预留额外演示时间，尚待小王回复。
`;

async function startMockGateway(writeDir) {
	const briefPath = path.join(writeDir, "跨时区评审会议简报.md");
	const state = { convertedText: "", overlapText: "" };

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
			const allText = JSON.stringify(inputItems);
			const toolNames = (body.tools ?? []).map((t) => t.name ?? t.function?.name).filter(Boolean);
			const isSecretary = toolNames.includes("session_create");
			const isWorker = toolNames.includes("file_write") || toolNames.includes("file_read");

			if (isSecretary) {
				if (lastItem?.role === "user" && lastText.includes("CHILD_SESSION_UPDATE")) {
					if (lastText.includes("waiting_approval")) {
						writeSseResponses(res, buildTextResponse("简报草稿已按时区核对完成，请核对上方目标文件与内容后决定是否写入。"));
						return;
					}
					if (lastText.includes("run.completed")) {
						writeSseResponses(res, buildTextResponse("已完成整理并保存 `跨时区评审会议简报.md`，你可以直接打开预览或继续交代修改。"));
						return;
					}
					writeSseResponses(res, buildTextResponse("已同步后台进展。"));
					return;
				}
				if (lastItem?.type === "function_call_output" && lastText.includes("已受理并入队")) {
					writeSseResponses(res, buildTextResponse("好的，已经交到后台整理并核对两个时区的时间，你可以继续问我其他事情。"));
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("跨时区评审")) {
					writeSseResponses(
						res,
						buildToolCallResponse("session_create", {
							title: "整理跨时区评审会议简报",
							task: "读取 会议记录.md，按 meeting-brief 方法整理，调用时间工具核对上海/旧金山/伦敦时间，经用户批准后保存为 跨时区评审会议简报.md。",
						}),
					);
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("新建未批准草稿")) {
					writeSseResponses(
						res,
						buildToolCallResponse("session_create", {
							title: "草稿确认",
							task: "尝试新建 draft-denied.md。",
						}),
					);
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("流式密钥检查")) {
					writeSseResponses(
						res,
						buildTextResponse("流式回复核对：敏感令牌 sk-V4SECRET99887766ZZZ 已完成脱敏保护。", { deltaDelayMs: 180 }),
					);
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("输入法回车确认")) {
					writeSseResponses(res, buildTextResponse("已收到完整消息，中文输入法未触发误发送。"));
					return;
				}
				writeSseResponses(res, buildTextResponse("好的，我会继续帮你跟进。"));
				return;
			}

			if (isWorker) {
				if (lastText.includes("APPROVAL_DENIED") || lastText.includes("denied by user")) {
					writeSseResponses(res, buildTextResponse("已收到拒绝，未创建 draft-denied.md。"));
					return;
				}
				if (allText.includes("draft-denied.md") && !allText.includes("denied by user")) {
					writeSseResponses(
						res,
						buildToolCallResponse("file_write", {
							path: "Q4 核对草稿 (未批准) draft-denied.md",
							content: "# 仅用于验证拒绝不落盘与窄窗长文件名可读性\n",
						}),
					);
					return;
				}
				// Follow-up edit on the existing brief using file_patch
				if (lastItem?.role === "user" && lastText.includes("备注伦敦同事确认截止")) {
					const curContent = fs.readFileSync(briefPath, "utf8");
					writeSseResponses(
						res,
						buildToolCallResponse("file_patch", {
							path: "跨时区评审会议简报.md",
							expectedVersion: sha256(curContent),
							patch:
								"*** Begin Patch\n*** Update File: 跨时区评审会议简报.md\n@@\n-- [ ] 伦敦侧确认是否在共同窗口内预留额外演示时间（小王）\n+- [ ] 伦敦侧确认是否在共同窗口内预留额外演示时间（小王，请在周四下班前回复）\n*** End Patch",
						}),
					);
					return;
				}
				if (lastText.includes("[file_patch] updated")) {
					writeSseResponses(res, buildTextResponse("已在原简报中补充伦敦侧回复截止备注。"));
					return;
				}
				if (lastText.includes("[file_write] created")) {
					writeSseResponses(res, buildTextResponse("已保存 `跨时区评审会议简报.md`，包含实时时区换算与重叠窗口核对结果。"));
					return;
				}

				// Deterministic real tool sequence driven by actual tool outputs returned from Pi/Runtime/MCP!
				const hasFileRead = allText.includes("Q2 跨时区产品同步会议记录");
				const hasSkillRead = allText.includes("会议简报整理方法");
				const hasConvert = allText.includes("UTC-07:00");
				const hasCompare = allText.includes("16:00 - 18:00");

				if (lastItem?.type === "function_call_output") {
					const outputText = typeof lastItem.output === "string" ? lastItem.output : JSON.stringify(lastItem.output);
					if (outputText.includes("America/Los_Angeles") && outputText.includes("UTC-07:00")) {
						state.convertedText = outputText;
					}
					if (outputText.includes("16:00 - 18:00") && outputText.includes("Europe/London")) {
						state.overlapText = outputText;
					}
				}

				if (!hasFileRead) {
					writeSseResponses(res, buildToolCallResponse("file_read", { path: "会议记录.md" }));
					return;
				}
				if (!hasSkillRead) {
					writeSseResponses(res, buildToolCallResponse("skill_read", { name: "meeting-brief" }));
					return;
				}
				if (!hasConvert) {
					writeSseResponses(
						res,
						buildToolCallResponse("mcp__time_tools__convert_time", {
							dateTime: "2026-06-15 09:30",
							fromTimezone: "Asia/Shanghai",
							toTimezone: "America/Los_Angeles",
						}),
					);
					return;
				}
				if (!hasCompare) {
					writeSseResponses(
						res,
						buildToolCallResponse("mcp__time_tools__compare_timezones", {
							date: "2026-06-15",
							timezones: ["Asia/Shanghai", "Europe/London"],
						}),
					);
					return;
				}

				// Build artifact using REAL verified strings returned by the child stdio MCP process!
				const laMatch = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) \(America\/Los_Angeles, (UTC[+-]\d{2}:\d{2}), ([^)]+)\)/.exec(
					state.convertedText,
				);
				const convertedLine = laMatch
					? `北京 2026-06-15 09:30 → 旧金山 ${laMatch[1]}（${laMatch[2]}，${laMatch[3]}）`
					: state.convertedText || "未获取换算结果";
				const overlapMatch = state.overlapText.includes("16:00 - 18:00")
					? "北京 16:00 - 18:00 / 伦敦 09:00 - 11:00（UTC+01:00）"
					: "未获取重叠窗口";

				const brief = `# 跨时区评审会议简报

依据《会议记录.md》整理，以下时间已按对应日期与夏令时规则核对。

## 一、已核对时区日程

| 事项 | 状态 | 换算结果 | 依据来源 |
| :--- | :--- | :--- | :--- |
| 启动会（北京 ↔ 旧金山） | 已核对 | ${convertedLine} | 《会议记录.md》· 2026-06-15 夏令时 |
| 下轮评审共同窗口 | 已核对 | ${overlapMatch} | 双方 09:00–18:00 工作时段 |

## 二、已敲定决定

- 扩展能力先保持内置只读辅助能力，不开放任意命令行启动。（来源：林涛，全体同意）
- 所有文件写入与修订必须由用户逐次核对并批准后落盘。（来源：陈默确认）

## 三、行动项清单

- [ ] 2026-06-18 前补充跨时区评审邀请（小周）
- [ ] 完成首轮用户试用记录整理（小陈）
- [ ] 伦敦侧确认是否在共同窗口内预留额外演示时间（小王）

## 四、待确认项

- 伦敦侧是否需要延长 16:00–18:00（北京时间）窗口内的演示时长，待小王回复。
`;
				writeSseResponses(
					res,
					buildToolCallResponse("file_write", { path: "跨时区评审会议简报.md", content: brief }),
				);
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

function seedMemories(dbPath) {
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
				key: "meeting-brief-format",
				title: "会议简报默认包含已核对时区与待确认项",
				content: "会议简报默认包含已核对时区与待确认项",
				userQuote: "会议简报默认包含已核对时区与待确认项",
				kind: "preference",
				pinned: true,
			},
			{ sourceSessionId: "secretary-main", sourceRunId: "seed-1", acceptEventId: 1, originMessageId: 1 },
		);
	} finally {
		void runtime.close();
	}
}

async function run() {
	const userDataDir = makeTmp("mb-e2e-v4-ud-");
	const readDir = makeTmp("mb-e2e-v4-read-");
	const writeDir = makeTmp("mb-e2e-v4-write-");
	const unrelatedCwd = makeTmp("mb-e2e-v4-cwd-");

	fs.writeFileSync(path.join(readDir, "会议记录.md"), MEETING_NOTES_SOURCE, "utf8");
	const dbPath = path.join(userDataDir, "mini-buddy.sqlite");
	const lockPath = `${dbPath}.lock`;
	const gw = await startMockGateway(writeDir);
	const mainEntry = path.resolve("dist/desktop/main.mjs");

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

	seedMemories(dbPath);

	let app;
	try {
		// Launch Electron from an UNRELATED cwd to verify bundled resource resolution (no repo cwd dependency)!
		app = await electron.launch({
			cwd: unrelatedCwd,
			args: [mainEntry, `--user-data-dir=${userDataDir}`],
			env: { ...process.env, MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" },
		});
		const win = await app.firstWindow();
		await win.setViewportSize({ width: 1320, height: 820 });
		await win.waitForSelector(".k-starter-card");

		// 1. Real Windows Tray check
		const trayOk = await app.evaluate(() => globalThis.__mbE2E.isTrayAvailable());
		assert.equal(trayOk, true, "Windows system tray must initialize");
		console.log("TRAY_INITIALIZED true");

		// 2. Settings -> 工具与技能: verify live stdio MCP connected & built-in skills loaded from unrelated cwd!
		await win.getByTestId("nav-settings").click();
		await win.getByTestId("settings-nav-tools").click();
		await win.waitForSelector('[data-testid="mcp-server-time_tools"]');
		await win.waitForFunction(
			() =>
				document.querySelector('[data-testid="mcp-server-time_tools"]')?.textContent?.includes("已连接") &&
				document.querySelector('[data-testid="skill-item-meeting-brief"]')?.textContent?.includes("只读可用"),
			null,
			{ timeout: 10_000 },
		);
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "01-settings-capabilities-light.png") });
		console.log("SHOT 01-settings-capabilities-light.png saved");

		// Test disable -> re-enable toggle via UI
		await win.locator('[data-testid="mcp-server-time_tools"]').getByRole("switch").click();
		await win.waitForFunction(
			() => document.querySelector('[data-testid="mcp-server-time_tools"]')?.textContent?.includes("已停用"),
			null,
			{ timeout: 10_000 },
		);
		await win.locator('[data-testid="mcp-server-time_tools"]').getByRole("switch").click();
		await win.waitForFunction(
			() => document.querySelector('[data-testid="mcp-server-time_tools"]')?.textContent?.includes("已连接"),
			null,
			{ timeout: 10_000 },
		);
		console.log("MCP_TOGGLE_OK");

		// 2b. Navigate between Settings sections cleanly back to editable composer
		await win.getByTestId("settings-nav-model").click();
		await win.getByTestId("input-base-url").waitFor({ state: "visible" });
		await win.getByTestId("settings-nav-folders").click();
		await win.waitForFunction(() => document.body.innerText.includes("只读资料目录"));
		await win.getByTestId("settings-close-btn").click();
		await win.waitForFunction(() => !document.querySelector('[data-testid="settings-view"]'));
		assert.equal(await win.getByTestId("composer-input").isEnabled(), true);
		console.log("SETTINGS_NAV_ROUNDTRIP_OK");

		// 2c. Clicking a starter prompt ONLY fills the draft (never auto-sends)
		await win.locator(".k-starter-card").first().click();
		const filledDraft = await win.getByTestId("composer-input").inputValue();
		assert.ok(filledDraft.trim().length > 10, "Starter button must fill a concrete draft");
		await win.waitForTimeout(200);
		assert.equal(await win.locator(".k-row.is-user").count(), 0, "Starter click must NOT auto-send");
		await win.getByTestId("composer-input").fill("");
		console.log("STARTER_FILL_NO_AUTOSEND_OK");

		// 3. Restored IME composition test: Enter while composing MUST NOT send!
		const composer = win.getByTestId("composer-input");
		await composer.focus();
		await composer.evaluate((el) => {
			el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
		});
		await composer.fill("输入法回车确认");
		await composer.evaluate((el) => {
			el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
		});
		await win.waitForTimeout(250);
		assert.equal(await win.locator(".k-row.is-user").count(), 0, "IME composing Enter must NOT submit message");
		await composer.evaluate((el) => {
			el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
			el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: false, bubbles: true, cancelable: true }));
		});
		await win.waitForFunction(() => document.body.innerText.includes("中文输入法未触发误发送"), null, { timeout: 10_000 });
		console.log("IME_GUARD_OK");

		// 4. Cohesive end-to-end real user task: file_read + skill_read("meeting-brief") + real MCP time_tools -> approval -> artifact!
		await win.getByTestId("btn-new-chat").click();
		await win.waitForSelector(".k-starter-card");
		await win.getByTestId("composer-input").fill("请根据会议记录整理跨时区评审简报并保存");
		await win.getByRole("button", { name: "发送" }).click();
		await win.waitForFunction(
			() => document.querySelector(".k-approval-target")?.textContent?.includes("跨时区评审会议简报.md"),
			null,
			{ timeout: 15_000 },
		);

		// Cross-session close-to-tray + background short-timer reminder + notification click navigation (must NOT auto-approve!)
		const sessionA = await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId());
		await win.evaluate(async (sid) => {
			const res = await window.miniBuddy.createSchedule(
				{
					name: "评审简报核对提醒",
					message: "请回到原对话确认简报写入",
					action: "notify",
					preset: "once_at",
					at: String(Date.now() + 1200),
				},
				sid,
			);
			if (!res.ok) throw new Error(res.error);
		}, sessionA);

		await win.getByTestId("btn-new-chat").click();
		await win.waitForSelector(".k-starter-card");
		await app.evaluate(() => globalThis.__mbE2E.closeWindow());
		await new Promise((r) => setTimeout(r, 250));
		assert.equal(await app.evaluate(() => globalThis.__mbE2E.isWindowVisible()), false);
		assert.equal(fs.existsSync(lockPath), true);

		let reminderNote = null;
		for (let i = 0; i < 40; i++) {
			const captured = await app.evaluate(() => globalThis.__mbE2E.getNotifications());
			reminderNote = captured.find((n) => n.kind === "reminder" && n.sessionId === sessionA);
			if (reminderNote) break;
			await new Promise((r) => setTimeout(r, 150));
		}
		assert.ok(reminderNote, "Background reminder must fire while hidden");
		assert.equal(await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), reminderNote.id), true);
		await new Promise((r) => setTimeout(r, 250));
		assert.equal(await app.evaluate(() => globalThis.__mbE2E.isWindowVisible()), true);
		assert.equal(await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId()), sessionA);
		assert.equal(await win.locator('[data-testid^="approval-card-"]').count(), 1, "Notify click must NOT auto-approve");
		console.log("BG_REMINDER_NAV_OK");

		// Reopen persistence check: full quit & restart while approval is STILL pending!
		await app.evaluate(() => globalThis.__mbE2E.quitApp());
		await app.close().catch(() => {});
		app = undefined;
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(fs.existsSync(lockPath), false, "Owner lock must be released on quit");

		app = await electron.launch({
			cwd: unrelatedCwd,
			args: [mainEntry, `--user-data-dir=${userDataDir}`],
			env: { ...process.env, MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" },
		});
		const win2 = await app.firstWindow();
		await win2.setViewportSize({ width: 1320, height: 820 });
		await win2.waitForSelector('[data-testid^="approval-card-"]', { timeout: 10_000 });
		console.log("REOPEN_PENDING_PERSISTED_OK");

		// Approve file_write -> verify real disk content matches real MCP child process calculation!
		await win2.getByRole("button", { name: "允许本次" }).click();
		const briefPath = path.join(writeDir, "跨时区评审会议简报.md");
		let briefContent = "";
		for (let i = 0; i < 60; i++) {
			if (fs.existsSync(briefPath)) {
				briefContent = fs.readFileSync(briefPath, "utf8");
				break;
			}
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.ok(briefContent.includes("2026-06-14 18:30"), "Brief must contain real converted LA time");
		assert.ok(briefContent.includes("UTC-07:00"), "Brief must contain real DST UTC offset");
		assert.ok(briefContent.includes("16:00 - 18:00"), "Brief must contain real Shanghai/London overlap");
		console.log("REAL_MCP_FACTS_VERIFIED_ON_DISK");

		// Capture SHOT 3: Light wide artifact preview (table status cells single-line, clean narrative!)
		await win2.waitForFunction(() => document.body.innerText.includes("已完成整理并保存"), null, { timeout: 10_000 });
		await win2.waitForSelector(".k-deliverable-name", { timeout: 10_000 });
		await win2.locator(".k-deliverable-name").first().click();
		await win2.waitForSelector('[data-testid="artifact-preview-pane"] table', { timeout: 10_000 });
		await win2.waitForTimeout(250);
		await win2.screenshot({ path: path.join(SHOT_DIR, "03-meeting-brief-artifact-light.png") });
		console.log("SHOT 03-meeting-brief-artifact-light.png saved");

		// Verify table status cell "已核对" rendered on a single visual line (via text Range rects, not row height!)
		const statusLineCount = await win2
			.locator('[data-testid="artifact-preview-pane"] table tbody tr')
			.first()
			.locator("td")
			.nth(1)
			.evaluate((el) => {
				const range = document.createRange();
				range.selectNodeContents(el);
				return range.getClientRects().length;
			});
		assert.equal(statusLineCount, 1, `Status table cell wrapped onto ${statusLineCount} lines`);

		// Verify GFM task-list checkboxes render cleanly without stray bullet dots
		const taskListStyle = await win2
			.locator('[data-testid="artifact-preview-pane"] ul.contains-task-list')
			.evaluate((el) => getComputedStyle(el).listStyleType);
		assert.equal(taskListStyle, "none", `Task list must not render bullet dots: ${taskListStyle}`);
		await win2.keyboard.press("Escape");

		// Capture SHOT 2: Worker Detail drawer showing expanded raw tool names & timings!
		await win2.locator(".k-record-toggle").first().click();
		await win2.getByRole("button", { name: /查看完整执行详情/ }).first().click();
		await win2.waitForSelector('[data-testid="worker-pane"]', { timeout: 5_000 });
		await win2.getByRole("button", { name: /处理过程/ }).click();
		await win2.getByRole("button", { name: "展开技术细节" }).click();
		await win2.waitForTimeout(200);
		const detailText = await win2.getByTestId("worker-pane").innerText();
		assert.ok(detailText.includes("mcp__time_tools__convert_time") && detailText.includes("skill_read"));
		assert.ok(detailText.includes("跨时区评审会议简报.md"), "Resolved decision row must show exact target filename");
		await win2.screenshot({ path: path.join(SHOT_DIR, "02-worker-detail-capabilities.png") });
		console.log("SHOT 02-worker-detail-capabilities.png saved");

		// Restored Original Worker follow-up test: patch existing brief via right-panel follow-up box!
		await win2.locator('[data-testid="worker-pane"] textarea').fill("请备注伦敦同事确认截止为周四下班前");
		await win2.locator('[data-testid="worker-pane"] button.k-send-btn').click();
		await win2.waitForSelector(".k-diff-box", { timeout: 15_000 });
		const diffOverflow = await win2
			.locator(".k-diff-scroll")
			.evaluate((el) => el.scrollWidth > el.clientWidth + 2);
		assert.equal(diffOverflow, false, "Wrapped Chinese diff must not clip horizontally inside .k-diff-scroll");
		const patchDenyBox = await win2.getByRole("button", { name: "拒绝" }).boundingBox();
		const patchAllowBox = await win2.getByRole("button", { name: "允许本次" }).boundingBox();
		assert.ok(patchDenyBox && patchAllowBox, "Patch approval buttons must both be visible");
		assert.ok(
			Math.abs(patchDenyBox.y - patchAllowBox.y) < 3,
			`Approval buttons split across rows: deny.y=${patchDenyBox.y}, allow.y=${patchAllowBox.y}`,
		);
		await win2.getByRole("button", { name: "允许本次" }).click();
		let patched = "";
		for (let i = 0; i < 60; i++) {
			patched = fs.readFileSync(briefPath, "utf8");
			if (patched.includes("请在周四下班前回复")) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.ok(patched.includes("请在周四下班前回复"), "Original Worker follow-up patch must update brief");
		console.log("WORKER_FOLLOWUP_PATCH_OK");

		// 5. Schedules view: create a REAL "自动检查" (action=run) weekly Friday 13:30 schedule!
		await win2.getByTestId("nav-schedules").click();
		await win2.getByTestId("btn-new-schedule").click();
		await win2.locator('.k-form-modal input[type="text"]').first().fill("每周评审前时区核对");
		await win2.locator(".k-form-modal textarea").fill("检查下周跨时区评审安排，有变动再通知我");
		await win2.locator(".k-form-modal select").nth(0).selectOption("run");
		await win2.locator(".k-form-modal select").nth(2).selectOption("weekly");
		await win2.locator('.k-form-modal input[type="time"]').fill("13:30");
		await win2.locator(".k-form-modal select").nth(3).selectOption("5");
		await win2.getByRole("button", { name: "创建日程" }).click();
		await win2.waitForSelector('[data-testid^="schedule-card-"]');
		await win2.waitForFunction(
			() => document.body.innerText.includes("每周五 13:30") && document.body.innerText.includes("自动检查"),
			null,
			{ timeout: 5_000 },
		);
		assert.equal((await win2.getByTestId("schedules-view").innerText()).includes("运行中"), false, "Future enabled schedule must not show 运行中");
		await win2.evaluate(() => window.miniBuddy.setTheme("dark"));
		await win2.waitForTimeout(200);
		await win2.screenshot({ path: path.join(SHOT_DIR, "04-schedules-enabled-dark.png") });
		console.log("SHOT 04-schedules-enabled-dark.png saved");
		await win2.evaluate(() => window.miniBuddy.setTheme("light"));

		// 6. Memory view: verify English storage key is hidden behind collapsed <details>!
		await win2.getByTestId("nav-settings").click();
		await win2.getByTestId("settings-nav-memory").click();
		await win2.waitForSelector('[data-testid="memory-card-meeting-brief-format"]');
		const keyVisibleBefore = await win2.locator('[data-testid="memory-card-meeting-brief-format"] code').first().isVisible();
		assert.equal(keyVisibleBefore, false, "English memory storage key must be tucked inside collapsed 详情");
		await win2.locator('[data-testid="memory-card-meeting-brief-format"] summary').click();
		const keyVisibleAfter = await win2.locator('[data-testid="memory-card-meeting-brief-format"] code').first().isVisible();
		assert.equal(keyVisibleAfter, true, "Memory key must be inspectable after expanding 详情");
		console.log("MEMORY_KEY_DETAILS_OK");

		// 7. Automation-only regressions (after review screenshots are already captured):
		//    (a) Narrow viewport + spaced/parenthesized long filename: reachable same-row buttons, zero overflow, denied file_write writes NO file
		await win2.keyboard.press("Escape");
		await win2.waitForFunction(() => !document.querySelector('[data-testid="settings-view"]'));
		await win2.getByTestId("nav-chat").click();
		await win2.setViewportSize({ width: 820, height: 560 });
		await win2.getByTestId("btn-new-chat").click();
		await win2.getByTestId("composer-input").fill("新建未批准草稿");
		await win2.getByTestId("btn-send").click();
		await win2.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });
		await win2.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
		const narrowOverflow = await win2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
		assert.equal(narrowOverflow, false, "Narrow approval view must not overflow horizontally");
		const nDenyBox = await win2.getByRole("button", { name: "拒绝" }).boundingBox();
		const nAllowBox = await win2.getByRole("button", { name: "允许本次" }).boundingBox();
		assert.ok(nDenyBox && nAllowBox && Math.abs(nDenyBox.y - nAllowBox.y) < 3, "Narrow approval buttons must stay on same row");
		assert.ok(nAllowBox.x + nAllowBox.width <= 821, "Primary approval button must stay reachable inside narrow viewport");
		await win2.getByRole("button", { name: "拒绝" }).click();
		await win2.waitForSelector('[data-testid^="settled-decision-"]', { timeout: 10_000 });
		assert.equal(fs.existsSync(path.join(writeDir, "Q4 核对草稿 (未批准) draft-denied.md")), false, "Denied file_write must NOT write");
		assert.equal(await win2.getByTestId("composer-input").isEnabled(), true, "Composer must stay usable after narrow deny");
		await win2.setViewportSize({ width: 1320, height: 820 });
		console.log("DENY_NO_WRITE_OK");

		//    (b) Streaming preview + redaction + zero duplicate
		await win2.getByTestId("btn-new-chat").click();
		await win2.getByTestId("composer-input").fill("流式密钥检查");
		await win2.getByTestId("btn-send").click();
		const sawStream = await win2
			.waitForSelector('[data-testid="streaming-preview"]', { timeout: 6_000 })
			.then(() => true)
			.catch(() => false);
		assert.equal(sawStream, true, "Streaming preview must appear before persistence");
		await win2.waitForFunction(() => document.body.innerText.includes("已完成脱敏保护"), null, { timeout: 10_000 });
		const finalText = await win2.locator(".k-chat-column").innerText();
		assert.equal(finalText.includes("V4SECRET99887766ZZZ"), false);
		assert.equal(finalText.split("流式回复核对").length - 1, 1);
		console.log("STREAM_REDACT_NO_DUP_OK");

		// Clean full quit releases lock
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
		console.log("DESKTOP_V4_E2E_PASSED");
	} finally {
		if (app) await app.close().catch(() => {});
		await gw.close().catch(() => {});
		fs.rmSync(userDataDir, { recursive: true, force: true });
		fs.rmSync(readDir, { recursive: true, force: true });
		fs.rmSync(writeDir, { recursive: true, force: true });
		fs.rmSync(unrelatedCwd, { recursive: true, force: true });
	}
}

run().catch((err) => {
	console.error("DESKTOP_V4_E2E_FAILED:", err);
	process.exitCode = 1;
});
