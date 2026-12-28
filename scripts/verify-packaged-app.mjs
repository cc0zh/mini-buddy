/**
 * Isolated verification for packaged Windows x64 `mini-buddy`.
 * - Defaults to 100% OFFLINE (controlled loopback gateway). Pass `--live` explicitly
 *   to run the single real Magpie smoke (`deepseek/deepseek-flash`, keyless, anonymous synthetic data).
 * - Uses ONLY brand-new random temp directories created in this run (never touches fixed pre-existing paths).
 * - Supports `--zip <path>`, `--setup <path>`, and `--shots <dir>`.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

function parseArgs(argv) {
	const out = {
		live: false,
		zipPath: path.resolve("release/mini-buddy-0.1.0-win.zip"),
		setupPath: path.resolve("release/mini-buddy Setup 0.1.0.exe"),
		shotDir: "",
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--live") out.live = true;
		else if (a === "--zip" && argv[i + 1]) out.zipPath = path.resolve(argv[++i]);
		else if (a === "--setup" && argv[i + 1]) out.setupPath = path.resolve(argv[++i]);
		else if (a === "--shots" && argv[i + 1]) out.shotDir = path.resolve(argv[++i]);
	}
	return out;
}

function sha256File(fp) {
	return createHash("sha256").update(fs.readFileSync(fp)).digest("hex").toUpperCase();
}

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
				close: () =>
					new Promise((r) => {
						server.closeAllConnections();
						server.close(() => r());
					}),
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

function findSevenZip() {
	const cacheRoot = path.join(process.env.LOCALAPPDATA || "", "electron-builder", "Cache");
	if (!fs.existsSync(cacheRoot)) return undefined;
	const stack = [cacheRoot];
	while (stack.length > 0) {
		const dir = stack.pop();
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			const fp = path.join(dir, e.name);
			if (e.isDirectory() && e.name.toLowerCase().includes("7z")) stack.push(fp);
			else if (e.isDirectory() && dir.toLowerCase().includes("7z")) stack.push(fp);
			else if (e.isFile() && /^7z(a)?\.exe$/i.test(e.name)) return fp;
		}
	}
	return undefined;
}

function compareNsisPayloadWithZip(setupPath, zipExtractDir, nsisExtractDir) {
	const sevenZip = findSevenZip();
	if (!sevenZip || !fs.existsSync(setupPath)) {
		console.log("NSIS_COMPARE_SKIPPED (7-Zip or Setup exe absent)");
		return;
	}
	fs.mkdirSync(nsisExtractDir, { recursive: true });
	const r1 = spawnSync(sevenZip, ["x", "-y", `-o${nsisExtractDir}`, setupPath], { encoding: "utf8" });
	if (r1.status !== 0) {
		console.log("NSIS_COMPARE_SKIPPED (7z extract failed)", r1.status);
		return;
	}
	const appArchive = path.join(nsisExtractDir, "$PLUGINSDIR", "app-64.7z");
	let payloadDir = nsisExtractDir;
	if (fs.existsSync(appArchive)) {
		payloadDir = path.join(nsisExtractDir, "payload");
		fs.mkdirSync(payloadDir, { recursive: true });
		const r2 = spawnSync(sevenZip, ["x", "-y", `-o${payloadDir}`, appArchive], { encoding: "utf8" });
		if (r2.status !== 0) {
			console.log("NSIS_COMPARE_SKIPPED (could not extract app-64.7z)", r2.status);
			return;
		}
	}
	const keyRelPaths = [
		"mini-buddy.exe",
		path.join("resources", "app.asar"),
		path.join("resources", "mini-buddy", "THIRD_PARTY_NOTICES.txt"),
		path.join("resources", "mini-buddy", "mcp-servers", "time-tools-server.mjs"),
		path.join("resources", "mini-buddy", "skills", "meeting-brief", "SKILL.md"),
		path.join("resources", "mini-buddy", "skills", "source-fact-check", "SKILL.md"),
	];
	for (const rel of keyRelPaths) {
		const a = path.join(zipExtractDir, rel);
		const b = path.join(payloadDir, rel);
		assert.ok(fs.existsSync(a), `Missing in ZIP: ${rel}`);
		assert.ok(fs.existsSync(b), `Missing in NSIS payload: ${rel}`);
		assert.equal(sha256File(a), sha256File(b), `NSIS vs ZIP hash mismatch for ${rel}`);
	}
	console.log(`NSIS_VS_ZIP_MATCHED_OK (${keyRelPaths.length} key files identical)`);
}

async function waitForTerminalState(win, timeoutMs = 120_000) {
	const deadline = Date.now() + timeoutMs;
	let lastDiag = "";
	while (Date.now() < deadline) {
		const snap = await win.evaluate(() => window.miniBuddy.getSnapshot());
		const secStatus = snap.secretary.status;
		const workerStatuses = snap.workers.map((wk) => `${wk.sessionId}:${wk.status}`).join(",");
		lastDiag = `secretary=${secStatus} pending=${snap.pendingDecisionCount} workers=[${workerStatuses}]`;
		const allWorkersDone =
			snap.workers.length > 0 &&
			snap.workers.every((wk) => wk.status === "completed" || wk.status === "failed" || wk.status === "cancelled");
		if (secStatus === "idle" && snap.pendingDecisionCount === 0 && allWorkersDone) {
			return snap;
		}
		await new Promise((r) => setTimeout(r, 400));
	}
	throw new Error(`waitForTerminalState timed out after ${timeoutMs}ms; last=${lastDiag}`);
}

async function run() {
	const args = parseArgs(process.argv.slice(2));
	assert.ok(fs.existsSync(args.zipPath), `Missing zip artifact: ${args.zipPath}`);
	if (args.shotDir) fs.mkdirSync(args.shotDir, { recursive: true });

	const runToken = randomUUID().slice(0, 8);
	// Exclusive random temp root containing Chinese characters & spaces!
	const runRoot = makeTmp(`mb pkg 验收 ${runToken}-`);
	const pkgExtractDir = path.join(runRoot, "解压 产物");
	const nsisExtractDir = path.join(runRoot, "nsis 校验");
	const unrelatedCwd = path.join(runRoot, "无关 cwd");
	const udCtrl = path.join(runRoot, "ud ctrl");
	const ctrlReadDir = path.join(runRoot, "只读 资料");
	const ctrlWriteDir = path.join(runRoot, "可写 目录");
	fs.mkdirSync(pkgExtractDir, { recursive: true });
	fs.mkdirSync(unrelatedCwd, { recursive: true });
	fs.mkdirSync(udCtrl, { recursive: true });
	fs.mkdirSync(ctrlReadDir, { recursive: true });
	fs.mkdirSync(ctrlWriteDir, { recursive: true });

	const createdPaths = [runRoot];
	try {
		// 1. Extract ZIP into exclusive Chinese+spaces temp dir (NO system/registry changes)
		execFileSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-Command",
				`Expand-Archive -LiteralPath '${args.zipPath}' -DestinationPath '${pkgExtractDir}' -Force`,
			],
			{ stdio: "inherit" },
		);
		const exePath = path.join(pkgExtractDir, "mini-buddy.exe");
		assert.ok(fs.existsSync(exePath), `Missing executable: ${exePath}`);
		console.log("ZIP_EXTRACTED_OK", exePath);

		// 2. Compare NSIS embedded payload vs ZIP read-only (never executes installer!)
		compareNsisPayloadWithZip(args.setupPath, pkgExtractDir, nsisExtractDir);

		// --- Scenario A: 100% offline, empty userData, NO Node on PATH, real folder-picker boundary ---
		const gw = await startControlledGateway();
		const orphansBefore = countOrphanTimeTools();
		let app;
		try {
			app = await electron.launch({
				executablePath: exePath,
				cwd: unrelatedCwd,
				args: [`--user-data-dir=${udCtrl}`],
				env: buildMinimalNoNodeEnv({ MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" }),
			});
			const win = await app.firstWindow();
			await win.setViewportSize({ width: 1280, height: 800 });
			await win.waitForSelector('button:has-text("连接模型")', { timeout: 15_000 });
			const firstDesc = await win.locator(".empty-desc").innerText();
			assert.ok(firstDesc.includes("即可开始交谈"), `Unexpected first-run copy: ${firstDesc}`);

			// Connect via visible UI button
			await win.getByRole("button", { name: "连接模型" }).first().click();
			await win.fill("#mb-base-url", gw.baseUrl);
			await win.fill("#mb-model", "local-assistant");
			await win.getByRole("button", { name: "保存并连接" }).click();
			await win.waitForSelector('button:has-text("选择工作文件夹")', { timeout: 15_000 });
			console.log("FIRST_RUN_CONNECT_VIA_UI_OK");

			// Chat works WITHOUT selecting any folder
			await win.locator(".composer textarea").fill("你好，先随便聊聊");
			await win.getByRole("button", { name: "发送" }).click();
			await win.waitForFunction(() => document.body.innerText.includes("现在还没有授权工作文件夹"), null, { timeout: 15_000 });
			console.log("CHAT_WITHOUT_DIR_OK");

			// Real folder-picker button boundary test (ONLY OS dialog return is mocked!)
			await win.locator(".sidebar-footer button").first().click();
			await win.getByRole("tab", { name: "工作目录" }).click();
			// Cancel must NOT add any dir
			await app.evaluate((_e) => globalThis.__mbE2E.setNextOpenDialogResult({ canceled: true, filePaths: [] }));
			await win.getByRole("button", { name: "添加目录" }).first().click();
			await win.waitForTimeout(200);
			assert.ok((await win.locator(".modal-body").innerText()).includes("尚未授权只读目录"), "Cancel must not authorize read dir");
			// Select read dir -> UI updates
			await app.evaluate((_e, p) => globalThis.__mbE2E.setNextOpenDialogResult({ canceled: false, filePaths: [p] }), ctrlReadDir);
			await win.getByRole("button", { name: "添加目录" }).first().click();
			await win.waitForFunction((p) => document.querySelector(".modal-body")?.textContent?.includes(p), ctrlReadDir, { timeout: 5_000 });
			// Select write dir -> UI updates
			await app.evaluate((_e, p) => globalThis.__mbE2E.setNextOpenDialogResult({ canceled: false, filePaths: [p] }), ctrlWriteDir);
			await win.getByRole("button", { name: "添加目录" }).nth(1).click();
			await win.waitForFunction((p) => document.querySelector(".modal-body")?.textContent?.includes(p), ctrlWriteDir, { timeout: 5_000 });
			await win.getByRole("button", { name: "保存并连接" }).click();
			await win.waitForFunction(() => document.body.innerText.includes("只读 1 / 可写 1"), null, { timeout: 10_000 });
			console.log("FOLDER_PICKER_BOUNDARY_OK");

			// Quit cleanly, assert lock & MCP child process released
			await app.evaluate(() => globalThis.__mbE2E.quitApp());
			await app.close().catch(() => {});
			app = undefined;
			await new Promise((r) => setTimeout(r, 400));
			assert.equal(fs.existsSync(path.join(udCtrl, "mini-buddy.sqlite.lock")), false);
			const orphansAfterA = countOrphanTimeTools();
			assert.ok(orphansAfterA <= orphansBefore, `Leaked MCP process: ${orphansAfterA} vs ${orphansBefore}`);

			// Reopen preserves non-sensitive config & dirs & history
			app = await electron.launch({
				executablePath: exePath,
				cwd: unrelatedCwd,
				args: [`--user-data-dir=${udCtrl}`],
				env: buildMinimalNoNodeEnv({ MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" }),
			});
			const winRe = await app.firstWindow();
			await winRe.waitForFunction(
				() =>
					document.body.innerText.includes("现在还没有授权工作文件夹") &&
					document.body.innerText.includes("只读 1 / 可写 1"),
				null,
				{ timeout: 15_000 },
			);
			await app.evaluate(() => globalThis.__mbE2E.quitApp());
			await app.close().catch(() => {});
			app = undefined;
			await new Promise((r) => setTimeout(r, 300));
			console.log("SCENARIO_A_OFFLINE_PASSED");
		} finally {
			if (app) await app.close().catch(() => {});
			await gw.close().catch(() => {});
		}

		// --- Scenario B (OPT-IN `--live` only): Real Magpie deepseek/deepseek-flash ---
		if (!args.live) {
			console.log("LIVE_SMOKE_SKIPPED (pass --live to run real Magpie check)");
			return;
		}
		const udLive = path.join(runRoot, "ud live");
		const liveReadDir = path.join(runRoot, "live read");
		const liveWriteDir = path.join(runRoot, "live write");
		fs.mkdirSync(udLive, { recursive: true });
		fs.mkdirSync(liveReadDir, { recursive: true });
		fs.mkdirSync(liveWriteDir, { recursive: true });

		// Anonymous synthetic notes:
		//   2026-10-31 21:00 Asia/Kolkata (UTC+05:30) = 2026-10-31 15:30 UTC = 2026-10-31 08:30 PDT (SAME day!)
		//   2026-11-01 21:00 Asia/Kolkata (UTC+05:30) = 2026-11-01 15:30 UTC = 2026-11-01 07:30 PST (after US DST fallback!)
		//   2026-10-31 09:00 Asia/Kolkata (UTC+05:30) = 2026-10-31 03:30 UTC = 2026-10-30 20:30 PDT (CROSS-day -1天!)
		const liveSource = `# 匿名跨时区例会纪要

- 会议日期：2026-10-31（周六），孟买时间（Asia/Kolkata）21:00 开始
- 另一参会地：洛杉矶（America/Los_Angeles）
- 另附早间值班时间供跨日核对：2026-10-31 孟买 09:00
- 决定：下版演示优先保证“离线也能跑”的本地工具能力。（周航提出，已同意）
- 行动项：林静在 2026-11-02 前发出修正后的邀请链接。
- 人工备注（请原样保留）：内部试听链接仅限当次评审使用，会后收回。
`;
		fs.writeFileSync(path.join(liveReadDir, "例会纪要.md"), liveSource, "utf8");

		let liveApp;
		const t0 = Date.now();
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

			// Connect Magpie via real UI + real folder-picker boundary
			await w.getByRole("button", { name: "连接模型" }).first().click();
			await w.fill("#mb-base-url", "http://127.0.0.1:3425/v1");
			await w.fill("#mb-model", "deepseek/deepseek-flash");
			await w.selectOption("#mb-api", "openai-responses");
			await w.selectOption("#mb-auth-mode", "keyless");
			await w.getByRole("tab", { name: "工作目录" }).click();
			await liveApp.evaluate((_e, p) => globalThis.__mbE2E.setNextOpenDialogResult({ canceled: false, filePaths: [p] }), liveReadDir);
			await w.getByRole("button", { name: "添加目录" }).first().click();
			await w.waitForFunction((p) => document.querySelector(".modal-body")?.textContent?.includes(p), liveReadDir, { timeout: 5_000 });
			await liveApp.evaluate((_e, p) => globalThis.__mbE2E.setNextOpenDialogResult({ canceled: false, filePaths: [p] }), liveWriteDir);
			await w.getByRole("button", { name: "添加目录" }).nth(1).click();
			await w.waitForFunction((p) => document.querySelector(".modal-body")?.textContent?.includes(p), liveWriteDir, { timeout: 5_000 });
			await w.getByRole("button", { name: "保存并连接" }).click();
			await w.waitForFunction(() => document.body.innerText.includes("只读 1 / 可写 1"), null, { timeout: 15_000 });

			// Round 1: normal Chinese request
			await w.locator(".composer textarea").fill(
				"请读取 例会纪要.md，核对孟买 2026-10-31 21:00 与 2026-10-31 09:00 各自对应的洛杉矶时间（确认哪条同日、哪条跨日），并核对次日 2026-11-01 21:00 孟买时间在洛杉矶冬令时切换后的结果，整理决定、行动项和待确认项，原样保留人工备注，保存到 例会简报.md。",
			);
			await w.getByRole("button", { name: "发送" }).click();

			const card1 = await w.waitForSelector('[data-testid^="approval-card-"]', { timeout: 90_000 }).catch(() => null);
			assert.ok(card1, "Round 1 must produce an approval card for 例会简报.md");
			await w.getByRole("button", { name: "允许本次" }).click();
			// WAIT FOR TRUE TERMINAL STATE (BOTH Worker AND Secretary finished!)
			await waitForTerminalState(w, 90_000);
			const round1Elapsed = Date.now() - t0;

			const briefPath = path.join(liveWriteDir, "例会简报.md");
			assert.ok(fs.existsSync(briefPath), "Round 1 must create 例会简报.md");
			const round1Content = fs.readFileSync(briefPath, "utf8");
			const snap1 = await w.evaluate(() => window.miniBuddy.getSnapshot());
			const workerCount1 = snap1.workers.length;
			const briefWorker = snap1.workers.find((wk) => wk.artifacts.some((a) => a.label === "例会简报.md")) ?? snap1.workers[0];
			assert.ok(briefWorker, "Round 1 must produce a Worker owning 例会简报.md");
			const workerId1 = briefWorker.sessionId;
			const detail1 = await w.evaluate((id) => window.miniBuddy.getWorkerDetail(id), workerId1);
			const runs1 = detail1.runs.length;
			console.log(`ROUND_1_TERMINAL_OK elapsedMs=${round1Elapsed} workers=${workerCount1} briefWorkerId=${workerId1} runs=${runs1} tools=${detail1.tools.length}`);
			console.log("ROUND_1_TOOLS:", detail1.tools.map((t) => `${t.toolName}:${t.isError ? "ERR" : "OK"}`).join(", "));
			console.log("ROUND_1_CONTENT_HEAD:\n" + round1Content.slice(0, 1200));

			// Verify title has NO literal [tru... artifact!
			const headerTitle = await w.locator(".topbar-title").innerText();
			assert.equal(headerTitle.includes("[tru"), false, `Header title leaked [tru truncation marker: ${headerTitle}`);
			console.log("HEADER_TITLE_OK:", headerTitle);

			// Open artifact preview owned by briefWorker
			const briefCardBtn = w.locator(".worker-card-btn", { hasText: "例会简报.md" }).first();
			if (await briefCardBtn.count()) {
				await briefCardBtn.click();
			} else if (await w.locator(".artifact-quick-chip").count()) {
				await w.locator(".artifact-quick-chip").first().click();
			} else {
				await w.locator(".worker-card-btn").first().click();
			}
			await w.waitForTimeout(400);

			// Round 2: TRUE POST-COMPLETION FOLLOW-UP on the SAME Worker!
			const followUpMarker = "例会冬令时复核责任人为周航，需在 11 月 3 日前书面确认";
			assert.equal(round1Content.includes(followUpMarker), false, "Marker must NOT exist before follow-up");
			const tFollow = Date.now();
			await w.locator(".panel-followup textarea").fill(`请在待确认项末尾新增一条：${followUpMarker}。`);
			await w.locator(".panel-followup button.send-btn").click();

			const card2 = await w.waitForSelector('[data-testid^="approval-card-"]', { timeout: 60_000 }).catch(() => null);
			assert.ok(card2, "Round 2 follow-up must trigger exactly one approval card");
			assert.equal(await w.locator('[data-testid^="approval-card-"]').count(), 1);
			await w.getByRole("button", { name: "允许本次" }).click();
			await waitForTerminalState(w, 120_000);
			const round2Elapsed = Date.now() - tFollow;

			const round2Content = fs.readFileSync(briefPath, "utf8");
			const snap2 = await w.evaluate(() => window.miniBuddy.getSnapshot());
			assert.equal(snap2.workers.length, workerCount1, "Follow-up MUST NOT spawn a new Worker");
			assert.ok(snap2.workers.some((wk) => wk.sessionId === workerId1), "Follow-up must keep same briefWorkerId");
			const detail2 = await w.evaluate((id) => window.miniBuddy.getWorkerDetail(id), workerId1);
			assert.equal(detail2.runs.length, runs1 + 1, `Expected new Run on same Worker (${runs1} -> ${runs1 + 1}), got ${detail2.runs.length}`);
			assert.ok(round2Content.includes(followUpMarker), "Follow-up change missing from file on disk");
			assert.ok(round2Content.includes("内部试听链接仅限当次评审使用，会后收回"), "Human note must be preserved after follow-up");
			console.log(`ROUND_2_FOLLOWUP_TERMINAL_OK elapsedMs=${round2Elapsed} workerId=${workerId1} runs=${detail2.runs.length} bytesBefore=${round1Content.length} bytesAfter=${round2Content.length}`);
			console.log("ROUND_2_TOOLS:", detail2.tools.map((t) => `${t.toolName}:${t.isError ? "ERR" : "OK"}`).join(", "));
			console.log("ROUND_2_CONTENT:\n" + round2Content);

			// Refresh doc tab & capture terminal-state screenshots (NO 处理中/思考中!)
			if (args.shotDir) {
				await w.waitForTimeout(350);
				if (await w.getByRole("button", { name: /^成果$/ }).count()) {
					await w.getByRole("button", { name: /^成果$/ }).click();
					await w.waitForTimeout(300);
				}
				await w.screenshot({ path: path.join(args.shotDir, "01-live-final-brief-terminal.png") });
				await w.getByRole("button", { name: /任务详情/ }).click();
				await w.waitForTimeout(250);
				if (await w.getByRole("button", { name: "查看技术细节" }).count()) {
					await w.getByRole("button", { name: "查看技术细节" }).click();
					await w.waitForTimeout(200);
				}
				await w.screenshot({ path: path.join(args.shotDir, "02-live-final-detail-terminal.png") });
				console.log("LIVE_FINAL_SHOTS_SAVED", args.shotDir);
			}

			await liveApp.evaluate(() => globalThis.__mbE2E.quitApp());
			await liveApp.close().catch(() => {});
			liveApp = undefined;
			await new Promise((r) => setTimeout(r, 400));
			console.log(`LIVE_MAGPIE_COMPLETE totalMs=${Date.now() - t0}`);
		} finally {
			if (liveApp) await liveApp.close().catch(() => {});
		}
	} finally {
		for (const p of createdPaths) {
			fs.rmSync(p, { recursive: true, force: true });
		}
	}
	console.log("PACKAGED_VERIFICATION_DONE");
}

run().catch((err) => {
	console.error("PACKAGED_VERIFICATION_FAILED:", err);
	process.exitCode = 1;
});
