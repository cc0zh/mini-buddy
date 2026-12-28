import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { _electron as electron } from "playwright-core";

const SHOT_DIR = "C:\\tmp\\mini-buddy-m8-shots-9fc185b1";
fs.mkdirSync(SHOT_DIR, { recursive: true });

function makeTmp(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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
		if (item.delayMs) {
			setTimeout(pump, item.delayMs);
		} else {
			setImmediate(pump);
		}
	};
	pump();
}

function buildTextResponse(text, opts = {}) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const mid = `msg_${id}`;
	const midPoint = Math.max(1, Math.floor(text.length / 2));
	const p1 = text.slice(0, midPoint);
	const p2 = text.slice(midPoint);
	const outItem = { id: mid, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { id: mid, type: "message", role: "assistant", status: "in_progress", content: [] } },
		{ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: p1, delayMs: opts.deltaDelayMs ?? 120 },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: p2, delayMs: 40 },
		{ type: "response.content_part.done", output_index: 0, content_index: 0, part: { type: "output_text", text, annotations: [] } },
		{ type: "response.output_item.done", output_index: 0, item: outItem },
		{
			type: "response.completed",
			response: {
				id,
				object: "response",
				status: "completed",
				output: [outItem],
				usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
			},
		},
	];
}

function buildToolCallResponse(name, argsObj, callId = `call_${Math.random().toString(16).slice(2, 10)}`) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const argsStr = JSON.stringify(argsObj);
	const item = { id: `fc_${callId}`, type: "function_call", call_id: callId, name, arguments: argsStr, status: "completed" };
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
				usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
			},
		},
	];
}

