import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const SHOT_DIR = "C:\\tmp\\mini-buddy-m8-shots-v2-9fc185b1";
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
	const p1 = text.slice(0, split);
	const p2 = text.slice(split);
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
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: p1, delayMs: opts.deltaDelayMs ?? 120 },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: p2, delayMs: 60 },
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

已完成桌面端首轮可用闭环，用户可以在同一工作台完成自然对话、后台整理与文件改动确认。

| 模块 | 当前状态 | 关键产出 | 负责人 |
| :--- | :--- | :--- | :--- |
| 桌面主对话 | 已完成 | 浅色/深色双主题、流式输出、中文输入法防误发 | 小陈 |
| 后台任务委派 | 已完成 | 后台执行不阻塞聊天，状态点清晰可辨 | 小陈 |
| 文件变更确认 | 已完成 | 行号高亮对比、仅本次生效、外部改动冲突拦截 | 小林 |
| 成果阅读面板 | 优化中 | 均衡分栏、表格清单排版、继续修改直达 | 小陈 |

## 二、重点行动清单

- [x] 完成项目决策与本机桌面样式校准
- [x] 跑通从读资料到生成汇报文档的完整闭环
- [ ] 周五评审前补充首轮用户试用反馈
- [ ] 整理下一阶段记忆与定时提醒接入计划

## 三、待沟通事项

