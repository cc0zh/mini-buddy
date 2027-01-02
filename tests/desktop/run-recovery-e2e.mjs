/**
 * Real Electron GUI regression test for M9-reproduced mid-notice interrupted run recovery.
 *
 * Covers:
 * 1. Timing A (approve first while notice queued -> follow-up queued -> stop button must NOT target
 *    trailing user:queued -> click "跳过并继续" -> completion report + follow-up reply both visible).
 *    When `RECOVERY_PREFIX_DB` points to a real pre-fix stuck SQLite fixture, Scenario 1 opens that
 *    authentic unmodified DB directly (zero manual row edits).
 * 2. Timing B (fresh Electron mid-notice full quit -> reopen same DB -> click "继续处理" BEFORE
 *    approving -> approve -> disk file written once + completion reply visible).
 * 3. Stale/wrong-session/non-interrupted IPC rejections from renderer.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const SHOT_DIR = process.env.RECOVERY_SHOT_DIR || path.join(os.tmpdir(), "mini-buddy-m8-recovery-shots-9fc185b1");
const PREFIX_STUCK_DB = process.env.RECOVERY_PREFIX_DB || "";
fs.mkdirSync(SHOT_DIR, { recursive: true });

function makeTmp(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSse(res, events) {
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
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { id: mid, type: "message", role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_item.done", output_index: 0, item: outItem },
		{
			type: "response.completed",
			response: {
				id,
				object: "response",
				status: "completed",
				output: [outItem],
				usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
			},
		},
	];
}

function toolEv(name, argsObj) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const callId = `call_${Math.random().toString(16).slice(2, 10)}`;
	const argsStr = JSON.stringify(argsObj);
	const item = {
		id: `fc_${callId}`,
		type: "function_call",
		call_id: callId,
		name,
		arguments: argsStr,
		status: "completed",
	};
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
		{ type: "response.function_call_arguments.delta", output_index: 0, delta: argsStr },
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				id,
				object: "response",
				status: "completed",
				output: [item],
				usage: { input_tokens: 8, output_tokens: 6, total_tokens: 14 },
			},
		},
	];
}

async function startGateway(targetFile, content) {
	let holdWaitingNotice = false;
	let heldResolve;
	const heldPromise = new Promise((r) => {
		heldResolve = r;
	});
	const held = [];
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
			const toolNames = (body.tools ?? []).map((t) => t.name).filter(Boolean);
			const isSecretary = toolNames.includes("session_create");

			if (isSecretary) {
				if (holdWaitingNotice && lastText.includes("CHILD_SESSION_UPDATE") && lastText.includes("waiting_approval")) {
					held.push(res);
					res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
					res.flushHeaders();
					heldResolve();
					return;
				}
				if (last?.type === "function_call_output") {
					writeSse(res, textEv("已为你安排后台助手整理材料。"));
					return;
				}
				if (lastText.includes("CHILD_SESSION_UPDATE") && lastText.includes("completed")) {
					writeSse(res, textEv(`后台已完成整理并写入 ${targetFile}，请核对上方成果。`));
					return;
				}
				if (lastText.includes("CHILD_SESSION_UPDATE") && lastText.includes("waiting_approval")) {
					writeSse(res, textEv(`后台助手正在等待你确认写入 ${targetFile}。`));
					return;
				}
				if (lastText.includes("整理") || lastText.includes("核对")) {
					writeSse(res, toolEv("session_create", { title: "项目简报整理", task: `生成 ${targetFile}` }));
					return;
				}
				writeSse(res, textEv(`已收到你的追问：${targetFile} 已落盘，可以继续修改。`));
				return;
			}

			if (last?.type === "function_call_output" && lastText.includes("created")) {
				writeSse(res, textEv(`已创建 ${targetFile}。`));
				return;
			}
			writeSse(res, toolEv("file_write", { path: targetFile, content }));
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	return {
		baseUrl: `http://127.0.0.1:${addr.port}/v1`,
		setHoldWaitingNotice: (v) => {
			holdWaitingNotice = v;
		},
		waitHeld: () => heldPromise,
		destroyHeld: () => {
			for (const r of held.splice(0)) {
				try {
					r.destroy();
				} catch {}
			}
		},
		close: () =>
			new Promise((r) => {
				server.closeAllConnections();
				server.close(() => r());
			}),
	};
}

function writeDesktopConfig(ud, baseUrl, readDir, writeDir) {
	fs.writeFileSync(
		path.join(ud, "desktop-config.json"),
		JSON.stringify(
			{
				baseUrl,
				modelId: "recovery-gui-model",
				api: "openai-responses",
				authMode: "keyless",
				apiKeyEnv: "OPENAI_API_KEY",
				readDirs: [readDir],
				writeDirs: [writeDir],
				theme: "light",
				memoryEnabled: false,
			},
			null,
			2,
		),
		"utf8",
	);
}

async function launchApp(userDataDir, mainEntry) {
	const app = await electron.launch({
		args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), mainEntry, `--user-data-dir=${userDataDir}`],
		env: { ...process.env, MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" },
	});
	const win = await app.firstWindow();
	await win.setViewportSize({ width: 1220, height: 780 });
	await win.waitForSelector('[data-testid="nav-chat"]', { timeout: 10_000 }).catch(async (err) => {
		await app.close().catch(() => {});
		throw err;
	});
	return { app, win };
}

async function quitRealApp(app) {
	await app.evaluate(() => globalThis.__mbE2E.quitApp());
	await Promise.race([
		new Promise((r) => app.process().once("exit", r)),
		new Promise((r) => setTimeout(r, 8_000)),
	]);
}

async function run() {
	const mainEntry = path.resolve("dist/desktop/main.mjs");
	const cleanupDirs = [];
	try {
		// ── Scenario 1: Timing A (uses authentic pre-fix stuck DB when RECOVERY_PREFIX_DB is supplied) ──
		const ud1 = makeTmp("mb-rec-e2e1-ud-");
		const read1 = makeTmp("mb-rec-e2e1-read-");
		const write1 = makeTmp("mb-rec-e2e1-write-");
		cleanupDirs.push(ud1, read1, write1);

		const gw1 = await startGateway("summary.md", "# ALPHA-9 简报\n\n- 交付日期：2026-12-30\n");
		writeDesktopConfig(ud1, gw1.baseUrl, read1, write1);

		let usedPrefixFixture = false;
		if (PREFIX_STUCK_DB && fs.existsSync(PREFIX_STUCK_DB)) {
			fs.copyFileSync(PREFIX_STUCK_DB, path.join(ud1, "mini-buddy.sqlite"));
			usedPrefixFixture = true;
		} else {
			gw1.setHoldWaitingNotice(true);
			const seed = await launchApp(ud1, mainEntry);
			try {
				await seed.win.locator('[data-testid="composer-input"]').fill("请帮我整理项目简报");
				await seed.win.locator('[data-testid="composer-input"]').press("Enter");
				await gw1.waitHeld();
				await seed.win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 10_000 });
				await quitRealApp(seed.app);
				gw1.destroyHeld();
			} catch (e) {
				await quitRealApp(seed.app).catch(() => {});
				await gw1.close();
				throw e;
			}
			gw1.setHoldWaitingNotice(false);
		}

		const { app: app1, win: win1 } = await launchApp(ud1, mainEntry);
		try {
			await win1.waitForSelector('[data-testid="interrupted-banner"]', { timeout: 10_000 });
			await win1.waitForSelector('[data-testid^="approval-card-"]', { timeout: 10_000 });

			const bannerText1 = await win1.locator('[data-testid="interrupted-banner"]').innerText();
			assert.ok(bannerText1.includes("已中断"), `Unexpected banner text: ${bannerText1}`);
			assert.ok(!bannerText1.includes("CHILD_SESSION_UPDATE"), "Raw internal event leaked into recovery banner");
			const bodyText1 = await win1.locator("body").innerText();
			assert.ok(!bodyText1.includes("CHILD_SESSION_UPDATE"), "Raw internal event leaked into UI");
			assert.ok(bodyText1.includes("中断"), "Topbar must display interrupted status");
			assert.equal(await win1.locator('[data-testid="btn-stop-secretary"]').count(), 0, "Stop button must NOT appear for interrupted blocker");

			await win1.screenshot({ path: path.join(SHOT_DIR, "01-old-db-reopen-blocker-and-approval.png") });

			// Approve file_write BEFORE clearing the interrupted blocker (Timing A)
			await win1.locator('[data-testid^="approval-card-"] button:has-text("允许本次")').click();
			const startWaitFile = Date.now();
			while (!fs.existsSync(path.join(write1, "summary.md")) && Date.now() - startWaitFile < 10_000) {
				await new Promise((r) => setTimeout(r, 30));
			}
			assert.ok(fs.existsSync(path.join(write1, "summary.md")), "summary.md must be written after approval");
			// Wait for the Worker completion notice to queue behind the interrupted blocker
			await win1.waitForFunction(
				() => document.querySelector('[data-testid="interrupted-banner"]')?.textContent?.includes("后续还有 1 条"),
				{ timeout: 10_000 },
			);

			// Send follow-up user message while blocker is still at queue head
			await win1.locator('[data-testid="composer-input"]').fill("请确认报告已经生成并给出一句话总结");
			await win1.locator('[data-testid="composer-input"]').press("Enter");
			await win1.waitForFunction(() => document.body.innerText.includes("排队中"), null, { timeout: 10_000 });

			const bannerText2 = await win1.locator('[data-testid="interrupted-banner"]').innerText();
			assert.ok(bannerText2.includes("后续还有 2 条"), `Expected 2 queued items behind blocker, got: ${bannerText2}`);
			assert.equal(
				await win1.locator('[data-testid="btn-stop-secretary"]').count(),
				0,
				"Stop button must NEVER target trailing user:queued follow-up!",
			);

			await win1.screenshot({ path: path.join(SHOT_DIR, "02-approved-queued-recovery-banner.png") });

			// Negative IPC checks from renderer
			const neg = await win1.evaluate(async () => {
				const snap = await window.miniBuddy.getSnapshot();
				const blockerId = snap.secretary.blockingRun?.runId ?? "";
				const wrongSess = await window.miniBuddy.skipInterruptedRun("wrong-session", blockerId);
				const nonInterrupted = await window.miniBuddy.skipInterruptedRun(snap.secretary.sessionId, "nonexistent-run");
				return { wrongSess, nonInterrupted, blockerId, sessionId: snap.secretary.sessionId };
			});
			assert.equal(neg.wrongSess.ok, false);
			assert.equal(neg.nonInterrupted.ok, false);

			// Click "跳过并继续"
			await win1.getByRole("button", { name: "跳过并继续" }).click();
			await win1.waitForFunction(
				() =>
					!document.querySelector('[data-testid="interrupted-banner"]') &&
					document.body.innerText.includes("后台已完成整理并写入 summary.md") &&
					document.body.innerText.includes("已收到你的追问"),
				{ timeout: 12_000 },
			);

			// Stale duplicate skip/resume must return ok:false
			const stale = await win1.evaluate(
				async ({ sid, rid }) => ({
					skip: await window.miniBuddy.skipInterruptedRun(sid, rid),
					resume: await window.miniBuddy.resumeInterruptedRun(sid, rid),
				}),
				{ sid: neg.sessionId, rid: neg.blockerId },
			);
			assert.equal(stale.skip.ok, false);
			assert.equal(stale.resume.ok, false);

			await win1.screenshot({ path: path.join(SHOT_DIR, "03-recovered-followup-replied.png") });
		} finally {
			await quitRealApp(app1).catch(() => {});
			await gw1.close();
		}

		// ── Scenario 2: Fresh real Electron quit mid-notice -> reopen -> "继续处理" BEFORE approve (Timing B) ──
		const ud2 = makeTmp("mb-rec-e2e2-ud-");
		const read2 = makeTmp("mb-rec-e2e2-read-");
		const write2 = makeTmp("mb-rec-e2e2-write-");
		cleanupDirs.push(ud2, read2, write2);
		const target2 = "项目风险核对.md";
		const gw2 = await startGateway(target2, "# 项目风险核对\n\n- 关键风险：无\n- 复核状态：通过\n");
		gw2.setHoldWaitingNotice(true);
		writeDesktopConfig(ud2, gw2.baseUrl, read2, write2);

		const run2a = await launchApp(ud2, mainEntry);
		try {
			await run2a.win.locator('[data-testid="composer-input"]').fill("帮我核对项目风险并保存文件");
			await run2a.win.locator('[data-testid="composer-input"]').press("Enter");
			await gw2.waitHeld();
			await run2a.win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 10_000 });
			await quitRealApp(run2a.app);
			gw2.destroyHeld();
			assert.deepEqual(fs.readdirSync(write2), [], "Must not write before reopen approval");
		} catch (e) {
			await quitRealApp(run2a.app).catch(() => {});
			await gw2.close();
			throw e;
		}

		gw2.setHoldWaitingNotice(false);
		const run2b = await launchApp(ud2, mainEntry);
		try {
			await run2b.win.waitForSelector('[data-testid="interrupted-banner"]', { timeout: 10_000 });
			await run2b.win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 10_000 });

			// Clear blocker FIRST via "继续处理"
			await run2b.win.getByRole("button", { name: "继续执行" }).click();
			await run2b.win.waitForFunction(
				() => !document.querySelector('[data-testid="interrupted-banner"]'),
				{ timeout: 10_000 },
			);
			assert.deepEqual(fs.readdirSync(write2), [], "Resuming notice must NOT auto-approve file_write");

			// Approve pending card and verify disk write + completion reply
			await run2b.win.locator('[data-testid^="approval-card-"] button:has-text("允许本次")').click();
			await run2b.win.waitForFunction(
				(f) => document.body.innerText.includes(`后台已完成整理并写入 ${f}`),
				target2,
				{ timeout: 12_000 },
			);
			assert.ok(fs.existsSync(path.join(write2, target2)), `${target2} must exist on disk`);
		} finally {
			await quitRealApp(run2b.app).catch(() => {});
			await gw2.close();
		}

		console.log(`RECOVERY_E2E_PASSED (prefixFixture=${usedPrefixFixture})`);
		console.log(`SHOTS=${SHOT_DIR}`);
	} finally {
		for (const d of cleanupDirs) {
			fs.rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
		}
	}
}

await run();
