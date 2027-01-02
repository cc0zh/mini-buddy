/**
 * Real Electron GUI regression test for draft ownership, blank-conv protection,
 * send/switch race safety, double-underscore filenames, artifact doc-tab jump,
 * and non-overlapping scroll-to-bottom button.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const SHOT_DIR = process.env.DRAFT_SHOT_DIR || path.join(os.tmpdir(), "mini-buddy-m8-draft-evidence-9fc185b1");
fs.mkdirSync(SHOT_DIR, { recursive: true });

function makeTmp(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSse(res, events) {
	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
	for (const ev of events) {
		res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
	}
	res.end();
}

function textEv(text) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const mid = `msg_${id}`;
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
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_item.done", output_index: 0, item: outItem },
		{ type: "response.completed", response: { id, object: "response", status: "completed", output: [outItem], usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } } },
	];
}

function toolEv(name, argsObj) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const callId = `call_${Math.random().toString(16).slice(2, 10)}`;
	const argsStr = JSON.stringify(argsObj);
	const item = { id: `fc_${callId}`, type: "function_call", call_id: callId, name, arguments: argsStr, status: "completed" };
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
		{ type: "response.function_call_arguments.delta", output_index: 0, delta: argsStr },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id, object: "response", status: "completed", output: [item], usage: { input_tokens: 8, output_tokens: 6, total_tokens: 14 } } },
	];
}

const DOUBLE_US_FILE = "草稿__2026__.md";

async function startMockGateway() {
	const receivedUserMsgs = [];
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			let body = {};
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {}
			const inputItems = Array.isArray(body.input) ? body.input : [];
			const last = inputItems[inputItems.length - 1];
			const lastText = JSON.stringify(last ?? "");
			const allText = JSON.stringify(inputItems);
			const toolNames = (body.tools ?? []).map((t) => t.name).filter(Boolean);
			const isSecretary = toolNames.includes("session_create");

			if (isSecretary) {
				if (last?.role === "user" && !lastText.includes("CHILD_SESSION_UPDATE")) {
					const userText = Array.isArray(last.content)
						? last.content.map((b) => b.text ?? "").join("")
						: String(last.content ?? "");
					receivedUserMsgs.push(userText);
				}
				if (last?.role === "user" && lastText.includes("CHILD_SESSION_UPDATE")) {
					writeSse(res, textEv(`请核对上方 ${DOUBLE_US_FILE} 卡片。`));
					return;
				}
				if (last?.type === "function_call_output") {
					writeSse(res, textEv("已交办后台整理。"));
					return;
				}
				if (last?.role === "user" && lastText.includes("生成双下划线草稿")) {
					writeSse(res, toolEv("session_create", { title: "双下划线_报告助手", task: `创建 ${DOUBLE_US_FILE}` }));
					return;
				}
				if (last?.role === "user" && lastText.includes("秘书直接提问测试")) {
					writeSse(res, toolEv("ask_user", { question: "请先选择偏好风格", options: ["简洁", "详细"] }));
					return;
				}
				if (last?.role === "user" && lastText.includes("长列表回复测试")) {
					const longReply = Array.from({ length: 18 }, (_, i) => `- 第 ${i + 1} 条核对项：保留完整文件名 \`${DOUBLE_US_FILE}\` 与上下文`).join("\n");
					writeSse(res, textEv(longReply));
					return;
				}
				writeSse(res, textEv("已收到消息。"));
				return;
			}

			// Worker
			if (allText.includes(DOUBLE_US_FILE)) {
				if (last?.type === "function_call_output" && lastText.includes("[file_write] created")) {
					writeSse(res, textEv(`已生成 **${DOUBLE_US_FILE}**（保留双下划线与 \`__init__.py\`），请审阅。`));
					return;
				}
				writeSse(
					res,
					toolEv("file_write", {
						path: DOUBLE_US_FILE,
						content: "# 2026 双下划线核对草稿\n\n- 原文件名：`草稿__2026__.md`\n- 核对状态：已完成\n",
					}),
				);
				return;
			}
			writeSse(res, textEv("ok"));
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	return {
		baseUrl: `http://127.0.0.1:${addr.port}/v1`,
		receivedUserMsgs,
		close: () =>
			new Promise((r) => {
				server.closeAllConnections();
				server.close(() => r());
			}),
	};
}

async function run() {
	const userDataDir = makeTmp("mb-draft-ud-");
	const readDir = makeTmp("mb-draft-read-");
	const writeDir = makeTmp("mb-draft-write-");
	const gw = await startMockGateway();
	const mainEntry = path.resolve("dist/desktop/main.mjs");

	fs.writeFileSync(
		path.join(userDataDir, "desktop-config.json"),
		JSON.stringify(
			{
				baseUrl: gw.baseUrl,
				modelId: "draft-guard-model",
				api: "openai-responses",
				authMode: "keyless",
				apiKeyEnv: "OPENAI_API_KEY",
				readDirs: [readDir],
				writeDirs: [writeDir],
				theme: "light",
				memoryEnabled: true,
				hideHintShown: true,
			},
			null,
			2,
		),
		"utf8",
	);

	let app;
	try {
		app = await electron.launch({
			args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), mainEntry, `--user-data-dir=${userDataDir}`],
			env: { ...process.env, MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" },
		});
		const win = await app.firstWindow();
		await win.setViewportSize({ width: 1220, height: 780 });
		await win.waitForSelector(".k-starter-card", { timeout: 15_000 });

		const switchViaHistory = async (labelPattern) => {
			await win.keyboard.press("Control+k");
			await win.waitForSelector('[data-testid="command-palette"]');
			await win.locator('[data-testid="command-palette"]').getByRole("button", { name: /全部会话/ }).click();
			await win.locator(".k-search-row", { hasText: labelPattern }).first().click();
			await win.waitForFunction(() => !document.querySelector('[data-testid="command-palette"]'));
		};

		// 1. Create Session A with pending approval on DOUBLE_US_FILE (hide before send resolves to deterministically capture OS notification)
		const sessionAInit = await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId());
		await app.evaluate(() => globalThis.__mbE2E.closeWindow());
		await win.evaluate((sid) => window.miniBuddy.sendMessage("生成双下划线草稿", sid), sessionAInit);
		let approvalNoteA = null;
		for (let i = 0; i < 60; i++) {
			const notes = await app.evaluate(() => globalThis.__mbE2E.getNotifications());
			approvalNoteA = notes.find((n) => n.kind === "waiting_approval");
			if (approvalNoteA) break;
			await new Promise((r) => setTimeout(r, 150));
		}
		assert.ok(approvalNoteA, "Must capture waiting_approval notification for Session A");
		const sessionA = approvalNoteA.sessionId;
		assert.equal(await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), approvalNoteA.id), true);
		await win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 10_000 });

		// Also verify opening Worker A's panel before artifact exists -> lands on 任务详情 tab
		await win.locator(".k-approval-origin.is-link").first().click();
		await win.waitForSelector('[data-testid="worker-pane"]');
		assert.ok((await win.getByTestId("worker-pane").innerText()).includes("双下划线_报告助手"));
		await win.getByRole("button", { name: "关闭任务详情" }).click();

		// Type multiline Chinese + emoji draft in Session A
		const draftA = "草稿A_专属\n第二行 🚀";
		await win.getByTestId("composer-input").fill(draftA);

		// 2. Create Session B with real history + draft
		await win.getByTestId("btn-new-chat").click();
		await win.waitForSelector(".k-starter-card");
		assert.equal(await win.getByTestId("composer-input").inputValue(), "", "New conversation B must start with empty draft");
		await win.getByTestId("composer-input").fill("长列表回复测试");
		await win.getByTestId("btn-send").click();
		await win.waitForFunction(() => document.body.innerText.includes("第 18 条核对项"), null, { timeout: 15_000 });
		const sessionB = await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId());
		assert.notEqual(sessionB, sessionA);

		const draftB = "DRAFT_NOTIFY_CHECK_B\n请发给B 😄";
		await win.getByTestId("composer-input").fill(draftB);

		// Jump to Session A via captured notification -> MUST show draftA (NOT draftB!)
		assert.equal(await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), approvalNoteA.id), true);
		await win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 10_000 });
		assert.equal(await win.getByTestId("composer-input").inputValue(), draftA, "Session A MUST display its own draft, never Session B's draft");
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "01-draft-isolation-and-scroll-light.png") });
		console.log("DRAFT_ISOLATION_NOTIFY_OK");

		// Switch back to Session B -> draftB preserved!
		await switchViaHistory(/长列表回复测试/);
		await win.waitForFunction(() => document.body.innerText.includes("第 18 条核对项"), null, { timeout: 5_000 });
		assert.equal(await win.getByTestId("composer-input").inputValue(), draftB, "Session B draft must be restored");
		console.log("DRAFT_ISOLATION_MANUAL_SWITCH_OK");

		// 3. Test blank conversation C with unsent draft MUST NOT be wiped or reused!
		await win.getByTestId("btn-new-chat").click();
		await win.waitForSelector(".k-starter-card");
		const sessionC = await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId());
		assert.equal(await win.getByTestId("composer-input").inputValue(), "");
		const draftC = "占位C_未发送草稿";
		await win.getByTestId("composer-input").fill(draftC);

		// Go back to A, click + 新对话 -> MUST create Session D (NOT reuse C!)
		await switchViaHistory(/生成双下划线草稿/);
		await win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 5_000 });
		assert.equal(await win.getByTestId("composer-input").inputValue(), draftA);
		await win.getByTestId("btn-new-chat").click();
		await win.waitForSelector(".k-starter-card");
		const sessionD = await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId());
		assert.notEqual(sessionD, sessionC, "Blank conversation C holding unsent draft MUST NOT be reused");
		assert.equal(await win.getByTestId("composer-input").inputValue(), "");

		// Backend reuse check on truly blank D (no extra blank sessions created!)
		const reusedD = await win.evaluate(() => window.miniBuddy.createConversation());
		assert.equal(reusedD.ok, true);
		assert.equal(reusedD.sessionId, sessionD, "Truly blank D must be reused");

		// Verify C's draft is STILL intact!
		await win.evaluate((sid) => window.miniBuddy.selectConversation(sid), sessionC);
		await win.waitForTimeout(150);
		assert.equal(await win.getByTestId("composer-input").inputValue(), draftC, "Session C draft must survive new-conversation clicks");
		console.log("DRAFT_PROTECTED_BLANK_CONV_OK");

		// 4. Real UI send failure (on Session D where Secretary itself awaits answer) keeps draft editable!
		await win.evaluate((sid) => window.miniBuddy.selectConversation(sid), sessionD);
		await win.waitForSelector(".k-starter-card", { timeout: 5_000 });
		await win.getByTestId("composer-input").fill("秘书直接提问测试");
		await win.getByTestId("btn-send").click();
		await win.waitForSelector('[data-testid^="question-card-"]', { timeout: 15_000 });
		const draftFail = "发送失败保留草稿_测试";
		await win.getByTestId("composer-input").fill(draftFail);
		await win.getByTestId("btn-send").click();
		await win.waitForSelector('[role="alert"]', { timeout: 5_000 });
		assert.equal(await win.getByTestId("composer-input").inputValue(), draftFail, "Failed send must keep draft editable");
		// Also verify invalid targetSessionId guard rejects cleanly via IPC without throwing
		const badTarget = await win.evaluate(() => window.miniBuddy.sendMessage("should_reject", "nonexistent-session-id"));
		assert.equal(badTarget.ok, false);
		console.log("FAILED_SEND_KEEPS_DRAFT_OK");

		// 5. Race-safe send targeting exact Session B while active view switches to Session A!
		const sentRace = await win.evaluate(
			async ({ sidB, sidA }) => {
				const sendP = window.miniBuddy.sendMessage("并发归属验证_ONLY_B", sidB);
				await window.miniBuddy.selectConversation(sidA);
				return sendP;
			},
			{ sidB: sessionB, sidA: sessionA },
		);
		assert.equal(sentRace.ok, true);
		await new Promise((r) => setTimeout(r, 400));
		const snapAAfter = await win.evaluate(() => window.miniBuddy.getSnapshot());
		assert.equal(snapAAfter.activeSessionId, sessionA);
		assert.equal(
			snapAAfter.chat.some((it) => it.kind === "user" && it.text.includes("并发归属验证_ONLY_B")),
			false,
			"Race send targeted to B MUST NOT land in A",
		);
		await win.evaluate((sid) => window.miniBuddy.selectConversation(sid), sessionB);
		await win.waitForFunction(() => document.body.innerText.includes("并发归属验证_ONLY_B"), null, { timeout: 8_000 });
		assert.equal(await win.getByTestId("composer-input").inputValue(), draftB, "Session B draft must stay untouched");
		console.log("CONCURRENT_SEND_SWITCH_RACE_OK");

		// 6. Scroll-bottom non-overlap check on long Session B!
		await win.evaluate(() => {
			const sc = document.querySelector(".k-chat-scroll");
			if (sc) sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight - 160);
		});
		await win.waitForSelector(".k-float-pill", { timeout: 5_000 });
		const btnBox = await win.getByRole("button", { name: "回到底部" }).boundingBox();
		const scrollBox = await win.locator(".k-chat-scroll").boundingBox();
		assert.ok(btnBox && scrollBox && btnBox.x >= scrollBox.x && btnBox.x + btnBox.width <= scrollBox.x + scrollBox.width + 2, "scroll-bottom pill must stay inside chat bounds");
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "02-scroll-bottom-no-overlap-light.png") });
		console.log("SCROLL_BOTTOM_NO_OVERLAP_OK");

		// 7. Approve Worker A -> verify DOUBLE_US_FILE preserved in summary AND artifact card opens preview modal!
		await win.evaluate((sid) => window.miniBuddy.selectConversation(sid), sessionA);
		await win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 5_000 });
		await win.getByRole("button", { name: "允许本次" }).click();
		await win.waitForFunction(() => document.body.innerText.includes(DOUBLE_US_FILE), null, { timeout: 10_000 }).catch(() => {});
		await win.waitForSelector(".k-deliverable-name", { timeout: 10_000 });
		const secText = await win.locator(".k-assistant-body").last().innerText();
		assert.ok(secText.includes(DOUBLE_US_FILE), `Double underscore corrupted in secretary reply: ${secText}`);
		// Open TaskDrawer via 查看记录 to verify Worker's full latestResultText also preserves double underscores!
		await win.locator(".k-record-toggle").first().click();
		await win.getByRole("button", { name: /查看完整执行详情/ }).first().click();
		await win.waitForSelector('[data-testid="worker-pane"] .k-drawer-result', { timeout: 5_000 });
		const summaryText = await win.locator('[data-testid="worker-pane"] .k-drawer-result').innerText();
		assert.ok(summaryText.includes(DOUBLE_US_FILE), `Double underscore corrupted in worker result: ${summaryText}`);
		assert.ok(summaryText.includes("__init__.py"), `Double underscore in __init__.py corrupted: ${summaryText}`);
		await win.getByRole("button", { name: "关闭任务详情" }).click();

		// Click deliverable card -> opens preview pane showing content
		await win.locator(".k-deliverable-name").first().click();
		await win.waitForSelector('[data-testid="artifact-preview-pane"]', { timeout: 5_000 });
		assert.ok((await win.getByTestId("artifact-preview-pane").innerText()).includes("2026 双下划线核对草稿"));
		console.log("DOUBLE_UNDERSCORE_AND_DOC_TAB_OK");

		await app.evaluate(() => globalThis.__mbE2E.quitApp());
		await app.close().catch(() => {});
		app = undefined;
		console.log("DRAFT_REGRESSION_E2E_PASSED");
	} finally {
		if (app) await app.close().catch(() => {});
		await gw.close().catch(() => {});
		fs.rmSync(userDataDir, { recursive: true, force: true });
		fs.rmSync(readDir, { recursive: true, force: true });
		fs.rmSync(writeDir, { recursive: true, force: true });
	}
}

run().catch((err) => {
	console.error("DRAFT_REGRESSION_E2E_FAILED:", err);
	process.exitCode = 1;
});
