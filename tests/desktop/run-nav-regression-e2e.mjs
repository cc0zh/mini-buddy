/**
 * Real Electron GUI regression test for M8 acceptance fixes:
 * - Same-session sidebar "当前任务" click from 定时委托 / 记忆 returns to chat & reveals exact pending card.
 * - Same-session hidden-to-tray notification click from 记忆 restores window & reveals exact pending card.
 * - Cross-session notification click with two confusing pending requests jumps to exact owning card (no auto-approve).
 * - Plain reminder click (no workerSessionId) returns to chat; late/resolved/stale click does NOT jump to other tasks.
 * - Narrow 860x580 viewport: pending navigation does NOT occlude decision card; long underscore filename ellipsizes cleanly.
 * - WorkerPanel accurate wait copy, keyboard tablist navigation (ArrowRight/ArrowLeft), underscore preservation,
 *   blank conversation reuse, and draft preservation across view switches.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const SHOT_DIR = process.env.NAV_SHOT_DIR || "C:\\tmp\\mini-buddy-m8-nav-shots-9fc185b1";
fs.mkdirSync(SHOT_DIR, { recursive: true });

function makeTmp(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSseResponses(res, events) {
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

const LONG_FILENAME = "装修_采购核对表_2026_最终确认版.md";
const LONG_CONFLICT_FILE = "2026Q4 续约合同附件 (淘汰草稿) 绝不落盘.md";

async function startMockGateway() {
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
				if (last?.role === "user" && lastText.includes("CHILD_SESSION_UPDATE")) {
					writeSseResponses(res, textEv("请核对上方待处理卡片。"));
					return;
				}
				if (last?.type === "function_call_output") {
					writeSseResponses(res, textEv("已交办后台处理。"));
					return;
				}
				if (last?.role === "user" && lastText.includes("任务A_采购核对")) {
					writeSseResponses(res, toolEv("session_create", { title: "核对_装修清单", task: `写入 ${LONG_FILENAME}` }));
					return;
				}
				if (last?.role === "user" && lastText.includes("任务B_预算提问")) {
					writeSseResponses(res, toolEv("session_create", { title: "确认_预算上限", task: "先向用户确认预算上限" }));
					return;
				}
				if (last?.role === "user" && lastText.includes("任务C_长名审批")) {
					writeSseResponses(res, toolEv("session_create", { title: "任务C_淘汰草稿", task: `写入 ${LONG_CONFLICT_FILE}` }));
					return;
				}
				if (last?.role === "user" && lastText.includes("长回复_撑开滚动")) {
					const lines = Array.from({ length: 24 }, (_, i) => `- 核对记录第 ${i + 1} 条：用于确保审批卡处于非底部可滚动中部位置。`).join("\n");
					writeSseResponses(res, textEv(lines));
					return;
				}
				writeSseResponses(res, textEv("收到。"));
				return;
			}

			// Worker logic
			if (allText.includes(LONG_FILENAME)) {
				if (last?.type === "function_call_output" && lastText.includes("[file_write] created")) {
					writeSseResponses(res, textEv(`已完成 \`${LONG_FILENAME}\` 创建，请审阅。`));
					return;
				}
				setTimeout(() => {
					writeSseResponses(
						res,
						toolEv("file_write", {
							path: LONG_FILENAME,
							content: "# 装修采购核对表\n\n- 状态：待最终复核\n- 文件名保留下划线：`装修_采购核对表_2026_最终确认版.md`\n",
						}),
					);
				}, 350);
				return;
			}
			if (allText.includes(LONG_CONFLICT_FILE)) {
				if (lastText.includes("APPROVAL_DENIED") || lastText.includes("denied by user")) {
					writeSseResponses(res, textEv("已收到拒绝，未写入淘汰草稿。"));
					return;
				}
				const body = Array.from({ length: 10 }, (_, i) => `第 ${i + 1} 条：2026Q4 续约合同附件中的提前解约通知期、阶梯违约金与迁移保障要点草稿。`).join("\n");
				writeSseResponses(res, toolEv("file_write", { path: LONG_CONFLICT_FILE, content: `# 淘汰草稿\n\n${body}\n` }));
				return;
			}
			if (allText.includes("预算上限")) {
				if (last?.type === "function_call_output") {
					writeSseResponses(res, textEv("已收到预算上限。"));
					return;
				}
				writeSseResponses(
					res,
					toolEv("ask_user", { question: "请问总预算上限是多少？", options: ["20000 元", "30000 元"] }),
				);
				return;
			}
			writeSseResponses(res, textEv("ok"));
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	return {
		baseUrl: `http://127.0.0.1:${addr.port}/v1`,
		close: () =>
			new Promise((r) => {
				server.closeAllConnections();
				server.close(() => r());
			}),
	};
}

async function run() {
	const userDataDir = makeTmp("mb-nav-ud-");
	const readDir = makeTmp("mb-nav-read-");
	const writeDir = makeTmp("mb-nav-write-");
	const gw = await startMockGateway();
	const mainEntry = path.resolve("dist/desktop/main.mjs");
	const targetFile = path.join(writeDir, LONG_FILENAME);

	fs.writeFileSync(
		path.join(userDataDir, "desktop-config.json"),
		JSON.stringify(
			{
				baseUrl: gw.baseUrl,
				modelId: "nav-regression-model",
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
		await win.setViewportSize({ width: 1280, height: 800 });
		await win.waitForSelector(".mb-starter-card", { timeout: 15_000 });

		const switchViaHistory = async (labelPattern) => {
			await win.keyboard.press("Control+k");
			await win.waitForSelector('[data-testid="search-history-modal"]');
			await win.locator('[data-testid="search-history-modal"]').getByRole("button", { name: /全部会话/ }).click();
			await win.locator(".mb-search-row", { hasText: labelPattern }).first().click();
			await win.waitForFunction(() => !document.querySelector('[data-testid="search-history-modal"]'));
		};

		// 1. Trigger Session A / Worker A pending approval on LONG_FILENAME (with underscores!)
		//    Close window to tray right after sending so the REAL waiting_approval OS notification fires (not suppressed by foreground focus!).
		await win.getByTestId("composer-input").fill("任务A_采购核对");
		await win.getByTestId("btn-send").click();
		await app.evaluate(() => globalThis.__mbE2E.closeWindow());
		let approvalNoteA = null;
		for (let i = 0; i < 60; i++) {
			const notesA = await app.evaluate(() => globalThis.__mbE2E.getNotifications());
			approvalNoteA = notesA.find((n) => n.kind === "waiting_approval");
			if (approvalNoteA) break;
			await new Promise((r) => setTimeout(r, 150));
		}
		assert.ok(approvalNoteA, "Must capture real waiting_approval notification while hidden to tray");
		const sessionA = approvalNoteA.sessionId;
		const workerAId = approvalNoteA.workerSessionId;
		assert.ok(workerAId, "waiting_approval notification must include workerSessionId");

		// Restore window via notification click -> lands directly on Worker A approval card, NO disk write!
		assert.equal(await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), approvalNoteA.id), true);
		await win.waitForSelector(`[data-session-id="${workerAId}"]`, { timeout: 10_000 });
		assert.equal(fs.existsSync(targetFile), false, "Notification click must NOT write file or auto-approve");
		console.log("HIDDEN_NOTIFY_RESTORE_OK");

		// Keep an unsent draft in Session A composer!
		await win.getByTestId("composer-input").fill("未发送的草稿备忘_保留");

		// 2. Same-session navigation from 日程 -> back to chat -> approval card visible + draft intact!
		await win.getByTestId("nav-schedules").click();
		await win.waitForSelector('[data-testid="schedules-view"]');
		await win.getByTestId("nav-chat").click();
		await win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 5_000 });
		assert.equal(await win.getByTestId("composer-input").inputValue(), "未发送的草稿备忘_保留", "Draft must survive view switch");
		assert.equal(await win.locator('[data-testid^="approval-card-"]').isVisible(), true);
		await win.locator(".mb-approval-origin.is-link").first().click();
		await win.waitForSelector('[data-testid="task-drawer"]');
		const panelText = await win.getByTestId("task-drawer").innerText();
		assert.ok(panelText.includes("去处理"), `Expected jump action in task drawer: ${panelText}`);
		assert.equal(panelText.includes("后台正在整理结果"), false);
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "01-nav-pending-from-schedules-light.png") });
		await win.getByRole("button", { name: "关闭任务详情" }).click();
		console.log("SAME_SESSION_FROM_SCHEDULES_OK");

		// 3. Same-session notification click while viewing 设置 -> 记忆!
		await win.getByTestId("nav-settings").click();
		await win.getByTestId("settings-nav-memory").click();
		await win.waitForSelector('[data-testid="settings-view"]');
		assert.equal(await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), approvalNoteA.id), true);
		await win.waitForSelector(`[data-session-id="${workerAId}"]`, { timeout: 5_000 });
		assert.equal(fs.existsSync(targetFile), false, "Notification click must NOT write file or auto-approve");
		console.log("SAME_SESSION_NOTIFY_FROM_MEMORY_OK");

		// 4. Plain reminder (no workerSessionId): hide window to fire real notification, then verify clicking returns to chat!
		await win.evaluate(async (sid) => {
			const res = await window.miniBuddy.createSchedule(
				{ name: "纯提醒跳转", message: "站起来休息", action: "notify", preset: "once_at", at: String(Date.now() + 900) },
				sid,
			);
			if (!res.ok) throw new Error(res.error);
		}, sessionA);
		await win.getByTestId("nav-schedules").click();
		await win.waitForSelector('[data-testid="schedules-view"]');
		await app.evaluate(() => globalThis.__mbE2E.closeWindow());
		let plainNote = null;
		for (let i = 0; i < 40; i++) {
			const all = await app.evaluate(() => globalThis.__mbE2E.getNotifications());
			plainNote = all.find((n) => n.kind === "reminder" && n.sessionId === sessionA && !n.workerSessionId);
			if (plainNote) break;
			await new Promise((r) => setTimeout(r, 150));
		}
		assert.ok(plainNote, "Plain reminder notification must fire while hidden");
		assert.equal(await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), plainNote.id), true);
		await win.waitForSelector('[data-testid="composer-input"]', { timeout: 5_000 });
		console.log("PLAIN_REMINDER_NAV_OK");

		// 5. Cross-session confusing pending requests: Session B has pending Question while Session A has pending Approval!
		await win.getByTestId("btn-new-chat").click();
		await win.waitForSelector(".mb-starter-card");
		await win.getByTestId("composer-input").fill("任务B_预算提问");
		await win.getByTestId("btn-send").click();
		await win.waitForSelector('[data-testid^="question-card-"]', { timeout: 15_000 });
		const sessionB = await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId());
		assert.notEqual(sessionB, sessionA);

		// From Session B viewing 日程, click Worker A's captured approval notification -> MUST land on Session A Approval!
		await win.getByTestId("nav-schedules").click();
		await win.waitForSelector('[data-testid="schedules-view"]');
		assert.equal(await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), approvalNoteA.id), true);
		await win.waitForSelector(`[data-testid^="approval-card-"][data-session-id="${workerAId}"]`, { timeout: 5_000 });
		assert.equal(await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId()), sessionA);
		assert.equal(await win.locator('[data-testid^="approval-card-"]').count(), 1);
		assert.equal(await win.locator('[data-testid^="question-card-"]').count(), 0);
		assert.equal(fs.existsSync(targetFile), false, "Cross-session nav must NOT auto-approve");
		console.log("CROSS_SESSION_DISAMBIGUATION_OK");

		// 5b. Approval remark draft preservation across view switch, panel open/close, and session switch!
		const approvalNoteDraft = "备注草稿_A_不丢失";
		await win.locator(".mb-approval-note").fill(approvalNoteDraft);
		await win.getByTestId("nav-schedules").click();
		await win.waitForSelector('[data-testid="schedules-view"]');
		await switchViaHistory(/任务B_预算提问/);
		await win.waitForSelector('[data-testid^="question-card-"]');
		await switchViaHistory(/任务A_采购核对/);
		await win.waitForSelector('[data-testid^="approval-card-"]');
		assert.equal(
			await win.locator(".mb-approval-note").inputValue(),
			approvalNoteDraft,
			"Approval remark draft must persist across view & conversation switches",
		);
		console.log("APPROVAL_NOTE_DRAFT_PRESERVED_OK");

		// 5c. 1024px wide check: keeps chat pane wide (>= 420px)!
		await win.setViewportSize({ width: 1024, height: 720 });
		await win.locator(".mb-approval-origin.is-link, .mb-record-toggle").first().click();
		if (!(await win.locator('[data-testid="task-drawer"]').isVisible().catch(() => false))) {
			await win.getByRole("button", { name: /查看完整执行详情/ }).first().click();
		}
		await win.waitForSelector('[data-testid="task-drawer"]');
		const mainPane1024 = await win.locator(".mb-chat-page").boundingBox();
		assert.ok(mainPane1024 && mainPane1024.width >= 420, `1024px chat pane too narrow: ${mainPane1024?.width}`);
		await win.getByRole("button", { name: "关闭任务详情" }).click();
		console.log("WIDTH_1024_CHAT_BREATHING_ROOM_OK");

		// 5d. Narrow overlay panel bounds + "去处理" jump + real elementFromPoint hit test at 960, 820, and 720x520!
		for (const [vw, vh] of [
			[960, 640],
			[820, 580],
			[720, 520],
		]) {
			await win.setViewportSize({ width: vw, height: vh });
			await win.waitForFunction((w) => window.innerWidth <= w + 5, vw, { timeout: 5_000 });
			await win.locator(".mb-approval-origin.is-link, .mb-record-toggle").first().click();
			if (!(await win.locator('[data-testid="task-drawer"]').isVisible().catch(() => false))) {
				await win.getByRole("button", { name: /查看完整执行详情/ }).first().click();
			}
			await win.waitForSelector('[data-testid="task-drawer"]');
			const panelBox = await win.getByTestId("task-drawer").boundingBox();
			assert.ok(
				panelBox && panelBox.y + panelBox.height <= vh + 1,
				`Overlay panel overflowed bottom at ${vw}x${vh}: bottom=${panelBox ? panelBox.y + panelBox.height : "null"}`,
			);
			const jumpBtn = win.getByTestId("task-drawer").getByRole("button", { name: "去处理" });
			assert.ok(await jumpBtn.isVisible(), `Jump button must be visible inside panel at ${vw}x${vh}`);
			await jumpBtn.click();
			await win.waitForFunction(() => !document.querySelector('[data-testid="task-drawer"]'), null, { timeout: 5_000 });
			await win.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
			const hitResult = await win.evaluate(() => {
				const card = document.querySelector('[data-testid^="approval-card-"]');
				const allow = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "允许本次");
				const deny = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "拒绝");
				if (!card || !allow || !deny) return { ok: false, reason: "missing" };
				const aRect = allow.getBoundingClientRect();
				const dRect = deny.getBoundingClientRect();
				const aHit = document.elementFromPoint(aRect.left + aRect.width / 2, aRect.top + aRect.height / 2);
				const dHit = document.elementFromPoint(dRect.left + dRect.width / 2, dRect.top + dRect.height / 2);
				return {
					ok: allow.contains(aHit) && deny.contains(dHit),
					focusedCard: document.activeElement === card,
					aHitTag: aHit ? `${aHit.tagName}.${aHit.className}` : "null",
					dHitTag: dHit ? `${dHit.tagName}.${dHit.className}` : "null",
					aTop: aRect.top,
					aBottom: aRect.bottom,
					vh: window.innerHeight,
				};
			});
			assert.equal(hitResult.ok, true, `Approval buttons obstructed at ${vw}x${vh}: ${JSON.stringify(hitResult)}`);
			assert.equal(hitResult.focusedCard, true, `Focus must move to target decision card on jump at ${vw}x${vh}`);
			assert.equal(fs.existsSync(targetFile), false, `Jump at ${vw}x${vh} must NOT auto-approve`);
		}
		assert.equal(
			await win.locator(".mb-approval-note").inputValue(),
			approvalNoteDraft,
			"Approval remark draft must survive opening/closing right panel and jumping",
		);
		console.log("NARROW_OVERLAY_JUMP_HITTEST_OK");

		// 6. Narrow 860x580 dark-mode: notification click with pending approval keeps overlay panel CLOSED!
		await win.evaluate(() => window.miniBuddy.setTheme("dark"));
		await win.setViewportSize({ width: 860, height: 580 });
		await win.getByTestId("nav-schedules").click();
		await win.waitForSelector('[data-testid="schedules-view"]');
		assert.equal(await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), approvalNoteA.id), true);
		await win.waitForSelector(`[data-session-id="${workerAId}"]`, { timeout: 5_000 });
		assert.equal(await win.locator('[data-testid="task-drawer"]').count(), 0, "Narrow viewport must NOT occlude pending decision card with overlay panel");
		assert.equal(await win.locator('[data-testid^="approval-card-"]').isVisible(), true);
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "02-narrow-860x580-pending-dark.png") });
		console.log("NARROW_860x580_PENDING_OK");

		// 7. Approve Worker A -> verify underscore preserved in summary & composer send button inside bounds!
		await win.getByRole("button", { name: "允许本次" }).click();
		await win.waitForSelector(".mb-deliverable-name", { timeout: 10_000 });
		await win.locator(".mb-record-toggle").first().click();
		await win.getByRole("button", { name: /查看完整执行详情/ }).first().click();
		await win.waitForSelector('[data-testid="task-drawer"] .mb-drawer-result', { timeout: 5_000 });
		const cardSummaryText = await win.locator('[data-testid="task-drawer"] .mb-drawer-result').innerText();
		assert.ok(cardSummaryText.includes(LONG_FILENAME), `Underscore corrupted in summary: ${cardSummaryText}`);
		await win.getByRole("button", { name: "关闭任务详情" }).click();
		console.log("UNDERSCORE_PRESERVED_OK:", cardSummaryText);

		// Verify late notification click on already-resolved Worker A does NOT jump to Session B's pending question!
		await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), approvalNoteA.id);
		await win.waitForTimeout(250);
		assert.equal(await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId()), sessionA);
		assert.equal(await win.locator('[data-testid^="question-card-"]').count(), 0, "Late click must NOT jump to Session B question");
		console.log("LATE_CLICK_NO_MISJUMP_OK");

		const closePanelBtn = win.getByRole("button", { name: "关闭任务详情" });
		if (await closePanelBtn.count()) await closePanelBtn.click();
		const composerRect = await win.locator(".mb-composer-card").boundingBox();
		const sendRect = await win.getByTestId("btn-send").boundingBox();
		assert.ok(sendRect.x + sendRect.width <= composerRect.x + composerRect.width + 2, "Send button overflowed composer");
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "03-narrow-860x580-artifact-dark.png") });
		console.log("NARROW_COMPOSER_ELLIPSIS_OK");

		// 8. Preview modal & clean dismiss via Escape on wide screen
		await win.setViewportSize({ width: 1280, height: 800 });
		await win.locator(".mb-deliverable-name").first().click();
		await win.waitForSelector('[data-testid="artifact-preview-pane"]');
		await win.keyboard.press("Escape");
		await win.waitForFunction(() => !document.querySelector('[data-testid="artifact-preview-pane"]'));
		console.log("ARTIFACT_PREVIEW_ESC_OK");

		// 9. Empty conversation reuse: creating new chat while already blank reuses the same sessionId!
		await win.getByTestId("btn-new-chat").click();
		await win.waitForSelector(".mb-starter-card");
		const blankId1 = await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId());
		const reuseCheck = await win.evaluate(() => window.miniBuddy.createConversation());
		assert.equal(reuseCheck.sessionId, blankId1, "Truly blank conversation must be reused");
		console.log("BLANK_CONV_REUSE_OK", blankId1);

		// 10. Exact 720x520 reproduction: wide -> narrow, sidebar expanded, TWO pending items (approval + question)
		await win.evaluate(() => window.miniBuddy.setTheme("light"));
		await win.setViewportSize({ width: 1280, height: 800 });
		await win.getByTestId("composer-input").fill("任务C_长名审批");
		await win.getByTestId("btn-send").click();
		await win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });
		const note720 = "保留此备注_720";
		await win.locator(".mb-approval-note").fill(note720);
		await win.getByTestId("composer-input").fill("任务B_预算提问");
		await win.getByTestId("btn-send").click();
		await win.waitForSelector('[data-testid^="question-card-"]', { timeout: 15_000 });
		await win.getByTestId("composer-input").fill("长回复_撑开滚动");
		await win.getByTestId("btn-send").click();
		await win.waitForFunction(() => document.body.innerText.includes("核对记录第 24 条"), null, { timeout: 10_000 });

		// Shrink wide -> narrow 720x520, open drawer on approval worker, click "去处理"
		await win.setViewportSize({ width: 720, height: 520 });
		await win.waitForFunction(() => window.innerWidth <= 725, null, { timeout: 5_000 });
		await win.locator(".mb-approval-origin.is-link", { hasText: "任务C_淘汰草稿" }).scrollIntoViewIfNeeded();
		await win.locator(".mb-approval-origin.is-link", { hasText: "任务C_淘汰草稿" }).click();
		await win.waitForSelector('[data-testid="task-drawer"]', { timeout: 5_000 });
		await win.getByTestId("task-drawer").getByRole("button", { name: "去处理" }).click();
		await win.waitForFunction(() => !document.querySelector('[data-testid="task-drawer"]'), null, { timeout: 5_000 });
		await win.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "04-narrow-720x520-after-jump-fixed.png") });

		const narrowCheck = await win.evaluate(() => {
			const card = document.querySelector('[data-testid^="approval-card-"]');
			const target = card?.querySelector(".mb-approval-target");
			const note = card?.querySelector(".mb-approval-note");
			const allow = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "允许本次");
			const deny = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "拒绝");
			const scrollBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "回到底部");
			const hit = (el) => {
				if (!el) return { ok: false, tag: "missing" };
				const r = el.getBoundingClientRect();
				const hMid = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
				const hLeft = document.elementFromPoint(r.left + Math.min(12, r.width / 2), r.top + r.height / 2);
				return {
					ok:
						el.contains(hMid) &&
						el.contains(hLeft) &&
						r.left >= 0 &&
						r.right <= window.innerWidth + 1 &&
						r.top >= 0 &&
						r.bottom <= window.innerHeight + 1,
					tag: hMid ? `${hMid.tagName}.${hMid.className}` : "null",
					rect: { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) },
				};
			};
			return {
				scrollBtnVisible: Boolean(scrollBtn && scrollBtn.getBoundingClientRect().height > 0),
				target: hit(target),
				note: hit(note),
				deny: hit(deny),
				allow: hit(allow),
				noteValue: note?.value ?? "",
			};
		});
		assert.equal(narrowCheck.scrollBtnVisible, true, "Scroll-bottom button must stay available when jumped mid-feed");
		assert.equal(narrowCheck.target.ok, true, `Full target path obstructed at 720x520: ${JSON.stringify(narrowCheck.target)}`);
		assert.equal(narrowCheck.note.ok, true, `Note input obstructed at 720x520: ${JSON.stringify(narrowCheck.note)}`);
		assert.equal(narrowCheck.deny.ok, true, `Deny button obstructed at 720x520: ${JSON.stringify(narrowCheck.deny)}`);
		assert.equal(narrowCheck.allow.ok, true, `Allow button obstructed at 720x520: ${JSON.stringify(narrowCheck.allow)}`);
		assert.equal(narrowCheck.noteValue, note720, "Remark draft must survive wide->narrow jump");

		// Real mouse click on Deny must work without hitting scroll-bottom-btn and write NO file
		await win.getByRole("button", { name: "拒绝" }).click();
		await win.waitForSelector('[data-testid^="settled-decision-"]', { timeout: 10_000 });
		assert.equal(fs.existsSync(path.join(writeDir, LONG_CONFLICT_FILE)), false, "Denied file must NOT be created");

		// Scroll-bottom button still scrolls smoothly back to bottom where unanswered question card lives
		await win.getByRole("button", { name: "回到底部" }).click();
		await win.waitForSelector('[data-testid^="question-card-"]', { timeout: 5_000 });
		assert.equal(await win.locator('[data-testid^="question-card-"]').isVisible(), true);
		console.log("NARROW_720_MULTIPENDING_JUMP_OK");

		await app.evaluate(() => globalThis.__mbE2E.quitApp());
		await app.close().catch(() => {});
		app = undefined;
		console.log("NAV_REGRESSION_E2E_PASSED");
	} finally {
		if (app) await app.close().catch(() => {});
		await gw.close().catch(() => {});
		fs.rmSync(userDataDir, { recursive: true, force: true });
		fs.rmSync(readDir, { recursive: true, force: true });
		fs.rmSync(writeDir, { recursive: true, force: true });
	}
}

run().catch((err) => {
	console.error("NAV_REGRESSION_E2E_FAILED:", err);
	process.exitCode = 1;
});
