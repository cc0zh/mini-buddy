import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { BrowserSessionManager, createBrowserTool } from "../../src/tools/browser.ts";

function buildSyntheticPdf(pageTexts) {
	const objects = [];
	objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
	const pageObjNums = pageTexts.map((_, i) => 4 + i * 2);
	objects.push(
		`2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageTexts.length} >>\nendobj\n`,
	);
	objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");

	for (let i = 0; i < pageTexts.length; i++) {
		const pageNum = 4 + i * 2;
		const contentNum = pageNum + 1;
		const lines = pageTexts[i] ? pageTexts[i].split("\n") : [];
		const pageHeight = Math.max(792, 60 + lines.length * 14);
		const escaped = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
		const streamBody =
			lines.length > 0
				? `BT\n/F1 10 Tf\n36 ${pageHeight - 30} Td\n12 TL\n${lines.map((l, idx) => (idx === 0 ? `(${escaped(l)}) Tj` : `T* (${escaped(l)}) Tj`)).join("\n")}\nET\n`
				: "";
		const streamLen = Buffer.byteLength(streamBody, "latin1");
		objects.push(
			`${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 800 ${pageHeight}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`,
		);
		objects.push(`${contentNum} 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamBody}endstream\nendobj\n`);
	}

	let body = "%PDF-1.4\n";
	const offsets = [0];
	for (const obj of objects) {
		offsets.push(Buffer.byteLength(body, "latin1"));
		body += obj;
	}
	const xrefPos = Buffer.byteLength(body, "latin1");
	body += `xref\n0 ${objects.length + 1}\n`;
	body += "0000000000 65535 f \n";
	for (let i = 1; i < offsets.length; i++) {
		body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
	}
	body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
	return Buffer.from(body, "latin1");
}

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-phase3-e2e-data-"));
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-phase3-e2e-work-"));
const screenshotDir = process.env.MB_E2E_SCREENSHOT_DIR?.trim() || "";

// Seed initial desktop config with authorized read directory and live watcher enabled.
fs.writeFileSync(
	path.join(userDataDir, "desktop-config.json"),
	JSON.stringify(
		{
			baseUrl: "http://127.0.0.1:9/v1",
			modelId: "phase3-e2e-model",
			authMode: "none",
			readDirs: [workDir],
			writeDirs: [],
			fileWatcherEnabled: true,
			browserEnabled: true,
			browserHeadless: false,
			browserCdpUrl: "",
		},
		null,
		2,
	),
);

