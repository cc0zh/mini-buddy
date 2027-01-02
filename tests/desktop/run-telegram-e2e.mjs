import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-telegram-ui-e2e-"));
const TEST_ENV_NAME = "MINI_BUDDY_E2E_TG_TOKEN";
const TEST_SECRET_TOKEN = "998877665:AAH_e2e_secret_telegram_token_123456789";

const mockTgServer = http.createServer((req, res) => {
	const url = req.url ?? "";
	const prefix = `/bot${TEST_SECRET_TOKEN}/`;
	if (!url.startsWith(prefix)) {
		res.writeHead(401, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }));
		return;
	}
	const method = url.slice(prefix.length);
	if (method === "getMe") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				ok: true,
				result: { id: 777001, is_bot: true, first_name: "Mini Buddy", username: "mini_buddy_e2e_bot" },
			}),
		);
		return;
	}
	if (method === "getUpdates") {
		setTimeout(() => {
			if (!res.writableEnded) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, result: [] }));
			}
		}, 100);
		return;
	}
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify({ ok: true, result: true }));
});

await new Promise((resolve) => mockTgServer.listen(0, "127.0.0.1", resolve));
const tgAddr = mockTgServer.address();
const tgBaseUrl = `http://127.0.0.1:${tgAddr.port}`;

let electronApp;
try {
	electronApp = await electron.launch({
		args: [path.resolve("dist/desktop/main.mjs"), `--user-data-dir=${userDataDir}`],
		env: {
			...process.env,
			MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1",
			MINI_BUDDY_TELEGRAM_API_BASE: tgBaseUrl,
			[TEST_ENV_NAME]: TEST_SECRET_TOKEN,
		},
	});
	const page = await electronApp.firstWindow();
	await page.waitForLoadState("domcontentloaded");

	// Open Settings modal -> Telegram 机器人 page.
	await page.getByTestId("nav-settings").click();
	await page.getByTestId("settings-nav-telegram").click();

	const section = page.getByTestId("telegram-settings-section");
	await section.waitFor({ state: "visible", timeout: 8000 });

	// Default state: disabled.
	assert.equal(await page.getByTestId("toggle-telegram-btn").locator("button").getAttribute("aria-checked"), "false");
	const initialBadge = await page.getByTestId("telegram-status-badge").textContent();
	assert.ok(initialBadge?.includes("未启用"), `Expected disabled badge, got: ${initialBadge}`);

	// Fill env var name & test connection against local mock Telegram server.
	await page.getByTestId("input-telegram-token-env").fill(TEST_ENV_NAME);
	await page.getByTestId("btn-test-telegram").click();
	const feedback = page.getByTestId("telegram-test-feedback");
	await feedback.waitFor({ state: "visible", timeout: 8000 });
	const feedbackText = await feedback.textContent();
	assert.ok(feedbackText?.includes("@mini_buddy_e2e_bot"), `Expected bot username in feedback, got: ${feedbackText}`);

	// Enable Telegram Bot, add allowed chat ID, and save.
	await page.getByTestId("toggle-telegram-btn").locator("button").click();
	await page.getByTestId("input-telegram-allowed-chats").fill("123456789\n-100987654321");
	await page.getByTestId("btn-save-telegram").click();

	await page.waitForFunction(() => {
		const alert = document.querySelector('[data-testid="settings-view"] [role="alert"]');
		return Boolean(alert?.textContent?.includes("已保存 Telegram 设置"));
	});

	// Capture screenshot of Telegram Settings UI for visual inspection.
	if (process.env.MB_E2E_SCREENSHOT_PATH) {
		await page.screenshot({ path: process.env.MB_E2E_SCREENSHOT_PATH });
	}

	// Verify persisted desktop-config.json contains env var name & allowlist, NEVER the raw secret token.
	const cfgPath = path.join(userDataDir, "desktop-config.json");
	const rawCfg = fs.readFileSync(cfgPath, "utf8");
	assert.ok(!rawCfg.includes(TEST_SECRET_TOKEN), "Raw Telegram token must NEVER be persisted to desktop-config.json");
	const parsedCfg = JSON.parse(rawCfg);
	assert.equal(parsedCfg.telegram.enabled, true);
	assert.equal(parsedCfg.telegram.tokenEnv, TEST_ENV_NAME);
	assert.deepEqual(parsedCfg.telegram.allowedChatIds, ["123456789", "-100987654321"]);

	// Verify env var detection badge updates to "已检测到环境变量".
	const envBadgeText = await page.getByTestId("telegram-env-badge").textContent();
	assert.ok(envBadgeText?.includes("已检测到环境变量"), `Expected env detected badge, got: ${envBadgeText}`);

	console.log("ELECTRON_TELEGRAM_UI_E2E_OK");
} finally {
	await electronApp?.close().catch(() => {});
	await new Promise((resolve) => mockTgServer.close(resolve));
	fs.rmSync(userDataDir, { recursive: true, force: true });
}
