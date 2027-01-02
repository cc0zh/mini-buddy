/**
 * Real Electron E2E & screenshot verification for the prose-first anti-slop redesign.
 * Isolated userData, isolated loopback mock gateway, zero real external models or personal data.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const SHOT_DIR = process.env.MINI_BUDDY_E2E_SHOT_DIR || path.join(os.tmpdir(), "mini-buddy-ui-kettu");
fs.mkdirSync(SHOT_DIR, { recursive: true });

const ELECTRON_CANDIDATES = [
	process.env.MINI_BUDDY_ELECTRON_PATH,
	"D:\\Code\\mini-buddy\\node_modules\\.pnpm\\electron@43.10.1\\node_modules\\electron\\dist\\electron.exe",
].filter(Boolean);
const executablePath = ELECTRON_CANDIDATES.find((p) => fs.existsSync(p));

function writeSse(res, events) {
	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
	for (const ev of events) res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
	res.end();
}

function sseText(text) {
	const id = `resp_${Math.random().toString(16).slice(2, 10)}`;
	const mid = `msg_${id}`;
	const outItem = { id: mid, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { id: mid, type: "message", role: "assistant", status: "in_progress", content: [] } },
		{ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{ type: "response.content_part.done", output_index: 0, content_index: 0, part: { type: "output_text", text, annotations: [] } },
		{ type: "response.output_item.done", output_index: 0, item: outItem },
		{ type: "response.completed", response: { id, object: "response", status: "completed", output: [outItem], usage: { input_tokens: 18, output_tokens: 24, total_tokens: 42 } } },
	];
}

function sseTool(name, args) {
	const id = `resp_${Math.random().toString(16).slice(2, 10)}`;
	const callId = `call_${Math.random().toString(16).slice(2, 10)}`;
	const argsStr = JSON.stringify(args);
	const item = { id: `fc_${callId}`, type: "function_call", call_id: callId, name, arguments: argsStr, status: "completed" };
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
		{ type: "response.function_call_arguments.delta", output_index: 0, delta: argsStr },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id, object: "response", status: "completed", output: [item], usage: { input_tokens: 18, output_tokens: 12, total_tokens: 30 } } },
	];
}

function extractLastUserText(inputArr) {
	for (let i = inputArr.length - 1; i >= 0; i--) {
		const it = inputArr[i];
		if (it?.role !== "user") continue;
		if (typeof it.content === "string") return it.content;
		if (Array.isArray(it.content)) return it.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n");
	}
	return "";
}

function parseNotice(text) {
	if (!text.includes("CHILD_SESSION_UPDATE")) return null;
	const line = text.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
	if (!line) return null;
	try {
		return JSON.parse(line);
	} catch {
		return null;
	}
}

function createWeeklyGateway(workDir) {
	const weeklyFile = path.join(workDir, "项目周报_2027年第1周.md");
	const weeklyContent = [
		"# 项目周报（2027 年第 1 周）",
		"",
		"## 本周进展",
		"- 完成 12 家门店的试点上线与结算核对",
		"- 2 家门店（华东 03、华南 07）仍有对账差异",
		"",
		"## 下周计划",
		"- 先复核这两家门店的原始流水与折扣规则",
		"- 复核完成后再决定是否扩大试点范围",
		"",
	].join("\n");
	let dispatched = false;
	let wrote = false;

	const server = http.createServer(async (req, res) => {
		if (req.method !== "POST") {
			res.writeHead(404).end();
			return;
		}
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const inputArr = Array.isArray(body.input) ? body.input : [];
		const instructions = String(body.instructions ?? "");
		const lastUser = extractLastUserText(inputArr);
		const isWorker = !inputArr.some((x) => x?.type === "function_call" && x.name === "session_create") &&
			(instructions.includes("Worker") || instructions.includes("执行") || lastUser.includes("生成本周项目周报草稿文件"));

		if (isWorker && lastUser.includes("生成本周项目周报草稿文件")) {
			if (!wrote) {
				wrote = true;
				writeSse(res, sseTool("file_write", { path: weeklyFile, content: weeklyContent }));
				return;
			}
			writeSse(res, sseText("已生成《项目周报_2027年第1周.md》草稿。"));
			return;
		}

		const notice = parseNotice(lastUser);
		if (notice?.eventType === "run.waiting_approval") {
			writeSse(res, sseText("已准备好周报草稿，等你确认写入。"));
			return;
		}
		if (notice?.eventType === "run.completed") {
			writeSse(res, sseText("本周完成了 12 家门店的试点，2 家仍有对账差异。下周先复核这两家，再决定是否扩大范围。"));
			return;
		}
		if (lastUser.includes("帮我整理本周项目周报") && !dispatched) {
			dispatched = true;
			writeSse(res, sseTool("session_create", {
				title: "起草本周项目周报",
				task: "生成本周项目周报草稿文件",
				expectedOutput: weeklyFile,
				endTurn: true,
			}));
			return;
		}
		writeSse(res, sseText("好的，我已收到你的说明。"));
	});

	return {
		weeklyFile,
		async start() {
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const addr = server.address();
			return `http://127.0.0.1:${addr.port}/v1`;
		},
		async close() {
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

async function run() {
	const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-antislop-ud-"));
	const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-antislop-docs-"));
	const gw = createWeeklyGateway(workDir);
	let app;
	try {
		const baseUrl = await gw.start();
		fs.writeFileSync(
			path.join(userDataDir, "desktop-config.json"),
			JSON.stringify({
				baseUrl,
				modelId: "mock-weekly",
				api: "openai-responses",
				authMode: "keyless",
				apiKeyEnv: "OPENAI_API_KEY",
				readDirs: [],
				writeDirs: [workDir],
				theme: "light",
				memoryEnabled: true,
			}, null, 2),
			"utf8",
		);

		app = await electron.launch({
			...(executablePath ? { executablePath } : {}),
			args: [
				...(process.platform === "linux" ? ["--no-sandbox"] : []),
				path.resolve("dist/desktop/main.mjs"),
				`--user-data-dir=${userDataDir}`,
			],
			env: { ...process.env, MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" },
		});
		const win = await app.firstWindow();
		await win.setViewportSize({ width: 1260, height: 800 });
		await win.waitForSelector('[data-testid="composer-input"]', { timeout: 15_000 });

		// 1. Send the canonical weekly report prompt
		await win.getByTestId("composer-input").fill("帮我整理本周项目周报并生成一份草稿文件");
		await win.getByTestId("btn-send").click();

		// 2. Wait for approval card + intermediate waiting reply
		await win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });
		await win.waitForFunction(() => document.body.innerText.includes("已准备好周报草稿，等你确认写入。"), null, { timeout: 10_000 });
		assert.equal(fs.existsSync(gw.weeklyFile), false, "Weekly file MUST NOT exist before approval");
		// Verify default-visible body preview, static dot, and accessible pending count
		const pendingPreview = await win.locator(".k-approval-preview").innerText();
		assert.ok(pendingPreview.includes("完成 12 家门店的试点"), "Approval must expose real proposed write body by default");
		const capsuleText = await win.getByTestId("status-capsule").innerText();
		assert.ok(capsuleText.includes("1 项待确认"), `Expected static pending count in top bar, got: ${capsuleText}`);
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "01-pending-approval-light.png") });

		// Also check narrow 720x520 approval reachability!
		await win.setViewportSize({ width: 720, height: 520 });
		await win.waitForTimeout(180);
		const narrowBtns = await win.evaluate(() => {
			const deny = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "拒绝")?.getBoundingClientRect();
			const allow = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "允许本次")?.getBoundingClientRect();
			return { deny, allow, vw: window.innerWidth, vh: window.innerHeight };
		});
		assert.ok(narrowBtns.deny && narrowBtns.allow, "Approve/deny must both render at 720x520");
		assert.ok(narrowBtns.allow.right <= narrowBtns.vw && narrowBtns.deny.left >= 0, "Approval buttons must not clip horizontally at 720x520");
		await win.screenshot({ path: path.join(SHOT_DIR, "02-pending-approval-720x520.png") });

		// Back to 1260x800 and approve once
		await win.setViewportSize({ width: 1260, height: 800 });
		await win.getByRole("button", { name: "允许本次" }).click();

		// 3. Wait for final prose-first delivery
		await win.waitForFunction(
			() => document.body.innerText.includes("本周完成了 12 家门店的试点，2 家仍有对账差异"),
			null,
			{ timeout: 15_000 },
		);
		await win.waitForSelector(".k-deliverable-row", { timeout: 10_000 });
		await win.waitForTimeout(250);
		assert.equal(fs.existsSync(gw.weeklyFile), true, "Weekly file MUST exist after approval");
		const colText = await win.locator(".k-chat-column").innerText();
		assert.equal(colText.includes("已允许 · 已执行"), false, "Settled pill must NOT compete with delivered prose");
		assert.equal(colText.includes("已准备好周报草稿，等你确认写入。"), false, "Waiting reply must be folded inside 查看记录 once delivered");
		assert.equal(await win.locator(".k-deliverable-row").count(), 1, "Single deliverable row expected");
		assert.equal(await win.locator(".k-worker-card").count(), 0, "No legacy boxed worker card wrapping prose");
		await win.screenshot({ path: path.join(SHOT_DIR, "03-delivery-prose-first-light.png") });
		console.log("SHOT 03-delivery-prose-first-light.png saved");

		// 4. Composite draft isolation: ordinary draft MUST survive entering/leaving 继续修改!
		await win.getByTestId("composer-input").fill("先记下普通问题草稿");
		await win.locator(".k-deliverable-row").getByRole("button", { name: "继续修改" }).click();
		await win.waitForSelector(".k-chip.is-quote");
		assert.equal(await win.getByTestId("composer-input").inputValue(), "", "Entering 继续修改 MUST switch to empty target slot without carrying ordinary draft");
		await win.getByTestId("composer-input").fill("把门店差异列成清单");
		await win.getByTestId("composer-input").press("Escape");
		await win.waitForFunction(() => !document.querySelector(".k-chip.is-quote"));
		assert.equal(await win.getByTestId("composer-input").inputValue(), "先记下普通问题草稿", "Escape MUST restore ordinary draft verbatim");
		console.log("COMPOSITE_DRAFT_ISOLATION_OK");

		// 5. Search locates folded intermediate waiting message and auto-expands 查看记录!
		await win.keyboard.press("Control+k");
		await win.waitForSelector('[data-testid="command-palette"]');
		await win.locator(".k-search-input").fill("等你确认写入");
		await win.waitForTimeout(350);
		assert.ok((await win.locator(".k-search-row").count()) >= 1, "Search MUST find folded waiting message");
		await win.locator(".k-search-row").first().click();
		await win.waitForFunction(() => document.body.innerText.includes("已准备好周报草稿，等你确认写入。"), null, { timeout: 5_000 });
		console.log("SEARCH_LOCATE_AUTO_EXPAND_OK");

		// 6. SidePanelArea artifact preview & Escape dismiss + CommandPalette modal Tab/Shift+Tab focus trap
		await win.locator(".k-deliverable-name").first().click();
		await win.waitForSelector('[data-testid="artifact-preview-pane"]');
		const landed = await win.evaluate(() => {
			const panel = document.querySelector('[data-testid="side-panel"]');
			return Boolean(panel && panel.contains(document.activeElement));
		});
		assert.equal(landed, true, "Initial focus must land inside side panel preview");
		await win.screenshot({ path: path.join(SHOT_DIR, "03b-side-panel-preview-light.png") });
		await win.keyboard.press("Escape");
		await win.waitForFunction(() => !document.querySelector('[data-testid="artifact-preview-pane"]'));

		// Modal focus trap check on CommandPalette
		await win.keyboard.press("Control+k");
		await win.waitForSelector('[data-testid="command-palette"]');
		for (let i = 0; i < 12; i++) await win.keyboard.press("Tab");
		assert.equal(
			await win.evaluate(() => Boolean(document.querySelector('[data-testid="command-palette"]')?.contains(document.activeElement))),
			true,
			"Tab MUST NOT escape CommandPalette modal",
		);
		await win.keyboard.press("Shift+Tab");
		await win.keyboard.press("Shift+Tab");
		assert.equal(
			await win.evaluate(() => Boolean(document.querySelector('[data-testid="command-palette"]')?.contains(document.activeElement))),
			true,
			"Shift+Tab MUST NOT escape CommandPalette modal",
		);
		await win.screenshot({ path: path.join(SHOT_DIR, "03c-command-palette-light.png") });
		await win.keyboard.press("Escape");
		await win.waitForFunction(() => !document.querySelector('[data-testid="command-palette"]'));
		console.log("SIDE_PANEL_AND_PALETTE_FOCUS_OK");

		// 7. Capture Library (1 item -> no count broadcast, no empty category tabs!), Schedules, Settings
		await win.getByTestId("nav-library").click();
		await win.waitForSelector('[data-testid="library-view"]');
		await win.waitForTimeout(250);
		const libText = await win.getByTestId("library-view").innerText();
		assert.equal(libText.includes("共 1 份已确认产出"), false, "Library MUST NOT broadcast count for 1 item");
		assert.equal(await win.locator(".k-pill-tabs").count(), 0, "Library MUST NOT show empty category tabs for 1 item");
		await win.screenshot({ path: path.join(SHOT_DIR, "04-library-single-light.png") });

		await win.getByTestId("nav-schedules").click();
		await win.waitForSelector('[data-testid="schedules-view"]');
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "05-schedules-light.png") });

		await win.getByTestId("nav-settings").click();
		await win.waitForSelector('[data-testid="settings-view"]');
		await win.waitForTimeout(200);
		const settingsText = await win.getByTestId("settings-view").innerText();
		assert.equal(settingsText.includes("界面默认浅色中性灰白"), false, "Settings MUST NOT repeat palette self-description");
		await win.screenshot({ path: path.join(SHOT_DIR, "06-settings-light.png") });
		await win.keyboard.press("Escape");
		await win.waitForFunction(() => !document.querySelector('[data-testid="settings-view"]'));

		// 8. Check dark theme delivery shot & reduced-motion
		await win.evaluate(() => window.miniBuddy.setTheme("dark"));
		await win.getByTestId("nav-chat").click();
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "07-delivery-dark.png") });

		for (const f of fs.readdirSync(SHOT_DIR).filter((x) => x.endsWith(".png"))) {
			const sz = fs.statSync(path.join(SHOT_DIR, f)).size;
			assert.ok(sz > 5_000 && sz < 10 * 1024 * 1024, `Screenshot ${f} invalid size: ${sz}`);
			console.log(`VERIFIED_SHOT ${f} ${sz}B`);
		}
		console.log("ANTISLOP_E2E_PASSED");
	} finally {
		if (app) await app.close().catch(() => {});
		await gw.close().catch(() => {});
		fs.rmSync(userDataDir, { recursive: true, force: true });
		fs.rmSync(workDir, { recursive: true, force: true });
	}
}

run().catch((err) => {
	console.error("ANTISLOP_E2E_FAILED:", err);
	process.exitCode = 1;
});