let electronApp;
let testHttpServer;
try {
	// Local HTTP server for verifying the inline embedded browser & shared Playwright CDP control.
	testHttpServer = http.createServer((req, res) => {
		if (req.url === "/popup-target") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end("<!doctype html><html><head><title>Popup Intercepted</title></head><body><h1>Inline Popup OK</h1></body></html>");
			return;
		}
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(`<!doctype html>
<html>
<head><title>Mini Buddy Inline Browser Test</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 24px; background: #ffffff; color: #18181b; }
  .card { border: 1px solid #e4e4e7; border-radius: 10px; padding: 16px; max-width: 420px; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 13px; color: #52525b; margin: 0 0 12px; }
  input { padding: 6px 10px; border: 1px solid #d4d4d8; border-radius: 6px; width: 200px; }
  button { padding: 6px 12px; border: 0; border-radius: 6px; background: #2563eb; color: #fff; cursor: pointer; margin-left: 6px; }
  #worker-status { margin-top: 12px; font-weight: 600; color: #15803d; }
</style>
</head>
<body>
  <div class="card">
    <h1>Inline Embedded Browser</h1>
    <p>Shared between user and Worker Playwright CDP inside SidePanelArea.</p>
    <input id="note-input" placeholder="Type note..." />
    <button id="apply-btn" type="button">Apply</button>
    <div id="worker-status">Ready</div>
    <p style="margin-top:12px"><a id="blank-link" href="/popup-target" target="_blank">Open target=_blank inline</a></p>
  </div>
  <script>
    document.getElementById("apply-btn").addEventListener("click", () => {
      const val = document.getElementById("note-input").value;
      document.getElementById("worker-status").textContent = "Applied: " + val;
    });
  </script>
</body>
</html>`);
	});
	await new Promise((resolve) => testHttpServer.listen(0, "127.0.0.1", resolve));
	const addr = testHttpServer.address();
	const testPageUrl = `http://127.0.0.1:${addr.port}/`;

	electronApp = await electron.launch({
		args: [path.resolve("dist/desktop/main.mjs"), `--user-data-dir=${userDataDir}`],
		env: {
			...process.env,
			MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1",
		},
	});
	const page = await electronApp.firstWindow();
	await page.waitForLoadState("domcontentloaded");
	await page.setViewportSize({ width: 1280, height: 820 });

	// 1. Verify Browser Automation Settings UI (enabled default, headed/headless toggle, CDP URL input)
	await page.getByTestId("nav-settings").click();
	await page.getByTestId("settings-nav-web").click();
	await page.getByTestId("browser-settings-section").waitFor({ state: "visible", timeout: 8_000 });
	const badgeText = await page.getByTestId("browser-availability-badge").textContent();
	assert.ok(badgeText && badgeText.trim().length > 0, `Expected browser availability badge text, got: ${badgeText}`);
	assert.equal(
		await page.getByTestId("toggle-browser-btn").locator("button").getAttribute("aria-checked"),
		"true",
	);
	assert.equal(
		await page.getByTestId("toggle-browser-headless-btn").locator("button").getAttribute("aria-checked"),
		"false",
	);
	const cdpInput = page.getByTestId("input-browser-cdp-url");
	await cdpInput.waitFor({ state: "visible", timeout: 8_000 });
	assert.equal(await cdpInput.inputValue(), "");
	if (screenshotDir) {
		await page.screenshot({ path: path.join(screenshotDir, "phase3-settings-browser.png") });
	}
	// Verify toggling headless mode and setting a CDP URL persists via saveConfig
	await page.getByTestId("toggle-browser-headless-btn").locator("button").click();
	await page.waitForFunction(
		() => {
			const toggle = document.querySelector('[data-testid="toggle-browser-headless-btn"] button');
			const saveBtn = document.querySelector('[data-testid="btn-save-browser"]');
			return toggle?.getAttribute("aria-checked") === "true" && saveBtn instanceof HTMLButtonElement && !saveBtn.disabled;
		},
		undefined,
		{ timeout: 10_000 },
	);
	await cdpInput.fill("http://127.0.0.1:9222");
	await page.getByTestId("btn-save-browser").click();
	await page.waitForFunction(
		() => document.querySelector('[data-testid="browser-availability-badge"]')?.textContent?.includes("CDP"),
		undefined,
		{ timeout: 10_000 },
	);

	// 2. Verify File Watcher Settings UI
	await page.getByTestId("settings-nav-folders").click();
	await page.getByTestId("watcher-settings-section").waitFor({ state: "visible", timeout: 8_000 });
	assert.equal(
		await page.getByTestId("toggle-watcher-btn").locator("button").getAttribute("aria-checked"),
		"true",
	);
	await page.getByTestId("settings-close-btn").click();

	// 3. Open Workspace Activity Pane and trigger live file watcher events
	await page.getByTestId("btn-workspace-activity").click();
	await page.getByTestId("workspace-activity-pane").waitFor({ state: "visible", timeout: 8_000 });

	fs.writeFileSync(
		path.join(workDir, "workflow.mmd"),
		`flowchart LR
  User[User Request] --> Sec{Secretary}
  Sec -->|Delegate| Browser[Worker Browser]
  Sec -->|Watch| Watcher[File Watcher]
  Browser --> Preview((Read-Only Preview))
  Watcher --> Preview
`,
	);
	fs.writeFileSync(
		path.join(workDir, "metrics.csv"),
		`Component,Status,Latency_ms,Owner
Playwright Browser,Ready,142,Worker
File Watcher,Watching,12,Main
PDF Preview,Ready,38,Renderer
Mermaid SVG,Ready,6,Renderer
`,
	);
	fs.writeFileSync(
		path.join(workDir, "architecture-brief.pdf"),
		buildSyntheticPdf([
			"Mini Buddy Phase 3 Architecture Brief\nPage 1: Playwright Browser, Local Watchers, Read-Only Previews",
			"Page 2: Security & Isolation\nStrict Secretary/Worker role separation verified.",
		]),
	);

	// Wait for live watcher to surface all 3 files in WorkspaceActivityPane
	await page.getByTestId("watcher-preview-workflow.mmd").waitFor({ state: "visible", timeout: 10_000 });
	await page.getByTestId("watcher-preview-metrics.csv").waitFor({ state: "visible", timeout: 10_000 });
	await page.getByTestId("watcher-preview-architecture-brief.pdf").waitFor({ state: "visible", timeout: 10_000 });

	if (screenshotDir) {
		await page.screenshot({ path: path.join(screenshotDir, "phase3-watcher-activity.png") });
	}

	// 4. Open Mermaid Read-Only Preview from live watcher list
	await page.getByTestId("watcher-preview-workflow.mmd").click();
	await page.getByTestId("mermaid-preview").waitFor({ state: "visible", timeout: 8_000 });
	await page.getByTestId("mermaid-svg").waitFor({ state: "visible", timeout: 8_000 });
	if (screenshotDir) {
		await page.screenshot({ path: path.join(screenshotDir, "phase3-preview-mermaid.png") });
	}

	// 5. Open CSV Table Read-Only Preview
	await page.getByTestId("btn-workspace-activity").click();
	await page.getByTestId("watcher-preview-metrics.csv").click();
	await page.getByTestId("table-preview").waitFor({ state: "visible", timeout: 8_000 });
	await page.getByTestId("table-preview-grid").waitFor({ state: "visible", timeout: 8_000 });
	const tableText = await page.getByTestId("table-preview-grid").textContent();
	assert.ok(tableText?.includes("Playwright Browser"), `Expected CSV row in table preview, got: ${tableText}`);
	if (screenshotDir) {
		await page.screenshot({ path: path.join(screenshotDir, "phase3-preview-table.png") });
	}

	// 6. Open PDF Read-Only Preview
	await page.getByTestId("btn-workspace-activity").click();
	await page.getByTestId("watcher-preview-architecture-brief.pdf").click();
	await page.getByTestId("pdf-preview").waitFor({ state: "visible", timeout: 8_000 });
	await page.getByTestId("pdf-page-1").waitFor({ state: "visible", timeout: 8_000 });
	await page.getByTestId("pdf-page-2").waitFor({ state: "visible", timeout: 8_000 });
	const pdfText = await page.getByTestId("pdf-preview").textContent();
	assert.ok(pdfText?.includes("Mini Buddy Phase 3 Architecture Brief"), `Expected PDF text, got: ${pdfText}`);
	if (screenshotDir) {
		await page.screenshot({ path: path.join(screenshotDir, "phase3-preview-pdf.png") });
	}

	// 7. Inline Embedded Browser (WebContentsView) in SidePanelArea:
	//    - Open via TopBar, navigate to local test page, verify bounds & visibility
	//    - Verify zero modal bleed-through (Settings & Command Palette hide native WebContentsView)
	//    - Verify shared Playwright CDP Worker control on the exact embedded WebContentsView (never touching main UI)
	const getEmbeddedDebug = () =>
		electronApp.evaluate(() => globalThis.__mbE2E?.getEmbeddedBrowserDebug?.() ?? null);

	await page.getByTestId("btn-open-browser").click();
	await page.getByTestId("browser-pane").waitFor({ state: "visible", timeout: 8_000 });
	const urlInput = page.getByTestId("browser-url-input");
	await urlInput.fill(testPageUrl);
	await urlInput.press("Enter");

	// Wait for embedded WebContentsView to load and become visible with real bounds inside SidePanelArea
	let embeddedDbg = null;
	for (let i = 0; i < 40; i++) {
		embeddedDbg = await getEmbeddedDebug();
		if (embeddedDbg?.visible && embeddedDbg.bounds.width > 100 && embeddedDbg.bounds.height > 100 && embeddedDbg.url.startsWith(testPageUrl)) {
			break;
		}
		await page.waitForTimeout(150);
	}
	assert.ok(embeddedDbg?.visible, `Expected embedded WebContentsView visible, got: ${JSON.stringify(embeddedDbg)}`);
	assert.ok(embeddedDbg.bounds.width > 100 && embeddedDbg.bounds.height > 100, `Invalid bounds: ${JSON.stringify(embeddedDbg.bounds)}`);

	// 7a. Zero modal bleed-through: opening Settings must immediately hide the native WebContentsView
	await page.getByTestId("nav-settings").click();
	await page.getByTestId("settings-close-btn").waitFor({ state: "visible", timeout: 8_000 });
	let hiddenDuringSettings = false;
	for (let i = 0; i < 20; i++) {
		const dbg = await getEmbeddedDebug();
		if (dbg && !dbg.visible && dbg.bounds.width === 0 && dbg.bounds.height === 0) {
			hiddenDuringSettings = true;
			break;
		}
		await page.waitForTimeout(100);
	}
	assert.ok(hiddenDuringSettings, "Expected embedded WebContentsView to hide immediately when Settings modal opens");
	await page.getByTestId("settings-close-btn").click();

	// Closing Settings must restore visibility
	let restoredAfterSettings = false;
	for (let i = 0; i < 20; i++) {
		const dbg = await getEmbeddedDebug();
		if (dbg?.visible && dbg.bounds.width > 100) {
			restoredAfterSettings = true;
			break;
		}
		await page.waitForTimeout(100);
	}
	assert.ok(restoredAfterSettings, "Expected embedded WebContentsView to restore after closing Settings modal");

	// 7b. Zero modal bleed-through: Command Palette must also hide the native WebContentsView
	await page.getByTestId("btn-open-palette").click();
	let hiddenDuringPalette = false;
	for (let i = 0; i < 20; i++) {
		const dbg = await getEmbeddedDebug();
		if (dbg && !dbg.visible) {
			hiddenDuringPalette = true;
			break;
		}
		await page.waitForTimeout(100);
	}
	assert.ok(hiddenDuringPalette, "Expected embedded WebContentsView to hide when Command Palette opens");
	await page.keyboard.press("Escape");
	for (let i = 0; i < 20; i++) {
		const dbg = await getEmbeddedDebug();
		if (dbg?.visible && dbg.bounds.width > 100) break;
		await page.waitForTimeout(100);
	}

	// 7c. Shared Worker Playwright CDP control targeting ONLY the embedded WebContentsView
	const workerTarget = await electronApp.evaluate(() => globalThis.__mbE2E?.ensureEmbeddedBrowserWorkerTarget?.() ?? null);
	assert.ok(workerTarget?.cdpUrl && workerTarget?.targetId, `Expected embedded CDP target info, got: ${JSON.stringify(workerTarget)}`);

	const workerBrowserManager = new BrowserSessionManager({
		embeddedCdpProvider: {
			ensureTarget: async () => workerTarget,
		},
	});
	const workerBrowserTool = createBrowserTool({
		enabled: true,
		manager: workerBrowserManager,
	});
	try {
		const fillRes = await workerBrowserTool.execute("e2e-fill", {
			action: "fill",
			selector: "#note-input",
			value: "Worker Live Control",
		});
		assert.ok(!fillRes.isError, `Worker fill failed: ${JSON.stringify(fillRes)}`);

		const clickRes = await workerBrowserTool.execute("e2e-click", {
			action: "click",
			selector: "#apply-btn",
		});
		assert.ok(!clickRes.isError, `Worker click failed: ${JSON.stringify(clickRes)}`);

		const extractRes = await workerBrowserTool.execute("e2e-extract", {
			action: "extract",
			mode: "text",
			selector: "#worker-status",
		});
		assert.ok(!extractRes.isError, `Worker extract failed: ${JSON.stringify(extractRes)}`);
		const extracted = extractRes.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		assert.ok(extracted.includes("Applied: Worker Live Control"), `Expected Worker DOM update, got: ${extracted}`);

		// Main React UI BrowserWindow must remain 100% untouched!
		assert.ok(await page.getByTestId("browser-pane").isVisible(), "Main React UI must remain intact");

		if (screenshotDir) {
			// Composite mainWindow screenshot with child WebContentsView capturePage() at exact native bounds
			// (Electron's mainWindow.capturePage() captures only the main webContents, not child WebContentsViews).
			await page.waitForTimeout(300);
			const [winB64, viewB64, dbg] = await Promise.all([
				electronApp.evaluate(() => globalThis.__mbE2E?.captureWindowPngBase64?.() ?? null),
				electronApp.evaluate(() => globalThis.__mbE2E?.captureEmbeddedViewPngBase64?.() ?? null),
				getEmbeddedDebug(),
			]);
			assert.ok(viewB64 && viewB64.length > 200, "Expected non-empty WebContentsView capturePage() PNG");
			if (winB64 && viewB64 && dbg?.bounds) {
				const compositedB64 = await page.evaluate(
					async ({ winSrc, viewSrc, rect }) => {
						const loadImg = (src) =>
							new Promise((resolve, reject) => {
								const img = new Image();
								img.onload = () => resolve(img);
								img.onerror = reject;
								img.src = `data:image/png;base64,${src}`;
							});
						const [winImg, viewImg] = await Promise.all([loadImg(winSrc), loadImg(viewSrc)]);
						const canvas = document.createElement("canvas");
						canvas.width = winImg.naturalWidth;
						canvas.height = winImg.naturalHeight;
						const ctx = canvas.getContext("2d");
						ctx.drawImage(winImg, 0, 0);
						const scaleX = winImg.naturalWidth / window.innerWidth;
						const scaleY = winImg.naturalHeight / window.innerHeight;
						ctx.drawImage(
							viewImg,
							Math.round(rect.x * scaleX),
							Math.round(rect.y * scaleY),
							Math.round(rect.width * scaleX),
							Math.round(rect.height * scaleY),
						);
						return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
					},
					{ winSrc: winB64, viewSrc: viewB64, rect: dbg.bounds },
				);
				fs.writeFileSync(path.join(screenshotDir, "phase3-embedded-browser.png"), Buffer.from(compositedB64, "base64"));
			} else {
				await page.screenshot({ path: path.join(screenshotDir, "phase3-embedded-browser.png") });
			}
		}
	} finally {
		// Non-destructive CDP detach: closing Worker's BrowserSessionManager MUST NOT destroy the user's embedded view
		await workerBrowserManager.close();
	}

	const afterDetachDbg = await getEmbeddedDebug();
	assert.ok(afterDetachDbg?.hasView && afterDetachDbg.url.startsWith(testPageUrl), `Expected embedded view to survive Worker CDP detach, got: ${JSON.stringify(afterDetachDbg)}`);

	// 7d. Explicit user close destroys the embedded view cleanly
	await page.getByTestId("browser-btn-close").click();
	let closedCleanly = false;
	for (let i = 0; i < 20; i++) {
		const dbg = await getEmbeddedDebug();
		if (dbg && !dbg.visible && !dbg.hasView) {
			closedCleanly = true;
			break;
		}
		await page.waitForTimeout(100);
	}
	assert.ok(closedCleanly, "Expected embedded WebContentsView to close cleanly on explicit Close button click");

	console.log("ELECTRON_PHASE3_E2E_OK");
} finally {
	await electronApp?.close().catch(() => {});
	if (testHttpServer) {
		await new Promise((resolve) => testHttpServer.close(() => resolve()));
	}
	fs.rmSync(userDataDir, { recursive: true, force: true });
	fs.rmSync(workDir, { recursive: true, force: true });
}
