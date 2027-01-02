import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-ghost-e2e-data-"));
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-ghost-e2e-work-"));
const screenshotDir = process.env.MB_E2E_SCREENSHOT_DIR?.trim() || "";

if (screenshotDir) {
	fs.mkdirSync(screenshotDir, { recursive: true });
}

// Seed authorized workspace files for Tier-1 `@` path completion
fs.mkdirSync(path.join(workDir, "docs"), { recursive: true });
fs.writeFileSync(path.join(workDir, "docs", "quarterly-review.md"), "# Q4 Review\nSummary of milestones.\n", "utf8");
fs.writeFileSync(path.join(workDir, "README.md"), "# Project Workspace\n", "utf8");

function writeSseResponses(res, events) {
	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
	let i = 0;
	const pump = () => {
		if (i >= events.length) {
			res.end();
			return;
		}
		const item = events[i++];
		res.write(`event: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`);
		if (item.delayMs) setTimeout(pump, item.delayMs);
		else setImmediate(pump);
	};
	pump();
}

function buildTextResponse(text) {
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
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { id: mid, type: "message", role: "assistant", status: "in_progress", content: [] },
		},
		{
			type: "response.content_part.added",
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text, delayMs: 10 },
		{
			type: "response.content_part.done",
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text, annotations: [] },
		},
		{ type: "response.output_item.done", output_index: 0, item: outItem },
		{
			type: "response.completed",
			response: {
				id,
				object: "response",
				status: "completed",
				output: [outItem],
				usage: { input_tokens: 120, output_tokens: 24, total_tokens: 144 },
			},
		},
	];
}

const ghostRequests = [];

async function startMockLlmServer() {
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			let body = {};
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				// ignore
			}
			const allBody = JSON.stringify(body);
			const isGhost = allBody.includes("ghost-text autocomplete");
			if (isGhost) {
				ghostRequests.push({
					tools: body.tools,
					max_output_tokens: body.max_output_tokens,
					max_tokens: body.max_tokens,
				});
				writeSseResponses(res, buildTextResponse("并重点标出下周需要确认的风险事项。"));
				return;
			}
			writeSseResponses(res, buildTextResponse("好的，已收到你的要求，我会先核对相关记录并整理结论。"));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	return { server, baseUrl: `http://127.0.0.1:${addr.port}/v1` };
}

let mockServer;
let electronApp;

