import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-exec-ui-e2e-"));
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-exec-work-"));
fs.writeFileSync(path.join(workDir, "sample.txt"), "hello world", "utf8");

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

	// Open Settings modal -> 工具与技能 tab.
	await page.getByTestId("nav-settings").click();
	await page.getByTestId("settings-nav-execution").click();

	const shellCard = page.getByTestId("cap-shell-card");
	const runCodeCard = page.getByTestId("cap-run-code-card");
	await shellCard.waitFor({ state: "visible", timeout: 8000 });
	await runCodeCard.waitFor({ state: "visible", timeout: 8000 });

	// Default state: both OFF, explicit non-sandbox warning visible.
	const shellTextInitial = await shellCard.textContent();
	assert.ok(shellTextInitial?.includes("已关闭"), `Expected shell disabled by default, got: ${shellTextInitial}`);
	assert.ok(shellTextInitial?.includes("并非文件沙箱"), `Expected non-sandbox warning, got: ${shellTextInitial}`);
	const rcTextInitial = await runCodeCard.textContent();
	assert.ok(rcTextInitial?.includes("已关闭"), `Expected run_code disabled by default, got: ${rcTextInitial}`);

	// Toggle shell ON -> verify UI updates & persists to config.
	await page.getByTestId("toggle-shell-btn").locator("button").click();
	await page.waitForFunction(() => {
		const el = document.querySelector('[data-testid="cap-shell-card"]');
		return Boolean(el?.textContent?.includes("已启用（逐次审批）"));
	});

	// Toggle run_code ON -> verify UI updates & persists to config.
	await page.getByTestId("toggle-run-code-btn").locator("button").click();
	await page.waitForFunction(() => {
		const el = document.querySelector('[data-testid="cap-run-code-card"]');
		return Boolean(el?.textContent?.includes("已启用"));
	});

	const cfgPath = path.join(userDataDir, "desktop-config.json");
	const cfgOn = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
	assert.equal(cfgOn.shellEnabled, true);
	assert.equal(cfgOn.codeExecutionEnabled, true);

	// Verify real Electron host IPC handles getCapabilities cleanly.
	const capsOn = await page.evaluate(() => window.miniBuddy.getCapabilities());
	assert.equal(capsOn.shellEnabled, true);
	assert.equal(capsOn.codeExecutionEnabled, true);

	// Toggle both back OFF.
	await page.getByTestId("toggle-shell-btn").locator("button").click();
	await page.waitForFunction(() => {
		const el = document.querySelector('[data-testid="cap-shell-card"]');
		return Boolean(el?.textContent?.includes("已关闭"));
	});
	await page.getByTestId("toggle-run-code-btn").locator("button").click();
	await page.waitForFunction(() => {
		const el = document.querySelector('[data-testid="cap-run-code-card"]');
		return Boolean(el?.textContent?.includes("已关闭"));
	});

	const cfgOff = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
	assert.equal(cfgOff.shellEnabled, false);
	assert.equal(cfgOff.codeExecutionEnabled, false);

	console.log("ELECTRON_EXECUTION_UI_E2E_OK");
} finally {
	await electronApp?.close().catch(() => {});
	fs.rmSync(userDataDir, { recursive: true, force: true });
	fs.rmSync(workDir, { recursive: true, force: true });
}
