import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { openRuntime } from "../../src/runtime/index.ts";
import { RuntimeStore } from "../../src/runtime/store.ts";

const SHOT_DIR = process.env.HISTORY_SHOT_DIR || path.join(os.tmpdir(), "mini-buddy-ui-7eb088e-v5");
fs.mkdirSync(SHOT_DIR, { recursive: true });

function makeTmp(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function seedHistory(dbPath, writeDir) {
	const { runtime } = openRuntime({
		dbPath,
		defaultModel: {
			id: "m",
			name: "m",
			api: "openai-responses",
			provider: "t",
			baseUrl: "http://127.0.0.1:1/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 1024,
		},
	});
	const store = new RuntimeStore(dbPath, runtime.getRedactor());
	try {
		const sec = runtime.createSession({ id: "secretary-main", role: "secretary", systemPrompt: "s" });
		const run = runtime.submit(sec.id, "历史消息 #0", { inputKind: "user" });
		const baseTime = Date.now() - 600_000;
		for (let i = 0; i < 174; i++) {
			store.appendMessage(
				sec.id,
				{ role: "user", content: `历史消息 #${i}（填充滚动高度用于锚点验证）`, timestamp: baseTime + i * 1000 },
				run.runId,
				"user",
			);
		}
		const wrk = runtime.createSession({
			id: "wrk-anchor",
			role: "worker",
			parentSessionId: sec.id,
			title: "待审批锚点任务",
			systemPrompt: "w",
		});
		const wrkRun = runtime.submit(wrk.id, "seed write", { inputKind: "user" });
		const wrkRow = store.getRun(wrk.id, wrkRun.runId);
		store.createPendingRequest({
			id: "ask_anchor",
			sessionId: wrk.id,
			runId: wrkRun.runId,
			epoch: wrkRow.epoch,
			kind: "approval",
			prompt: `Approve CREATE-ONLY file_write (refuses overwrite):\nTarget: ${path.join(writeDir, "anchor.md")} (12 bytes)\n--- preview ---\n# Anchor`,
			toolCallId: "tc_anchor",
			toolName: "file_write",
			argsSummary: { path: path.join(writeDir, "anchor.md") },
		});
	} finally {
		store.close();
		await runtime.close();
	}
}

async function run() {
	const ud = makeTmp("mb-anchor-ud-");
	const wd = makeTmp("mb-anchor-wd-");
	const server = http.createServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
		res.end();
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const addr = server.address();
	const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
	fs.writeFileSync(
		path.join(ud, "desktop-config.json"),
		JSON.stringify({
			baseUrl,
			modelId: "local-anchor",
			api: "openai-responses",
			authMode: "keyless",
			apiKeyEnv: "OPENAI_API_KEY",
			readDirs: [wd],
			writeDirs: [wd],
			theme: "light",
			memoryEnabled: true,
		}),
		"utf8",
	);
	await seedHistory(path.join(ud, "mini-buddy.sqlite"), wd);

	let app;
	try {
		app = await electron.launch({
			args: [
				...(process.platform === "linux" ? ["--no-sandbox"] : []),
				path.resolve("dist/desktop/main.mjs"),
				`--user-data-dir=${ud}`,
			],
			env: { ...process.env, MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" },
		});
		const win = await app.firstWindow();
		await win.setViewportSize({ width: 1260, height: 800 });
		await win.waitForSelector('[data-testid="btn-load-older"]', { timeout: 10_000 });

		// Scroll to top where older button and first visible message (#15) sit
		await win.evaluate(() => {
			const sc = document.querySelector(".k-chat-scroll");
			if (sc) sc.scrollTop = 0;
		});
		await win.waitForTimeout(200);

		const before = await win.evaluate(() => {
			const sc = document.querySelector(".k-chat-scroll");
			const scRect = sc.getBoundingClientRect();
			const msg = Array.from(sc.querySelectorAll("[data-message-id]")).find(
				(el) => el.getBoundingClientRect().top > scRect.top + 40,
			);
			const mRect = msg?.getBoundingClientRect();
			return {
				scrollHeight: sc.scrollHeight,
				scrollTop: sc.scrollTop,
				mid: msg?.getAttribute("data-message-id") ?? "",
				label: (msg?.textContent ?? "").slice(0, 20),
				offset: mRect ? mRect.top - scRect.top : null,
				hasPending: Boolean(sc.querySelector('[data-testid="approval-card-ask_anchor"]')),
			};
		});
		assert.ok(before.mid && before.offset !== null, "Expected visible anchor message before loadOlder");
		assert.equal(before.hasPending, true, "Pending approval must stay visible before loadOlder");

		// Click "查看更早的 N 条记录"
		await win.getByTestId("btn-load-older").click();
		await win.waitForFunction(() => !document.querySelector('[data-testid="btn-load-older"]'), null, { timeout: 5_000 });
		await win.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

		const after = await win.evaluate((mid) => {
			const sc = document.querySelector(".k-chat-scroll");
			const scRect = sc.getBoundingClientRect();
			const msg = sc.querySelector(`[data-message-id="${mid}"]`);
			const mRect = msg?.getBoundingClientRect();
			return {
				scrollHeight: sc.scrollHeight,
				scrollTop: sc.scrollTop,
				offset: mRect ? mRect.top - scRect.top : null,
				hasZero: Boolean(sc.textContent?.includes("历史消息 #0（")),
				hasPending: Boolean(sc.querySelector('[data-testid="approval-card-ask_anchor"]')),
			};
		}, before.mid);

		assert.equal(after.hasZero, true, "Earliest message #0 must now be loaded");
		assert.equal(after.hasPending, true, "Pending approval card must still exist after loading older history");
		assert.ok(after.scrollHeight > before.scrollHeight, `Expected scrollHeight to grow: ${before.scrollHeight} -> ${after.scrollHeight}`);
		assert.ok(after.scrollTop > 0, `scrollTop must advance after loading older messages, got ${after.scrollTop}`);
		const drift = Math.abs(after.offset - before.offset);
		assert.ok(drift <= 20, `Anchor message #15 drifted ${drift}px (before=${before.offset}, after=${after.offset})`);
		await win.screenshot({ path: path.join(SHOT_DIR, "03-history-anchor-after-load.png") });
		console.log("HISTORY_ANCHOR_OK", { before, after, drift });

		await app.evaluate(() => globalThis.__mbE2E.quitApp());
		await app.close().catch(() => {});
		app = undefined;
	} finally {
		if (app) await app.close().catch(() => {});
		await new Promise((r) => server.close(r));
		fs.rmSync(ud, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
		fs.rmSync(wd, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
	}
}

run().catch((err) => {
	console.error("HISTORY_ANCHOR_E2E_FAILED:", err);
	process.exitCode = 1;
});