try {
	const mock = await startMockLlmServer();
	mockServer = mock.server;

	fs.writeFileSync(
		path.join(userDataDir, "desktop-config.json"),
		JSON.stringify(
			{
				baseUrl: mock.baseUrl,
				modelId: "gpt-4.1-mini",
				authMode: "keyless",
				theme: "light",
				readDirs: [workDir],
				writeDirs: [],
				fileWatcherEnabled: false,
				composerGhostTextEnabled: true,
			},
			null,
			2,
		),
	);

	electronApp = await electron.launch({
		args: [path.resolve("dist/desktop/main.mjs"), `--user-data-dir=${userDataDir}`],
		env: {
			...process.env,
			MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1",
		},
	});

	const page = await electronApp.firstWindow();
	await page.setViewportSize({ width: 1260, height: 800 });
	const composer = page.getByTestId("composer-input");
	await composer.waitFor({ state: "visible", timeout: 15_000 });

	// 1. Send one initial message so session history has a recent user prompt for Tier-1 history completion
	await composer.click();
	await composer.fill("请帮我整理本周产品评审纪要并列出待办");
	await page.keyboard.press("Enter");
	await page.getByText("好的，已收到你的要求").waitFor({ state: "visible", timeout: 15_000 });

	// 2. Tier-1 `@` workspace file path completion + Tab accept
	await composer.click();
	await composer.fill("请查看 @docs/quart");
	const ghostSuffix = page.getByTestId("composer-ghost-suffix");
	await ghostSuffix.waitFor({ state: "visible", timeout: 5_000 });
	assert.equal(await ghostSuffix.textContent(), "erly-review.md");
	assert.equal(await page.getByTestId("composer-ghost-hint").isVisible(), true);

	await page.keyboard.press("Tab");
	assert.equal(await composer.inputValue(), "请查看 @docs/quarterly-review.md");
	assert.equal(await ghostSuffix.count(), 0, "Ghost suffix must clear after Tab accept");

	// 3. Tier-1 recent user prompt prefix completion + Escape dismiss
	await composer.fill("请帮我整理本周");
	await ghostSuffix.waitFor({ state: "visible", timeout: 5_000 });
	assert.equal(await ghostSuffix.textContent(), "产品评审纪要并列出待办");

	await page.keyboard.press("Escape");
	assert.equal(await ghostSuffix.count(), 0, "Ghost suffix must dismiss on Escape");
	assert.equal(await composer.inputValue(), "请帮我整理本周", "Draft text must remain intact after Escape");

	// 4. Normal Tab focus navigation when NO ghost-text suggestion is active
	await composer.fill("");
	await composer.focus();
	await page.keyboard.press("Tab");
	const focusedAfterTab = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? "");
	assert.notEqual(focusedAfterTab, "composer-input", "Standard Tab focus navigation must work when idle");

	// 5. Tier-2 AI inline continuation (debounced, pure text-only with ZERO tools) + Light & Dark screenshots
	const beforeGhostCount = ghostRequests.length;
	await composer.click();
	await composer.fill("请帮我起草一份发布前核对清单，");
	await ghostSuffix.waitFor({ state: "visible", timeout: 5_000 });
	assert.equal(await ghostSuffix.textContent(), "并重点标出下周需要确认的风险事项。");
	assert.ok(ghostRequests.length > beforeGhostCount, "Expected AI ghost-text completion request");
	const latestReq = ghostRequests[ghostRequests.length - 1];
	assert.equal(latestReq.tools, undefined, "AI inline ghost-text request MUST have ZERO tools attached");
	assert.ok(
		(latestReq.max_output_tokens ?? latestReq.max_tokens ?? 999) <= 64,
		"AI inline ghost-text request must keep max output tokens small (<= 64)",
	);

	if (screenshotDir) {
		await page.screenshot({ path: path.join(screenshotDir, "ghost-autocomplete-light.png") });
	}

	// Switch to Dark theme to capture Dark screenshot with active ghost-text overlay
	await page.evaluate(() => window.miniBuddy.setTheme("dark"));
	await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark", { timeout: 5_000 });
	await composer.click();
	await composer.fill("请帮我起草一份发布前核对清单，");
	await ghostSuffix.waitFor({ state: "visible", timeout: 5_000 });

	if (screenshotDir) {
		await page.screenshot({ path: path.join(screenshotDir, "ghost-autocomplete-dark.png") });
	}

	// Accept AI suggestion with Tab
	await page.keyboard.press("Tab");
	assert.equal(await composer.inputValue(), "请帮我起草一份发布前核对清单，并重点标出下周需要确认的风险事项。");

	// 6. Settings toggle disables AI inline ghost-text completion and persists
	await page.keyboard.press("Control+,");
	await page.getByTestId("settings-view").waitFor({ state: "visible", timeout: 5_000 });
	const toggleWrap = page.getByTestId("toggle-composer-ghost-text");
	await toggleWrap.waitFor({ state: "visible", timeout: 5_000 });
	const switchBtn = toggleWrap.locator("button[role='switch']");
	assert.equal(await switchBtn.getAttribute("aria-checked"), "true");
	await switchBtn.click();
	await page.waitForFunction(
		() =>
			document
				.querySelector('[data-testid="toggle-composer-ghost-text"] button[role="switch"]')
				?.getAttribute("aria-checked") === "false",
		{ timeout: 5_000 },
	);
	await page.getByTestId("settings-close-btn").click();
	await page.getByTestId("settings-view").waitFor({ state: "hidden", timeout: 5_000 });

	const countAfterDisable = ghostRequests.length;
	await composer.click();
	await composer.fill("这是一段关闭开关后的测试输入前缀");
	await page.waitForTimeout(850);
	assert.equal(ghostRequests.length, countAfterDisable, "AI ghost-text must not fire when disabled in Settings");
	assert.equal(await ghostSuffix.count(), 0);

	// Verify persisted config on disk
	const savedCfg = JSON.parse(fs.readFileSync(path.join(userDataDir, "desktop-config.json"), "utf8"));
	assert.equal(savedCfg.composerGhostTextEnabled, false, "Settings toggle must persist to desktop-config.json");

	console.log("PASS: ghost-autocomplete desktop E2E verified");
} finally {
	if (electronApp) await electronApp.close().catch(() => {});
	if (mockServer) await new Promise((r) => mockServer.close(r));
	fs.rmSync(userDataDir, { recursive: true, force: true });
	fs.rmSync(workDir, { recursive: true, force: true });
}