async function startMockGateway(readDir, writeDir) {
	const state = {
		secCalls: 0,
		workerCalls: 0,
		workerSessionNotes: [],
		sawFollowUp: false,
		lastPatchVersion: undefined,
	};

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
			const inputItems = Array.isArray(body.input) ? body.input : [];
			const lastItem = inputItems[inputItems.length - 1];
			const lastText = JSON.stringify(lastItem ?? "");
			const inputText = JSON.stringify(inputItems);
			const toolNames = (body.tools ?? []).map((t) => t.name ?? t.function?.name).filter(Boolean);
			const isSecretary = toolNames.includes("session_create");
			const isWorker = toolNames.includes("file_write") || toolNames.includes("file_read");

			// Detect real Worker follow-up message
			if (isWorker && inputItems.some((it) => it?.role === "user" && JSON.stringify(it).includes("补充一个行动项"))) {
				state.sawFollowUp = true;
				if (lastText.includes("[file_patch] updated")) {
					writeSseResponses(res, buildTextResponse("已按要求补充行动项并更新 `summary.md`。"));
					return;
				}
				if (state.lastPatchVersion) {
					writeSseResponses(
						res,
						buildToolCallResponse("file_patch", {
							path: "summary.md",
							expectedVersion: state.lastPatchVersion,
							patch: "*** Begin Patch\n*** Update File: summary.md\n@@\n - 完成 Q4 调研汇总\n+- 补充：周五前同步评审结论\n*** End Patch",
						}),
					);
					return;
				}
				writeSseResponses(res, buildTextResponse("已完成原 Worker 续改。"));
				return;
			}

			if (isSecretary) {
				state.secCalls++;
				// Handle system notice review after worker finishes
				if (lastItem?.role === "user" && lastText.includes("CHILD_SESSION_UPDATE")) {
					if (lastText.includes("waiting_approval")) {
						writeSseResponses(res, buildTextResponse("后台正在等待你确认文件变更，请在上方审批卡中决定是否允许本次操作。"));
						return;
					}
					if (lastText.includes("run.completed")) {
						writeSseResponses(res, buildTextResponse("后台已完成周报整理并写入 `summary.md`，你可以在右侧面板查看内容或继续让我调整。"));
						return;
					}
					writeSseResponses(res, buildTextResponse("已收到后台状态更新。"));
					return;
				}
				// Concurrent chat while worker is waiting
				if (lastItem?.role === "user" && lastText.includes("同时确认一下进度")) {
					writeSseResponses(res, buildTextResponse("后台任务仍在等待你的审批决定，我可以正常继续跟你沟通。密钥示例 [REDACTED]。"));
					return;
				}
				// Initial task: delegate immediately
				if (lastItem?.role === "user" && lastText.includes("整理 Q4 会议纪要")) {
					writeSseResponses(
						res,
						buildToolCallResponse("session_create", {
							title: "整理 Q4 会议纪要与周报摘要",
							task: "读取只读目录 notes.txt，在可写目录生成 summary.md 汇总文档。",
							acceptance: "生成结构清晰的 Markdown 总结，并保留行动项。",
						}),
					);
					return;
				}
				if (lastItem?.type === "function_call_output" && lastText.includes("已受理并入队")) {
					writeSseResponses(res, buildTextResponse("好的，已交给后台整理资料并生成摘要，过程中你可以随时继续和我聊。Token sk-SPLITTEST9876543210ABC。"));
					return;
				}
				if (lastItem?.role === "user" && lastText.includes("问我个问题")) {
					writeSseResponses(
						res,
						buildToolCallResponse("ask_user", {
							question: "本次周报摘要希望采用哪种风格？",
							options: ["精简要点（推荐）", "完整时间线", "面向管理层一页纸"],
						}),
					);
					return;
				}
				if (lastText.includes("精简要点")) {
					writeSseResponses(res, buildTextResponse("收到，已按「精简要点」风格继续跟进。"));
					return;
				}
				writeSseResponses(res, buildTextResponse("你好，已收到你的消息。"));
				return;
			}

			if (isWorker) {
				state.workerCalls++;
				if (lastText.includes("APPROVAL_DENIED")) {
					writeSseResponses(res, buildTextResponse("已收到你的拒绝，未写入目标文件。"));
					return;
				}
				if (lastText.includes("[file_patch] updated")) {
					writeSseResponses(res, buildTextResponse("已按要求补充行动项并更新 `summary.md`。"));
					return;
				}
				if (lastText.includes("[file_write] created")) {
					const m = /version=([0-9a-f]{16,64})/.exec(lastText);
					if (m) state.lastPatchVersion = m[1];
					writeSseResponses(
						res,
						buildTextResponse("# Q4 周报汇总\n\n已根据 `notes.txt` 生成 `summary.md`，包含核心结论与行动项。"),
					);
					return;
				}
				if (lastText.includes("Q4 会议记录")) {
					writeSseResponses(
						res,
						buildToolCallResponse("file_write", {
							path: "summary.md",
							content: "# Q4 周报汇总\n\n## 核心结论\n- 已完成核心模块整理\n\n## 行动项\n- 完成 Q4 调研汇总\n",
						}),
					);
					return;
				}
				writeSseResponses(res, buildToolCallResponse("file_read", { path: "notes.txt" }));
				return;
			}

			writeSseResponses(res, buildTextResponse("fallback ok"));
		});
	});

	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	return {
		baseUrl: `http://127.0.0.1:${addr.port}/v1`,
		state,
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

async function run() {
	const userDataDir = makeTmp("mb-e2e-ud-");
	const readDir = makeTmp("mb-e2e-read-");
	const writeDir = makeTmp("mb-e2e-write-");
	fs.writeFileSync(path.join(readDir, "notes.txt"), "Q4 会议记录：核心模块已完成，需整理周报摘要。\n", "utf8");
	const gw = await startMockGateway(readDir, writeDir);
	const dbPath = path.join(userDataDir, "mini-buddy.sqlite");
	const lockPath = `${dbPath}.lock`;
	const mainEntry = path.resolve("dist/desktop/main.mjs");

	let app;
	try {
		app = await electron.launch({
			args: [mainEntry, `--user-data-dir=${userDataDir}`],
			env: { ...process.env, ELECTRON_DISABLE_SANDBOX: "0" },
		});
		const win = await app.firstWindow();
		await win.setViewportSize({ width: 1220, height: 780 });
		await win.waitForSelector(".empty-title");

		// 1. Capture empty state (light mode)
		await win.evaluate(() => {
			document.documentElement.dataset.theme = "light";
		});
		await win.waitForTimeout(150);
		await win.screenshot({ path: path.join(SHOT_DIR, "01-empty-light.png") });
		console.log("SHOT 01-empty-light.png saved");

		// 2. Configure loopback keyless + read/write dirs via real Settings UI
		await win.getByRole("button", { name: "设置模型与目录" }).click();
		await win.waitForSelector("#mb-base-url");
		await win.fill("#mb-base-url", gw.baseUrl);
		await win.fill("#mb-model", "mock-q4-model");
		await win.selectOption("#mb-theme", "light");
		// Use preload saveConfig directly only to bypass native OS folder picker dialog in headless test.
		await win.evaluate(
			async ({ baseUrl, readDir, writeDir }) => {
				const res = await window.miniBuddy.saveConfig({
					baseUrl,
					modelId: "mock-q4-model",
					api: "openai-responses",
					authMode: "keyless",
					readDirs: [readDir],
					writeDirs: [writeDir],
					theme: "light",
				});
				if (!res.ok) throw new Error(res.error);
			},
			{ baseUrl: gw.baseUrl, readDir, writeDir },
		);
		await win.getByRole("button", { name: "关闭设置" }).click();
		await win.waitForTimeout(200);

		// 3. Test IME composition safety & Ctrl+L focus
		await win.keyboard.press("Control+l");
		const composer = win.locator(".composer textarea");
		assert.equal(await composer.evaluate((el) => document.activeElement === el), true, "Ctrl+L should focus composer");
		await composer.fill("拼音候选测试");
		await composer.dispatchEvent("compositionstart");
		await composer.evaluate((el) => {
			el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }));
		});
		await win.waitForTimeout(120);
		assert.equal(await composer.inputValue(), "拼音候选测试", "IME Enter must NOT send message");
		await composer.fill("");

		// 4. Send real delegation task -> verify split-chunk secret redaction & approval card
		await composer.fill("请帮我整理 Q4 会议纪要并生成周报摘要");
		await win.getByRole("button", { name: "发送" }).click();
		await win.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });

		// Verify split-chunk secret never leaked in DOM
		const bodyTextBefore = await win.locator("body").innerText();
		assert.equal(bodyTextBefore.includes("SPLITTEST9876543210ABC"), false, "Secret must be redacted in UI");
		assert.equal(bodyTextBefore.includes("CHILD_SESSION_UPDATE"), false, "Internal notice must not leak");
		assert.equal(bodyTextBefore.includes("Always allow"), false, "No broad Always allow button");

		// Also verify file has NOT been written yet while approval is pending!
		assert.equal(fs.existsSync(path.join(writeDir, "summary.md")), false, "File must not exist before approval");

		// Ask a question too so BOTH question card and approval card can be inspected side-by-side in chat
		await composer.fill("同时确认一下进度");
		await win.getByRole("button", { name: "发送" }).click();
		await win.waitForTimeout(700);
		const concurrentText = await win.locator(".chat-column").innerText();
		assert.equal(concurrentText.includes("正常继续跟你沟通"), true, "Main chat must stay usable while Worker waits");

		// Capture 02-delegation-approval-light.png (showing active worker, concurrent chat, and approval card)
		await win.screenshot({ path: path.join(SHOT_DIR, "02-delegation-approval-light.png") });
		console.log("SHOT 02-delegation-approval-light.png saved");

		// 5. Approve file_write -> verify real file created on disk
		await win.getByRole("button", { name: "允许本次" }).click();
		await win.waitForTimeout(1_000);
		assert.equal(fs.existsSync(path.join(writeDir, "summary.md")), true, "summary.md must be created after approval");

		// 6. Open Right Preview Panel & send follow-up to ORIGINAL worker (triggers file_patch Diff!)
		await win.locator(".worker-card-btn").first().click();
		await win.waitForSelector(".side-panel");
		await win.waitForSelector(".artifact-preview-box");
		await win.waitForTimeout(300);
		await win.screenshot({ path: path.join(SHOT_DIR, "03-artifact-preview-light.png") });
		console.log("SHOT 03-artifact-preview-light.png saved");

		// Trigger follow-up modification on original Worker -> creates file_patch Diff approval card!
		const followUp = win.locator(".panel-followup textarea");
		await followUp.fill("请补充一个行动项：周五前同步评审结论");
		await win.getByRole("button", { name: "继续修改" }).click();
		await win.waitForSelector(".diff-box", { timeout: 15_000 });

		// Switch to Dark Mode and capture Diff approval + dark preview panel!
		await win.evaluate(async () => {
			await window.miniBuddy.setTheme("dark");
		});
		await win.waitForTimeout(250);
		await win.screenshot({ path: path.join(SHOT_DIR, "04-dark-mode.png") });
		console.log("SHOT 04-dark-mode.png saved");

		// Approve file_patch -> poll deterministically for real patched file on disk!
		await win.getByRole("button", { name: "允许本次" }).click();
		let patchedContent = "";
		for (let i = 0; i < 60; i++) {
			patchedContent = fs.readFileSync(path.join(writeDir, "summary.md"), "utf8");
			if (patchedContent.includes("周五前同步评审结论")) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.equal(patchedContent.includes("周五前同步评审结论"), true, "file_patch must update summary.md on disk");

		// 7. Test Narrow Window (860x640) back in light mode
		await win.evaluate(async () => {
			await window.miniBuddy.setTheme("light");
		});
		await win.getByRole("button", { name: "收起预览面板" }).click();
		await win.setViewportSize({ width: 860, height: 640 });
		await win.waitForTimeout(250);
		const composerRect = await win.locator(".composer").boundingBox();
		assert.ok(composerRect && composerRect.x >= 0 && composerRect.x + composerRect.width <= 862, "Composer must fit inside narrow window");
		await win.screenshot({ path: path.join(SHOT_DIR, "05-narrow-window.png") });
		console.log("SHOT 05-narrow-window.png saved");

		// 8. Close app and verify clean exit & lock file release
		await app.close();
		app = undefined;
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(fs.existsSync(lockPath), false, "Owner lock must be released on clean quit");

		// 9. Reopen app on same isolated userDataDir and verify persisted history reloads cleanly!
		app = await electron.launch({
			args: [mainEntry, `--user-data-dir=${userDataDir}`],
		});
		const win2 = await app.firstWindow();
		await win2.waitForSelector(".chat-column", { timeout: 10_000 });
		const reopenedText = await win2.locator(".chat-column").innerText();
		assert.equal(reopenedText.includes("整理 Q4 会议纪要"), true, "Persisted user prompt must survive reopen");
		assert.equal(reopenedText.includes("CHILD_SESSION_UPDATE"), false, "Internal events must stay hidden after reopen");
		assert.equal(reopenedText.includes("SPLITTEST9876543210ABC"), false, "Redacted secret must stay hidden after reopen");
		await app.close();
		app = undefined;
		assert.equal(fs.existsSync(lockPath), false, "Owner lock must be released after second quit");

		// Verify screenshots size
		const shots = fs.readdirSync(SHOT_DIR).filter((f) => f.endsWith(".png"));
		for (const s of shots) {
			const size = fs.statSync(path.join(SHOT_DIR, s)).size;
			assert.ok(size > 1000 && size < 10 * 1024 * 1024, `Invalid screenshot size for ${s}: ${size}`);
			console.log(`VERIFIED_SHOT ${s} ${size}B`);
		}
		console.log("DESKTOP_E2E_PASSED");
	} finally {
		if (app) await app.close().catch(() => {});
		await gw.close().catch(() => {});
		fs.rmSync(userDataDir, { recursive: true, force: true });
		fs.rmSync(readDir, { recursive: true, force: true });
		fs.rmSync(writeDir, { recursive: true, force: true });
	}
}

run().catch((err) => {
	console.error("DESKTOP_E2E_FAILED:", err);
	process.exitCode = 1;
});
