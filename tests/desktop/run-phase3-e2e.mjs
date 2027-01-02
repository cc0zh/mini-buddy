import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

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
try {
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

	console.log("ELECTRON_PHASE3_E2E_OK");
} finally {
	await electronApp?.close().catch(() => {});
	fs.rmSync(userDataDir, { recursive: true, force: true });
	fs.rmSync(workDir, { recursive: true, force: true });
}
