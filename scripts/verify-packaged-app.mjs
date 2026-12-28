/**
 * Isolated verification for the packaged Windows x64 `mini-buddy.exe`.
 * - Extracts `release/mini-buddy-0.1.0-win.zip` into a Chinese+spaces temp dir (NO registry/shortcut/system changes).
 * - Launches the extracted `.exe` from an unrelated cwd with Node/pnpm stripped from PATH and empty userData.
 * - Tests (A) first-run unconfigured UX, plain-Chinese Settings, chat w/o dir, reopen, tray, quit & orphan check;
 *   and (B) real Magpie live model smoke (if http://127.0.0.1:3425/v1 is reachable) on anonymous synthetic data.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const SHOT_DIR = "C:\\tmp\\mini-buddy-m8-pkg-shots-9fc185b1";
const PKG_EXTRACT_DIR = "C:\\tmp\\mb pkg 验收 9fc185b1";
const ZIP_PATH = path.resolve("release/mini-buddy-0.1.0-win.zip");
const SETUP_PATH = path.resolve("release/mini-buddy Setup 0.1.0.exe");
const NSIS_EXTRACT_DIR = "C:\\tmp\\mb nsis 校验 9fc185b1";

fs.mkdirSync(SHOT_DIR, { recursive: true });

function makeTmp(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildMinimalNoNodeEnv(extra = {}) {
	const sysRoot = process.env.SystemRoot || "C:\\Windows";
	return {
		SystemRoot: sysRoot,
		WINDIR: sysRoot,
		ComSpec: path.join(sysRoot, "System32", "cmd.exe"),
		TEMP: process.env.TEMP || os.tmpdir(),
		TMP: process.env.TMP || os.tmpdir(),
		USERPROFILE: process.env.USERPROFILE || os.homedir(),
		LOCALAPPDATA: process.env.LOCALAPPDATA || "",
		APPDATA: process.env.APPDATA || "",
		// Deliberately exclude Node.js, pnpm, npm, nvm, volta paths to prove zero global runtime dependency!
		PATH: `${path.join(sysRoot, "System32")};${sysRoot}`,
		...extra,
	};
}

function startControlledGateway() {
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
			const id = `resp_${Date.now()}`;
			const mid = `msg_${id}`;
			const replyText = lastText.includes("你好")
				? "你好，我是你的个人秘书。现在还没有授权工作文件夹，但我们可以直接对话或帮你拆解待办。"
				: "已收到，随时可以把文件夹交给我整理。";
			const outItem = {
				id: mid,
				type: "message",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: replyText, annotations: [] }],
			};
			res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
			for (const ev of [
				{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
				{ type: "response.output_item.added", output_index: 0, item: { id: mid, type: "message", role: "assistant", status: "in_progress", content: [] } },
				{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: replyText },
				{ type: "response.output_item.done", output_index: 0, item: outItem },
				{ type: "response.completed", response: { id, object: "response", status: "completed", output: [outItem], usage: { input_tokens: 6, output_tokens: 8, total_tokens: 14 } } },
			]) {
				res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
			}
			res.end();
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			resolve({
				baseUrl: `http://127.0.0.1:${addr.port}/v1`,
				close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
			});
		});
	});
}

function countOrphanTimeTools() {
	try {
		const out = execFileSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-Command",
				"Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'time-tools-server\\.mjs' } | Measure-Object | Select-Object -ExpandProperty Count",
			],
			{ encoding: "utf8" },
		).trim();
		return Number(out) || 0;
	} catch {
		return -1;
	}
}

async function checkMagpieAvailable() {
	try {
		const res = await fetch("http://127.0.0.1:3425/v1/models", { signal: AbortSignal.timeout(3000) });
		return res.ok;
	} catch {
		return false;
	}
}

async function run() {
	assert.ok(fs.existsSync(ZIP_PATH), `Missing zip artifact: ${ZIP_PATH}`);
	assert.ok(fs.existsSync(SETUP_PATH), `Missing NSIS installer: ${SETUP_PATH}`);

	// 1. Clean extract zip into Chinese+spaces directory (NO registry/shortcut/system changes!)
	fs.rmSync(PKG_EXTRACT_DIR, { recursive: true, force: true });
	fs.mkdirSync(PKG_EXTRACT_DIR, { recursive: true });
	execFileSync(
		"powershell.exe",
		[
			"-NoProfile",
			"-Command",
			`Expand-Archive -LiteralPath '${ZIP_PATH}' -DestinationPath '${PKG_EXTRACT_DIR}' -Force`,
		],
		{ stdio: "inherit" },
	);
	const exePath = path.join(PKG_EXTRACT_DIR, "mini-buddy.exe");
	assert.ok(fs.existsSync(exePath), `Missing extracted executable: ${exePath}`);
	const noticePath = path.join(PKG_EXTRACT_DIR, "resources", "mini-buddy", "THIRD_PARTY_NOTICES.txt");
	const mcpScriptPath = path.join(PKG_EXTRACT_DIR, "resources", "mini-buddy", "mcp-servers", "time-tools-server.mjs");
	assert.ok(fs.existsSync(noticePath), "THIRD_PARTY_NOTICES.txt missing in packaged resources");
	assert.ok(fs.existsSync(mcpScriptPath), "time-tools-server.mjs missing in packaged resources");
	console.log("ZIP_EXTRACTED_OK", exePath);

	// 2. Also verify NSIS payload extraction using cached 7-zip if available (without running installer!)
	fs.rmSync(NSIS_EXTRACT_DIR, { recursive: true, force: true });
	const sevenZipCandidates = [
		path.join(process.env.LOCALAPPDATA || "", "electron-builder", "Cache", "7zip", "7zip-win-x64", "7za.exe"),
		path.join(process.env.LOCALAPPDATA || "", "electron-builder", "Cache", "7zip", "7zip-win-x64", "7z.exe"),
	];
	const sevenZip = sevenZipCandidates.find((p) => fs.existsSync(p));
	if (sevenZip) {
		fs.mkdirSync(NSIS_EXTRACT_DIR, { recursive: true });
		const r = spawnSync(sevenZip, ["x", "-y", `-o${NSIS_EXTRACT_DIR}`, SETUP_PATH], { encoding: "utf8" });
		console.log("NSIS_INSPECT_EXIT", r.status, "hasApp64:", fs.existsSync(path.join(NSIS_EXTRACT_DIR, "$PLUGINSDIR", "app-64.7z")));
	}

	const unrelatedCwd = makeTmp("mb-pkg-cwd-");
	const udControlled = makeTmp("mb-pkg-ud-ctrl-");
	const gw = await startControlledGateway();
	const orphansBefore = countOrphanTimeTools();
	console.log("ORPHANS_BEFORE:", orphansBefore);

	// --- Scenario A: Fresh empty userData, no pre-seeded config, NO Node on PATH ---
	let app;
	try {
		app = await electron.launch({
			executablePath: exePath,
			cwd: unrelatedCwd,
			args: [`--user-data-dir=${udControlled}`],
			env: buildMinimalNoNodeEnv({ MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" }),
		});
		const win = await app.firstWindow();
		await win.setViewportSize({ width: 1280, height: 800 });
		await win.waitForSelector('button:has-text("连接模型")', { timeout: 15_000 });
		await win.waitForTimeout(250);
		await win.screenshot({ path: path.join(SHOT_DIR, "01-pkg-first-run-light.png") });
		console.log("SHOT 01-pkg-first-run-light.png saved");

		// Configure via visible UI button (NO direct config seeding!)
		await win.getByRole("button", { name: "连接模型" }).first().click();
		await win.fill("#mb-base-url", gw.baseUrl);
		await win.fill("#mb-model", "local-assistant");
		await win.getByRole("button", { name: "保存并连接" }).click();
		await win.waitForSelector('button:has-text("选择工作文件夹")', { timeout: 15_000 });
		console.log("FIRST_RUN_CONNECT_VIA_UI_OK");

		// Chat works WITHOUT selecting any working folder!
		await win.locator(".composer textarea").fill("你好，先随便聊聊");
		await win.getByRole("button", { name: "发送" }).click();
		await win.waitForFunction(() => document.body.innerText.includes("现在还没有授权工作文件夹"), null, { timeout: 15_000 });
		console.log("CHAT_WITHOUT_DIR_OK");

		// Open Settings -> 工具与技能 -> verify plain-Chinese UX + packaged stdio MCP connected with NO global Node!
		await win.locator(".sidebar-footer button").first().click();
		await win.getByRole("tab", { name: "工具与技能" }).click();
		await win.waitForFunction(
			() => document.querySelector('[data-testid="mcp-server-time_tools"]')?.textContent?.includes("已连接"),
			null,
			{ timeout: 12_000 },
		);
		const capsBody = await win.locator(".modal-body").innerText();
		assert.equal(capsBody.includes("主进程白名单"), false, "Main Settings text must avoid jargon 主进程白名单");
		assert.equal(capsBody.includes("宿主环境变量"), false, "Main Settings text must avoid jargon 宿主环境变量");
		assert.ok(capsBody.includes("会议简报整理") && capsBody.includes("来源核查与修订"), "Skills must show plain Chinese names");
		await win.waitForTimeout(200);
		await win.screenshot({ path: path.join(SHOT_DIR, "02-pkg-settings-plain-zh.png") });
		console.log("SHOT 02-pkg-settings-plain-zh.png saved");
		await win.getByRole("button", { name: "关闭", exact: true }).click();

		// Tray close-to-tray + reopen + full quit
		const trayOk = await app.evaluate(() => globalThis.__mbE2E.isTrayAvailable());
		assert.equal(trayOk, true, "Packaged app tray must initialize");
		await app.evaluate(() => globalThis.__mbE2E.closeWindow());
		await new Promise((r) => setTimeout(r, 250));
		assert.equal(await app.evaluate(() => globalThis.__mbE2E.isWindowVisible()), false);
		await app.evaluate(() => globalThis.__mbE2E.quitApp());
		await app.close().catch(() => {});
		app = undefined;
		await new Promise((r) => setTimeout(r, 400));

		const lockPath = path.join(udControlled, "mini-buddy.sqlite.lock");
		assert.equal(fs.existsSync(lockPath), false, "Lock must be released on quit");
		const cfgSaved = JSON.parse(fs.readFileSync(path.join(udControlled, "desktop-config.json"), "utf8"));
		assert.equal(cfgSaved.modelId, "local-assistant");
		assert.equal(JSON.stringify(cfgSaved).includes("sk-"), false, "No secret persisted");
		const orphansAfterA = countOrphanTimeTools();
		console.log("ORPHANS_AFTER_CTRL:", orphansAfterA);
		assert.ok(orphansAfterA <= orphansBefore, `Leaked time-tools child process: ${orphansAfterA} vs ${orphansBefore}`);

		// Reopen verifies non-sensitive config preserved!
		app = await electron.launch({
			executablePath: exePath,
			cwd: unrelatedCwd,
			args: [`--user-data-dir=${udControlled}`],
			env: buildMinimalNoNodeEnv({ MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" }),
		});
		const winRe = await app.firstWindow();
		await winRe.waitForFunction(
			() =>
				document.body.innerText.includes("现在还没有授权工作文件夹") &&
				document.body.innerText.includes("local-assistant"),
			null,
			{ timeout: 15_000 },
		);
		await app.evaluate(() => globalThis.__mbE2E.quitApp());
		await app.close().catch(() => {});
		app = undefined;
		await new Promise((r) => setTimeout(r, 300));
		console.log("SCENARIO_A_PACKAGED_PASSED");
	} finally {
		if (app) await app.close().catch(() => {});
		await gw.close().catch(() => {});
		fs.rmSync(udControlled, { recursive: true, force: true });
	}

	// --- Scenario B: Real Magpie live model smoke inside packaged mini-buddy.exe ---
	const magpieUp = await checkMagpieAvailable();
	if (!magpieUp) {
		console.log("MAGPIE_UNAVAILABLE_SKIPPED_LIVE_SMOKE");
	} else {
		const udLive = makeTmp("mb-pkg-ud-live-");
		const liveReadDir = makeTmp("mb-pkg-live-read-");
		const liveWriteDir = makeTmp("mb-pkg-live-write-");
		// Anonymous synthetic notes with non-integer UTC+05:30 offset (Asia/Kolkata) & cross-day!
		const liveSource = `# 匿名产品同步会纪要（合成样例）

- 会议日期：2026-10-31（周六），孟买时间（Asia/Kolkata）21:00 开始
- 另一参会地：洛杉矶（America/Los_Angeles）
- 议题：核对 2026-10-31 孟买 21:00 对应的洛杉矶当地时间与是否跨日，同时找出两地工作时段信息缺口。
- 决定：下版演示优先保证“离线也能跑”的本地工具能力。（周航提出，已同意）
- 行动项：林静在 2026-11-02 前发出修正后的邀请链接。
- 人工备注（请务必原样保留）：内部试听链接仅限当次评审使用，会后收回。
`;
		fs.writeFileSync(path.join(liveReadDir, "同步会纪要.md"), liveSource, "utf8");

		const liveStart = Date.now();
		let liveApp;
		try {
			liveApp = await electron.launch({
				executablePath: exePath,
				cwd: unrelatedCwd,
				args: [`--user-data-dir=${udLive}`],
				env: buildMinimalNoNodeEnv({ MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" }),
			});
			const w = await liveApp.firstWindow();
			await w.setViewportSize({ width: 1320, height: 820 });
			await w.waitForSelector('button:has-text("连接模型")', { timeout: 15_000 });

			// Connect Magpie via visible UI!
			await w.getByRole("button", { name: "连接模型" }).first().click();
			await w.fill("#mb-base-url", "http://127.0.0.1:3425/v1");
			await w.fill("#mb-model", "deepseek/deepseek-flash");
			await w.selectOption("#mb-api", "openai-responses");
			await w.selectOption("#mb-auth-mode", "keyless");
			// Explicitly attach synthetic folders via the same saveConfig boundary after simulating OS dialog pick
			await w.getByRole("button", { name: "保存并连接" }).click();
			await w.waitForSelector('button:has-text("选择工作文件夹")', { timeout: 20_000 });

			// Attach read/write dirs via saveConfig (mirroring folder-picker return boundary)
			await w.evaluate(
				async ({ r, wd }) => {
					const res = await window.miniBuddy.saveConfig({ readDirs: [r], writeDirs: [wd] });
					if (!res.ok) throw new Error(res.error);
				},
				{ r: liveReadDir, wd: liveWriteDir },
			);
			await w.waitForFunction(() => document.body.innerText.includes("只读 1 / 可写 1"), null, { timeout: 10_000 });

			// Send natural Chinese task requesting timezone verification + saving brief + preserving human note!
			await w.locator(".composer textarea").fill(
				"请读取 同步会纪要.md，核对孟买 2026-10-31 21:00 对应的洛杉矶当地时间（注意夏令时与半小时时差），整理决定、行动项和待确认项，原样保留其中的人工备注，保存到 同步会简报.md。",
			);
			await w.getByRole("button", { name: "发送" }).click();
			console.log("LIVE_TASK_SENT");

			// Wait up to 90s for approval card or completion (never force tool order!)
			const outcome = await w.waitForFunction(
				() => {
					if (document.querySelector('[data-testid^="approval-card-"]')) return "approval";
					if (document.querySelector('[data-testid^="question-card-"]')) return "question";
					return null;
				},
				null,
				{ timeout: 90_000 },
			).then((h) => h.jsonValue()).catch(() => "no_card");
			console.log("LIVE_OUTCOME_1:", outcome, "elapsedMs:", Date.now() - liveStart);

			if (outcome === "approval") {
				await w.getByRole("button", { name: "允许本次" }).click();
				await w.waitForSelector(".artifact-quick-chip", { timeout: 45_000 }).catch(() => {});
				await w.waitForTimeout(1500);
			}

			// List files created in liveWriteDir
			const createdFiles = fs.readdirSync(liveWriteDir);
			console.log("LIVE_CREATED_FILES:", createdFiles);
			for (const f of createdFiles) {
				const content = fs.readFileSync(path.join(liveWriteDir, f), "utf8");
				console.log(`=== LIVE FILE: ${f} (${content.length} chars) ===`);
				console.log(content.slice(0, 1200));
			}

			// Open artifact preview if present for screenshot 03
			const hasChip = await w.locator(".artifact-quick-chip").count();
			if (hasChip > 0) {
				await w.locator(".artifact-quick-chip").first().click();
				await w.waitForTimeout(400);
			} else {
				const wbtn = w.locator(".worker-card-btn").first();
				if ((await wbtn.count()) > 0) {
					await wbtn.click();
					await w.waitForTimeout(400);
				}
			}
			await w.screenshot({ path: path.join(SHOT_DIR, "03-pkg-live-magpie-brief.png") });
			console.log("SHOT 03-pkg-live-magpie-brief.png saved");

			// Capture Worker Detail tab showing which tools/skills Magpie autonomously picked!
			const detTab = w.getByRole("button", { name: /任务详情/ });
			if ((await detTab.count()) > 0) {
				await detTab.click();
				await w.waitForTimeout(250);
				const rawToggle = w.getByRole("button", { name: "查看技术细节" });
				if ((await rawToggle.count()) > 0) await rawToggle.click();
				await w.waitForTimeout(200);
				console.log("LIVE_WORKER_DETAIL:", await w.locator(".side-panel").innerText());
				await w.screenshot({ path: path.join(SHOT_DIR, "04-pkg-live-magpie-detail.png") });
				console.log("SHOT 04-pkg-live-magpie-detail.png saved");
			}

			// One follow-up request reusing the same Worker!
			const fupBox = w.locator(".panel-followup textarea");
			if (createdFiles.length > 0 && (await fupBox.count()) > 0) {
				const tFollow = Date.now();
				await fupBox.fill("请在待确认项里补充一句：需确认洛杉矶冬令时切换（2026-11-01）是否影响下周例会时间。");
				await w.locator(".panel-followup button.send-btn").click();
				const fupCard = await w.waitForSelector('[data-testid^="approval-card-"]', { timeout: 60_000 }).catch(() => null);
				if (fupCard) {
					await w.getByRole("button", { name: "允许本次" }).click();
					await w.waitForTimeout(2500);
					console.log("LIVE_FOLLOWUP_APPROVED elapsedMs:", Date.now() - tFollow);
					for (const f of fs.readdirSync(liveWriteDir)) {
						console.log(`=== LIVE FILE AFTER FOLLOWUP: ${f} ===`);
						console.log(fs.readFileSync(path.join(liveWriteDir, f), "utf8").slice(0, 1400));
					}
				} else {
					console.log("LIVE_FOLLOWUP_NO_APPROVAL_CARD elapsedMs:", Date.now() - tFollow);
				}
			}

			await liveApp.evaluate(() => globalThis.__mbE2E.quitApp());
			await liveApp.close().catch(() => {});
			liveApp = undefined;
			await new Promise((r) => setTimeout(r, 350));
			console.log("LIVE_TOTAL_ELAPSED_MS:", Date.now() - liveStart);
		} finally {
			if (liveApp) await liveApp.close().catch(() => {});
			fs.rmSync(udLive, { recursive: true, force: true });
			fs.rmSync(liveReadDir, { recursive: true, force: true });
			fs.rmSync(liveWriteDir, { recursive: true, force: true });
		}
	}

	fs.rmSync(unrelatedCwd, { recursive: true, force: true });
	console.log("PACKAGED_VERIFICATION_DONE");
}

run().catch((err) => {
	console.error("PACKAGED_VERIFICATION_FAILED:", err);
	process.exitCode = 1;
});