> 建议优先验证长文档阅读、窄窗口切换和外部同时编辑时的提示语是否足够清晰直白。
`;

async function startMockGateway(writeDir) {
	const existingReport = path.join(writeDir, "周报汇总.md");
	const state = { reportVersion: sha256(RICH_REPORT_INITIAL), streamedSawCount: 0 };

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
						writeSseResponses(res, buildTextResponse("文档改动已准备好，确认对比内容后即可写入。"));
						return;
					}
					if (lastText.includes("run.completed")) {
						writeSseResponses(res, buildTextResponse("已更新《Q4 产品体验复盘与周报汇总》，点击卡片即可在右侧展开阅读。"));
						return;
					}
					writeSseResponses(res, buildTextResponse("已同步后台进度。"));
					return;
				}
				if (lastItem?.type === "function_call_output" && lastText.includes("已受理并入队")) {
					writeSseResponses(res, buildTextResponse("好的，已经交到后台整理，完成后会在这里提醒你。"));
					return;
				}
				if (lastItem?.type === "function_call_output" && lastText.includes("面向团队内部")) {
					writeSseResponses(res, buildTextResponse("收到，将按「简洁要点版」来整理对外同步摘要。"));
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("整理资料目录里的重点")) {
					writeSseResponses(
						res,
						buildToolCallResponse("session_create", {
							title: "Q4 周报汇总与行动项更新",
							task: "读取工作区资料并更新 周报汇总.md 的行动清单。",
							acceptance: "保留表格结构并新增周五评审同步项。",
						}),
					);
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("先确认一下摘要风格")) {
					writeSseResponses(
						res,
						buildToolCallResponse("ask_user", {
							question: "这份汇总发给周会时，你希望侧重哪种表达风格？",
							options: ["简洁要点版（面向团队内部）", "完整复盘版（保留背景与表格）", "一页纸结论版（仅看风险与下一步）"],
						}),
					);
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("第二个对话测试")) {
					writeSseResponses(res, buildTextResponse("这是新对话的回复，之前的确认卡片和任务记录都会完整保留在原对话中。"));
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("流式密钥检查")) {
					writeSseResponses(
						res,
						buildTextResponse("流式输出验证：示例令牌 sk-E2ESECRET9988776655XYZ 已完成保护。", { deltaDelayMs: 180 }),
					);
					return;
				}
				writeSseResponses(res, buildTextResponse("好的，随时把需要处理的事情交给我就行。"));
				return;
			}

			if (isWorker) {
				if (lastText.includes("[file_patch] updated")) {
					state.reportVersion = sha256(fs.readFileSync(existingReport, "utf8"));
					writeSseResponses(res, buildTextResponse("已完成 `周报汇总.md` 更新，补充了评审会前检查与风险备注。"));
					return;
				}
				if (lastText.includes("APPROVAL_DENIED")) {
					writeSseResponses(res, buildTextResponse("已按你的意见取消这次修改，原文件保持不变。"));
					return;
				}
				if (lastText.includes("file_read") && lastText.includes("Q4 产品体验复盘")) {
					writeSseResponses(
						res,
						buildToolCallResponse("file_patch", {
							path: "周报汇总.md",
							expectedVersion: state.reportVersion,
							patch:
								"*** Begin Patch\n*** Update File: 周报汇总.md\n@@\n - [ ] 周五评审前补充首轮用户试用反馈\n-- [ ] 整理下一阶段记忆与定时提醒接入计划\n+- [ ] 整理下一阶段记忆与定时提醒接入计划（含验收标准）\n+- [ ] 同步宽屏预览与深色对比度的视觉复核结论\n*** End Patch",
						}),
					);
					return;
				}
				if (inputItems.some((it) => it?.role === "user" && JSON.stringify(it).includes("补一条"))) {
					writeSseResponses(
						res,
						buildToolCallResponse("file_patch", {
							path: "周报汇总.md",
							expectedVersion: state.reportVersion,
							patch:
								"*** Begin Patch\n*** Update File: 周报汇总.md\n@@\n - [ ] 同步宽屏预览与深色对比度的视觉复核结论\n+- [ ] 确认下周客户演示日程\n*** End Patch",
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
		state,
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

async function run() {
	const userDataDir = makeTmp("mb-e2e-v2-ud-");
	const readDir = makeTmp("mb-e2e-v2-read-");
	const writeDir = makeTmp("mb-e2e-v2-write-");
	fs.writeFileSync(path.join(readDir, "会议记录.txt"), "周五下午两点进行桌面端体验评审。\n", "utf8");
	fs.writeFileSync(path.join(writeDir, "周报汇总.md"), RICH_REPORT_INITIAL, "utf8");
	const gw = await startMockGateway(writeDir);
	const dbPath = path.join(userDataDir, "mini-buddy.sqlite");
	const lockPath = `${dbPath}.lock`;
	const mainEntry = path.resolve("dist/desktop/main.mjs");

	let app;
	try {
		app = await electron.launch({ args: [mainEntry, `--user-data-dir=${userDataDir}`] });
		const win = await app.firstWindow();
		await win.setViewportSize({ width: 1280, height: 800 });
		await win.waitForSelector(".empty-title");

		// Configure loopback keyless + read/write synthetic dirs cleanly
		await win.evaluate(
			async ({ baseUrl, readDir, writeDir }) => {
				const res = await window.miniBuddy.saveConfig({
					baseUrl,
					modelId: "local-assistant",
					api: "openai-responses",
					authMode: "keyless",
					readDirs: [readDir],
					writeDirs: [writeDir],
					theme: "light",
				});
				if (!res.ok) throw new Error(res.error);
			},
			{ baseUrl: gw.baseUrl, readDir, writeDir },
		);
		await win.waitForSelector(".starter-btn");
		await win.waitForTimeout(180);

		// SHOT 1: Configured empty state (light mode, clean brand mark, single focus, task starters)
		await win.screenshot({ path: path.join(SHOT_DIR, "01-configured-empty-light.png") });
		console.log("SHOT 01-configured-empty-light.png saved");

		// Start real task via natural starter button -> triggers file_patch Diff approval card
		await win.locator(".starter-btn").first().click();
		await win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });

		// Also trigger a simultaneous Question card so BOTH Question & Approval are visible & verified!
		const composer = win.locator(".composer textarea");
		await composer.fill("先确认一下摘要风格");
		await win.getByRole("button", { name: "发送" }).click();
		await win.waitForSelector('[data-testid^="question-card-"]', { timeout: 15_000 });
		await win.waitForTimeout(200);

		// Assert ZERO internal jargon or raw event leak in realistic view
		const viewText = await win.locator("body").innerText();
		assert.equal(viewText.includes("CHILD_SESSION_UPDATE"), false);
		assert.equal(viewText.includes("Always allow"), false);
		assert.equal(viewText.includes("精确审批"), false);

		// SHOT 2: Simultaneous Question card + Diff Approval card (light mode)
		await win.screenshot({ path: path.join(SHOT_DIR, "02-question-and-approval-light.png") });
		console.log("SHOT 02-question-and-approval-light.png saved");

		// Close & reopen WITH pending Question + pending Approval -> verify persistence & no duplicate execution!
		await app.close();
		app = undefined;
		await new Promise((r) => setTimeout(r, 250));
		assert.equal(fs.existsSync(lockPath), false, "Lock must release when closing with pending decisions");

		app = await electron.launch({ args: [mainEntry, `--user-data-dir=${userDataDir}`] });
		const winReopen = await app.firstWindow();
		await winReopen.setViewportSize({ width: 1360, height: 820 });
		await winReopen.waitForSelector('[data-testid^="approval-card-"]', { timeout: 12_000 });
		await winReopen.waitForSelector('[data-testid^="question-card-"]', { timeout: 12_000 });

		// Verify switching conversations preserves pending decisions intact!
		await winReopen.getByRole("button", { name: "新对话" }).click();
		await winReopen.waitForSelector(".starter-btn");
		const c2 = winReopen.locator(".composer textarea");
		await c2.fill("第二个对话测试");
		await winReopen.getByRole("button", { name: "发送" }).click();
		await winReopen.waitForFunction(() => document.body.innerText.includes("新对话的回复"), null, { timeout: 10_000 });

		// Switch back to the first conversation
		await winReopen.locator(".sidebar .nav-row", { hasText: "整理资料目录" }).click();
		await winReopen.waitForSelector('[data-testid^="approval-card-"]', { timeout: 10_000 });
		await winReopen.waitForSelector('[data-testid^="question-card-"]', { timeout: 10_000 });

		// Resolve Question card first
		await winReopen.locator('[data-testid^="question-card-"] .option-btn').first().click();
		await winReopen.getByRole("button", { name: "提交回答" }).click();
		await winReopen.waitForSelector('[data-testid^="settled-decision-"]', { timeout: 10_000 });

		// Approve file_patch -> verify disk actually updated!
		await winReopen.getByRole("button", { name: "允许本次" }).click();
		let updated = "";
		for (let i = 0; i < 60; i++) {
			updated = fs.readFileSync(path.join(writeDir, "周报汇总.md"), "utf8");
			if (updated.includes("同步宽屏预览与深色对比度")) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.equal(updated.includes("同步宽屏预览与深色对比度"), true, "file_patch must update 周报汇总.md on disk");

		// Open balanced wide artifact preview panel -> wait for doc sheet with table & checklist!
		await winReopen.locator(".worker-card-btn").first().click();
		await winReopen.waitForSelector(".doc-sheet table", { timeout: 10_000 });
		await winReopen.waitForTimeout(260);

		// SHOT 3: Wide balanced document-first artifact preview (light mode, rich Markdown table + checklist)
		await winReopen.screenshot({ path: path.join(SHOT_DIR, "03-wide-artifact-preview-light.png") });
		console.log("SHOT 03-wide-artifact-preview-light.png saved");

		// Trigger Diff preview inside right panel + switch to Dark Mode for SHOT 4!
		await winReopen.locator(".segmented button", { hasText: "改动" }).click();
		await winReopen.waitForSelector(".doc-diff-wrap .diff-box");
		await winReopen.evaluate(() => window.miniBuddy.setTheme("dark"));
		await winReopen.waitForTimeout(250);

		// SHOT 4: Dark mode readable Diff preview + inset rounded sheet contrast
		await winReopen.screenshot({ path: path.join(SHOT_DIR, "04-dark-diff-preview.png") });
		console.log("SHOT 04-dark-diff-preview.png saved");

		// Switch back to light, collapse panel, verify narrow window (860x640)
		await winReopen.evaluate(() => window.miniBuddy.setTheme("light"));
		await winReopen.getByRole("button", { name: "收起预览面板" }).click();
		await winReopen.setViewportSize({ width: 860, height: 640 });
		await winReopen.waitForTimeout(220);
		const box = await winReopen.locator(".composer").boundingBox();
		assert.ok(box && box.x >= 0 && box.x + box.width <= 862, "Composer must stay visible inside 860px window");

		// SHOT 5: Narrow window (860x640) with clean settled decision rows
		await winReopen.screenshot({ path: path.join(SHOT_DIR, "05-narrow-window.png") });
		console.log("SHOT 05-narrow-window.png saved");

		// Phase B: verify streaming preview appears BEFORE completion + split-chunk secret redaction + zero duplicate
		await winReopen.getByRole("button", { name: "新对话" }).click();
		await winReopen.waitForSelector(".starter-btn");
		const c3 = winReopen.locator(".composer textarea");
		await c3.fill("流式密钥检查");
		await winReopen.getByRole("button", { name: "发送" }).click();
		const sawStream = await winReopen
			.waitForSelector('[data-testid="streaming-preview"]', { timeout: 6_000 })
			.then(() => true)
			.catch(() => false);
		assert.equal(sawStream, true, "Ephemeral streaming preview must appear before final persisted message");
		await winReopen.waitForFunction(() => document.body.innerText.includes("已完成保护"), null, { timeout: 10_000 });
		const finalBody = await winReopen.locator(".chat-column").innerText();
		assert.equal(finalBody.includes("E2ESECRET9988776655XYZ"), false, "Secret must be redacted in final message");
		const occurrences = finalBody.split("流式输出验证").length - 1;
		assert.equal(occurrences, 1, "Persisted message must not duplicate after streaming ends");

		// Clean quit + lock check
		await app.close();
		app = undefined;
		await new Promise((r) => setTimeout(r, 250));
		assert.equal(fs.existsSync(lockPath), false, "Owner lock must be released on quit");

		for (const s of fs.readdirSync(SHOT_DIR).filter((f) => f.endsWith(".png"))) {
			const sz = fs.statSync(path.join(SHOT_DIR, s)).size;
			assert.ok(sz > 1000 && sz < 10 * 1024 * 1024, `Bad screenshot size: ${s}`);
			console.log(`VERIFIED_SHOT ${s} ${sz}B`);
		}
		console.log("DESKTOP_V2_E2E_PASSED");
	} finally {
		if (app) await app.close().catch(() => {});
		await gw.close().catch(() => {});
		fs.rmSync(userDataDir, { recursive: true, force: true });
		fs.rmSync(readDir, { recursive: true, force: true });
		fs.rmSync(writeDir, { recursive: true, force: true });
	}
}

run().catch((err) => {
	console.error("DESKTOP_V2_E2E_FAILED:", err);
	process.exitCode = 1;
});
