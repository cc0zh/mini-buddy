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
			args: [mainEntry, `--user-data-dir=${userDataDir}`],
			env: { ...process.env, MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" },
		});
		const win = await app.firstWindow();
		await win.setViewportSize({ width: 1280, height: 800 });
		await win.waitForSelector(".starter-btn", { timeout: 15_000 });

		// 1. Trigger Session A / Worker A pending approval on LONG_FILENAME (with underscores!)
		//    Close window to tray right after sending so the REAL waiting_approval OS notification fires (not suppressed by foreground focus!).
		await win.locator(".composer textarea").fill("任务A_采购核对");
		await win.getByRole("button", { name: "发送" }).click();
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
		await win.locator(".composer textarea").fill("未发送的草稿备忘_保留");

		// 2. Same-session navigation from 定时委托 -> click sidebar 当前任务 -> approval card visible + draft intact!
		await win.getByRole("button", { name: "定时委托" }).click();
		await win.waitForSelector(".mgmt-pane");
		await win.locator(".sidebar-scroll").getByRole("button", { name: /核对_装修清单/ }).click();
		await win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 5_000 });
		assert.equal(await win.locator(".composer textarea").inputValue(), "未发送的草稿备忘_保留", "Draft must survive view switch");
		assert.equal(await win.locator('[data-testid^="approval-card-"]').isVisible(), true);
		// Verify WorkerPanel accurate waiting copy (NOT 后台正在整理结果!)
		const panelText = await win.locator(".side-panel").innerText();
		assert.ok(panelText.includes("前往确认") && panelText.includes("核对改动"), `Wrong empty-result hint: ${panelText}`);
		assert.equal(panelText.includes("后台正在整理结果"), false);
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "01-nav-pending-from-schedules-light.png") });
		console.log("SAME_SESSION_FROM_SCHEDULES_OK");

		// 3. Same-session notification click while viewing 记忆!
		await win.getByRole("button", { name: "记忆" }).click();
		await win.waitForSelector(".mgmt-pane");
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
		await win.getByRole("button", { name: "定时委托" }).click();
		await win.waitForSelector(".mgmt-pane");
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
		await win.waitForSelector(".composer textarea", { timeout: 5_000 });
		console.log("PLAIN_REMINDER_NAV_OK");

		// 5. Cross-session confusing pending requests: Session B has pending Question while Session A has pending Approval!
		await win.locator(".nav-new").click();
		await win.waitForSelector(".starter-btn");
		await win.locator(".composer textarea").fill("任务B_预算提问");
		await win.getByRole("button", { name: "发送" }).click();
		await win.waitForSelector('[data-testid^="question-card-"]', { timeout: 15_000 });
		const sessionB = await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId());
		assert.notEqual(sessionB, sessionA);

		// From Session B viewing 定时委托, click Worker A's captured approval notification -> MUST land on Session A Approval!
		await win.getByRole("button", { name: "定时委托" }).click();
		await win.waitForSelector(".mgmt-pane");
		assert.equal(await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), approvalNoteA.id), true);
		await win.waitForSelector(`[data-testid^="approval-card-"][data-session-id="${workerAId}"]`, { timeout: 5_000 });
		assert.equal(await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId()), sessionA);
		assert.equal(await win.locator('[data-testid^="approval-card-"]').count(), 1);
		assert.equal(await win.locator('[data-testid^="question-card-"]').count(), 0);
		assert.equal(fs.existsSync(targetFile), false, "Cross-session nav must NOT auto-approve");
		console.log("CROSS_SESSION_DISAMBIGUATION_OK");

		// 5b. Approval remark draft preservation across view switch, panel open/close, and session switch!
		const approvalNoteDraft = "备注草稿_A_不丢失";
		await win.locator(".decision-footer .note-input").fill(approvalNoteDraft);
		await win.getByRole("button", { name: "定时委托" }).click();
		await win.waitForSelector(".mgmt-pane");
		await win.locator(".sidebar-scroll").getByRole("button", { name: /任务B_预算提问/ }).click();
		await win.waitForSelector('[data-testid^="question-card-"]');
		await win.locator(".sidebar-scroll").getByRole("button", { name: /任务A_采购核对/ }).click();
		await win.waitForSelector('[data-testid^="approval-card-"]');
		assert.equal(
			await win.locator(".decision-footer .note-input").inputValue(),
			approvalNoteDraft,
			"Approval remark draft must persist across view & conversation switches",
		);
		console.log("APPROVAL_NOTE_DRAFT_PRESERVED_OK");

		// 5c. 1024px wide check: overlay mode keeps chat pane wide (>= 420px) instead of squeezing 3 columns!
		await win.setViewportSize({ width: 1024, height: 720 });
		await win.locator(".worker-card-btn").first().click();
		await win.waitForSelector(".side-panel");
		const mainPane1024 = await win.locator(".main-pane").boundingBox();
		assert.ok(mainPane1024 && mainPane1024.width >= 420, `1024px chat pane too narrow: ${mainPane1024?.width}`);
		await win.getByRole("button", { name: "收起预览面板" }).click();
		console.log("WIDTH_1024_CHAT_BREATHING_ROOM_OK");

		// 5d. Narrow overlay panel bounds + "前往确认" jump + real elementFromPoint hit test at 960, 820, and 720x520!
		for (const [vw, vh] of [
			[960, 640],
			[820, 580],
			[720, 520],
		]) {
			await win.setViewportSize({ width: vw, height: vh });
			await win.locator(".worker-card-btn").first().click();
			await win.waitForSelector(".side-panel");
			const panelBox = await win.locator(".side-panel").boundingBox();
			assert.ok(
				panelBox && panelBox.y + panelBox.height <= vh + 1,
				`Overlay panel overflowed bottom at ${vw}x${vh}: bottom=${panelBox ? panelBox.y + panelBox.height : "null"}`,
			);
			const stopBtnText = await win.locator(".panel-stop-btn").innerText();
			assert.ok(stopBtnText.includes("停止"), `Stop button must show text label, got: ${stopBtnText}`);
			const jumpBtn = win.locator('[data-testid="panel-pending-jump-bar"] button').first();
			assert.ok(await jumpBtn.isVisible(), `Jump button must be visible inside panel at ${vw}x${vh}`);
			await jumpBtn.click();
			await win.waitForFunction(() => !document.querySelector(".side-panel"), null, { timeout: 5_000 });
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
			await win.locator(".decision-footer .note-input").inputValue(),
			approvalNoteDraft,
			"Approval remark draft must survive opening/closing right panel and jumping",
		);
		console.log("NARROW_OVERLAY_JUMP_HITTEST_OK");

		// 6. Narrow 860x580 dark-mode: clicking 当前任务 with pending approval MUST keep overlay panel CLOSED!
		await win.evaluate(() => window.miniBuddy.setTheme("dark"));
		await win.setViewportSize({ width: 860, height: 580 });
		await win.getByRole("button", { name: "定时委托" }).click();
		await win.waitForSelector(".mgmt-pane");
		await win.locator(".sidebar-scroll").getByRole("button", { name: /核对_装修清单/ }).click();
		await win.waitForSelector(`[data-session-id="${workerAId}"]`, { timeout: 5_000 });
		assert.equal(await win.locator(".side-panel").count(), 0, "Narrow viewport must NOT occlude pending decision card with overlay panel");
		assert.equal(await win.locator('[data-testid^="approval-card-"]').isVisible(), true);
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "02-narrow-860x580-pending-dark.png") });
		console.log("NARROW_860x580_PENDING_OK");

		// 7. Approve Worker A -> verify underscore preserved in summary, composer chip natural ellipsis (no hard clip), send button visible!
		await win.getByRole("button", { name: "允许本次" }).click();
		await win.waitForFunction(() => document.body.innerText.includes("已完成"), null, { timeout: 10_000 });
		const cardSummaryText = await win.locator(".worker-card-summary").first().innerText();
		assert.ok(cardSummaryText.includes(LONG_FILENAME), `Underscore corrupted in summary: ${cardSummaryText}`);
		console.log("UNDERSCORE_PRESERVED_OK:", cardSummaryText);

		// Verify late notification click on already-resolved Worker A does NOT jump to Session B's pending question!
		await app.evaluate((_e, id) => globalThis.__mbE2E.clickNotification(id), approvalNoteA.id);
		await win.waitForTimeout(250);
		assert.equal(await app.evaluate(() => globalThis.__mbE2E.getActiveSessionId()), sessionA);
		assert.equal(await win.locator('[data-testid^="question-card-"]').count(), 0, "Late click must NOT jump to Session B question");
		console.log("LATE_CLICK_NO_MISJUMP_OK");

		// Close panel (late click opened resolved Worker A's panel) so composer quick-chip shows on narrow 860x580
		const closePanelBtn = win.getByRole("button", { name: "收起预览面板" });
		if (await closePanelBtn.count()) await closePanelBtn.click();
		// Verify narrow 860x580 composer chips & send button stay inside composer bounds (no hard clip pushing send button!)
		await win.waitForSelector(".artifact-quick-chip", { timeout: 5_000 });
		const composerRect = await win.locator(".composer").boundingBox();
		const sendRect = await win.locator(".send-btn").boundingBox();
		assert.ok(sendRect.x + sendRect.width <= composerRect.x + composerRect.width + 2, "Send button overflowed composer");
		const chipTextOverflow = await win.locator(".artifact-quick-chip .composer-chip-text").evaluate((el) => getComputedStyle(el).textOverflow);
		assert.equal(chipTextOverflow, "ellipsis", "Artifact chip must use natural ellipsis");
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "03-narrow-860x580-artifact-dark.png") });
		console.log("NARROW_COMPOSER_ELLIPSIS_OK");

		// 8. WorkerPanel tab keyboard accessibility (ArrowRight / ArrowLeft) on wide screen!
		await win.setViewportSize({ width: 1280, height: 800 });
		await win.locator(".artifact-quick-chip").click();
		await win.waitForSelector('.side-panel [role="tablist"]');
		const docTab = win.locator('.side-panel [data-panel-tab="doc"]');
		const detTab = win.locator('.side-panel [data-panel-tab="details"]');
		await docTab.focus();
		await docTab.press("ArrowRight");
		assert.equal(await detTab.getAttribute("aria-selected"), "true");
		await detTab.press("ArrowLeft");
		assert.equal(await docTab.getAttribute("aria-selected"), "true");
		console.log("WORKER_PANEL_KEYBOARD_TABS_OK");

		// 9. Empty conversation reuse: clicking + 新对话 multiple times must NOT pile up blank rows!
		await win.locator(".nav-new").click();
		await win.waitForSelector(".starter-btn");
		const countAfterFirstNew = await win.locator(".sidebar-scroll button.nav-row", { hasText: /^新对话$/ }).count();
		await win.locator(".nav-new").click();
		await win.waitForTimeout(200);
		// Jump back to Session A and click + 新对话 again -> must reuse the existing blank row!
		await win.locator(".sidebar-scroll").getByRole("button", { name: /任务A_采购核对/ }).click();
		await win.waitForTimeout(150);
		await win.locator(".nav-new").click();
		await win.waitForTimeout(200);
		const countAfterReusedNew = await win.locator(".sidebar-scroll button.nav-row", { hasText: /^新对话$/ }).count();
		assert.equal(countAfterReusedNew, countAfterFirstNew, `Blank conversations piled up: ${countAfterFirstNew} -> ${countAfterReusedNew}`);
		console.log("BLANK_CONV_REUSE_OK", countAfterReusedNew);

		// 10. Exact 720x520 reproduction: wide -> narrow, sidebar expanded, TWO pending items (approval + question)
		//     plus long chat messages so target approval card is genuinely non-bottom in the scroll container!
		await win.evaluate(() => window.miniBuddy.setTheme("light"));
		await win.setViewportSize({ width: 1280, height: 800 });
		assert.equal(await win.locator(".sidebar").isVisible(), true, "Wide window must show left sidebar");
		await win.locator(".composer textarea").fill("任务C_长名审批");
		await win.getByRole("button", { name: "发送" }).click();
		await win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });
		const note720 = "保留此备注_720";
		await win.locator(".decision-footer .note-input").fill(note720);
		await win.locator(".composer textarea").fill("任务B_预算提问");
		await win.getByRole("button", { name: "发送" }).click();
		await win.waitForSelector('[data-testid^="question-card-"]', { timeout: 15_000 });
		await win.locator(".composer textarea").fill("长回复_撑开滚动");
		await win.getByRole("button", { name: "发送" }).click();
		await win.waitForFunction(() => document.body.innerText.includes("核对记录第 24 条"), null, { timeout: 10_000 });

		// Shrink wide -> narrow <= 760px (minimum 720x520), open right panel on approval worker, click "前往确认"
		await win.setViewportSize({ width: 720, height: 520 });
		await win.locator(".worker-card-btn", { hasText: "任务C_淘汰草稿" }).scrollIntoViewIfNeeded();
		await win.locator(".worker-card-btn", { hasText: "任务C_淘汰草稿" }).click();
		await win.waitForSelector('[data-testid="panel-pending-jump-bar"]', { timeout: 5_000 });
		await win.locator('[data-testid="panel-pending-jump-bar"] button').first().click();
		await win.waitForFunction(() => !document.querySelector(".side-panel"), null, { timeout: 5_000 });
		await win.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "04-narrow-720x520-after-jump-fixed.png") });

		const narrowCheck = await win.evaluate(() => {
			const sidebar = document.querySelector(".sidebar");
			const card = document.querySelector('[data-testid^="approval-card-"]');
			const target = card?.querySelector(".decision-target");
			const note = card?.querySelector(".note-input");
			const allow = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "允许本次");
			const deny = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "拒绝");
			const scrollBtn = document.querySelector(".scroll-bottom-btn");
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
				sidebarVisible: Boolean(sidebar && sidebar.getBoundingClientRect().width > 0),
				scrollBtnVisible: Boolean(scrollBtn && scrollBtn.getBoundingClientRect().height > 0),
				target: hit(target),
				note: hit(note),
				deny: hit(deny),
				allow: hit(allow),
				noteValue: note?.value ?? "",
			};
		});
		assert.equal(narrowCheck.sidebarVisible, false, `Left sidebar overlay must close at 720x520 after jump: ${JSON.stringify(narrowCheck)}`);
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
		await win.locator(".scroll-bottom-btn").click();
		await win.waitForSelector('[data-testid^="question-card-"]', { timeout: 5_000 });
		assert.equal(await win.locator('[data-testid^="question-card-"]').isVisible(), true);

		// Boundary check 760 vs 761 & widening back to 1280 restores sidebar cleanly!
		await win.setViewportSize({ width: 760, height: 560 });
		await win.waitForTimeout(150);
		assert.equal(await win.locator(".sidebar").count(), 0, "Sidebar should auto-collapse at 760px");
		await win.setViewportSize({ width: 761, height: 560 });
		await win.waitForTimeout(150);
		assert.equal(await win.locator(".sidebar").isVisible(), true, "Sidebar should restore at 761px");
		await win.setViewportSize({ width: 1280, height: 800 });
		await win.waitForTimeout(150);
		assert.equal(await win.locator(".sidebar").isVisible(), true, "Widening back to 1280px must restore sidebar");
		await win.screenshot({ path: path.join(SHOT_DIR, "05-wide-1280x800-restored-sidebar.png") });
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
