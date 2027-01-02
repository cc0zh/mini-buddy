import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { MemoryStore } from "../../src/memory/index.ts";
import { openRuntime } from "../../src/runtime/index.ts";

const SHOT_DIR = process.env.MINI_BUDDY_E2E_SHOT_DIR || path.join(os.tmpdir(), "mini-buddy-ui-kettu-full");
fs.mkdirSync(SHOT_DIR, { recursive: true });

function makeTmp(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(text) {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function writeSse(res, events) {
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

function textResp(text, deltaDelayMs = 40) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const mid = `msg_${id}`;
	const split = Math.max(1, Math.floor(text.length / 2));
	const outItem = {
		id: mid,
		type: "message",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { id: mid, type: "message", role: "assistant", status: "in_progress", content: [] } },
		{ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text.slice(0, split), delayMs: deltaDelayMs },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text.slice(split), delayMs: 25 },
		{ type: "response.content_part.done", output_index: 0, content_index: 0, part: { type: "output_text", text, annotations: [] } },
		{ type: "response.output_item.done", output_index: 0, item: outItem },
		{
			type: "response.completed",
			response: { id, object: "response", status: "completed", output: [outItem], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } },
		},
	];
}

function callResp(name, argsObj, callId = `call_${Math.random().toString(16).slice(2, 10)}`) {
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
			response: { id, object: "response", status: "completed", output: [item], usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 } },
		},
	];
}

async function startMockGateway(dirA, dirB) {
	const briefA = path.join(dirA, "notes.md");
	const briefB = path.join(dirB, "notes.md");
	const conflictFile = path.join(dirA, "plan.md");
	const initialPlan = "# Q1 计划\n- 初稿待核对\n";
	fs.writeFileSync(conflictFile, initialPlan, "utf8");
	const initialPlanVer = sha256(initialPlan);
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			let body = {};
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			} catch {
				res.writeHead(400);
				res.end();
				return;
			}
			const tools = (body.tools ?? []).map((t) => t.name);
			const inputItems = Array.isArray(body.input) ? body.input : [];
			const last = inputItems[inputItems.length - 1];
			const lastStr = JSON.stringify(last ?? "");

			const isSecretary = tools.includes("session_create");
			const isWorker = tools.includes("file_write");
			const fullInput = JSON.stringify(inputItems);

			if (isSecretary) {
				if (last?.role === "user" && lastStr.includes("双目录整理简报")) {
					writeSse(
						res,
						callResp("session_create", {
							title: "双目录会议简报整理",
							task: "在 dirA 与 dirB 各创建一份 notes.md",
							endTurn: true,
						}),
					);
					return;
				}
				if (last?.role === "user" && lastStr.includes("未批准超长草稿")) {
					writeSse(
						res,
						callResp("session_create", {
							title: "超长文件名草稿检查",
							task: "尝试新建一个未批准的超长中文文件名草稿",
						}),
					);
					return;
				}
				if (last?.role === "user" && lastStr.includes("冲突测试修改")) {
					writeSse(
						res,
						callResp("session_create", {
							title: "冲突保护验证",
							task: "修改 plan.md",
						}),
					);
					return;
				}
				if (last?.role === "user" && lastStr.includes("顺便问一句")) {
					writeSse(res, textResp("收到！后台任务仍在继续推进，没有被你的普通问话打断。"));
					return;
				}
				if (last?.role === "user" && lastStr.includes("流式回复测试")) {
					writeSse(res, textResp("这是**流式回复**核对内容，密钥 `sk-TEST99887766AABB` 已由系统自动保护。"));
					return;
				}
				if (last?.type === "function_call_output") {
					writeSse(
						res,
						textResp(
							"已交给后台任务分别在两个目录准备 `notes.md`，每次写入前都会先请你确认目标路径。",
						),
					);
					return;
				}
				if (lastStr.includes("CHILD_SESSION_UPDATE")) {
					const rawText = Array.isArray(last?.content) ? last.content.map((c) => c.text ?? "").join("\n") : String(last?.content ?? "");
					const lines = rawText.split("\n");
					let parsedPayload = null;
					try {
						parsedPayload = JSON.parse(lines[lines.length - 1]);
					} catch {}
					const eventType = parsedPayload?.eventType;
					const childTitle = String(parsedPayload?.childTitle ?? "");
					const artifacts = Array.isArray(parsedPayload?.deliveredArtifacts) ? parsedPayload.deliveredArtifacts : [];
					const receipts = Array.isArray(parsedPayload?.toolReceipts) ? parsedPayload.toolReceipts : [];
					const outcomes = Array.isArray(parsedPayload?.approvalOutcomes) ? parsedPayload.approvalOutcomes : [];
					const succeededWrites =
						artifacts.length > 0
							? artifacts.filter((a) => a?.kind === "created").length
							: Math.max(
									outcomes.filter(
										(o) =>
											o?.toolName === "file_write" &&
											o?.status === "approved" &&
											o?.outcomeStatus === "succeeded",
									).length,
									receipts.filter((r) => r?.toolName === "file_write" && r?.status === "completed").length,
								);
					const deniedOutcome = outcomes.find((o) => o?.status === "denied");
					const failedOutcome = outcomes.find((o) => o?.outcomeStatus === "failed" || o?.resultCode === "VERSION_CONFLICT" || o?.resultCode === "APPROVAL_RESOURCE_CHANGED");

					if (eventType === "run.waiting_approval") {
						const msg = "后台已提交文件写入请求，请核对上方审批卡片后决定是否允许。";
						writeSse(res, textResp(msg));
						return;
					}
					if (eventType === "run.completed") {
						if (deniedOutcome) {
							writeSse(res, textResp("已按你的决定拒绝写入，磁盘未创建该文件。"));
							return;
						}
						if (failedOutcome) {
							writeSse(res, textResp("检测到文件已被外部修改或校验未通过，未覆盖原文件。"));
							return;
						}
						if (childTitle === "双目录会议简报整理" && succeededWrites >= 2) {
							writeSse(
								res,
								textResp(
									"两份同名简报都已确认落盘，内容已分开保存：\n\n- **项目 A**（`alpha/notes/notes.md`）：保留目录 A 独立结论与下周一确认事项。\n- **项目 B**（`beta/notes/notes.md`）：保留目录 B 独立结论，负责人陈默。\n\n可以直接点击上方任务卡中的文件卡片预览或继续修改。",
								),
							);
							return;
						}
						writeSse(res, textResp(`任务「${childTitle || "后台任务"}」已结束。`));
						return;
					}
				}
				writeSse(res, textResp("收到，正在跟进状态。"));
				return;
			}

			if (isWorker) {
				if (fullInput.includes("各创建一份 notes.md")) {
					const createdCount = (fullInput.match(/\[file_write\] created path=notes\.md root=notes/g) ?? []).length;
					const wroteA = createdCount >= 1;
					const wroteB = createdCount >= 2;
					if (!wroteA) {
						writeSse(
							res,
							callResp("file_write", {
								path: briefA,
								content: "# 项目 A 评审简报\n\n- 结论：目录 A 内容独立保存\n- 下一步：下周一确认\n",
							}),
						);
						return;
					}
					if (!wroteB) {
						writeSse(
							res,
							callResp("file_write", {
								path: briefB,
								content: "# 项目 B 评审简报\n\n- 结论：目录 B 内容独立保存（与目录 A 同名不混淆）\n- 负责人：陈默\n",
							}),
						);
						return;
					}
					writeSse(res, textResp("两份同名简报 `notes.md` 已分别写入各自目录并核实完成。"));
					return;
				}
				if (fullInput.includes("未批准的超长中文文件名")) {
					if (lastStr.includes("denied") || lastStr.includes("DENIED") || lastStr.includes("拒绝")) {
						writeSse(res, textResp("已收到拒绝决定，未向磁盘写入任何文件。"));
						return;
					}
					const longPath = path.join(dirA, "Q4 跨部门季度评审纪要与风险核对清单 (未批准草稿 draft-denied).md");
					writeSse(
						res,
						callResp("file_write", {
							path: longPath,
							content: "# 未批准草稿\n\n这份文件不应被创建。\n",
						}),
					);
					return;
				}
				if (fullInput.includes("修改 plan.md")) {
					if (lastStr.includes("VERSION_CONFLICT") || lastStr.includes("APPROVAL_RESOURCE_CHANGED")) {
						writeSse(res, textResp("检测到文件已被外部修改，已放弃覆盖写入。"));
						return;
					}
					writeSse(
						res,
						callResp("file_patch", {
							path: conflictFile,
							expectedVersion: initialPlanVer,
							patch: "*** Begin Patch\n*** Update File: plan.md\n@@\n - 初稿待核对\n+- 助手建议改动\n*** End Patch",
						}),
					);
					return;
				}
				writeSse(res, textResp("任务已完成。"));
				return;
			}
			writeSse(res, textResp("ok"));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	return {
		baseUrl: `http://127.0.0.1:${addr.port}/v1`,
		briefA,
		briefB,
		conflictFile,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

async function seedMemory(dbPath) {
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
	try {
		const mem = new MemoryStore(runtime.getDatabase());
		mem.upsert(
			{
				key: "brief-style-preference",
				kind: "preference",
				title: "汇报文档风格偏好",
				content: "结论放在最前面，行动项标明负责人和截止时间，避免空泛套话。",
				userQuote: "结论放在最前面，行动项标明负责人和截止时间。",
				pinned: true,
			},
			{ sourceSessionId: "secretary-main", sourceRunId: "seed-1", acceptEventId: 1, originMessageId: 1 },
		);
	} finally {
		await runtime.close();
	}
}

async function launchApp(userDataDir, cwd) {
	const mainEntry = path.resolve("dist/desktop/main.mjs");
	const env = { ...process.env, MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" };
	delete env.ELECTRON_RUN_AS_NODE;
	const app = await electron.launch({
		args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), mainEntry, `--user-data-dir=${userDataDir}`],
		cwd,
		env,
	});
	const win = await app.firstWindow();
	await win.waitForSelector('[data-testid="nav-chat"]', { timeout: 15_000 });
	return { app, win };
}

async function run() {
	const userDataDir = makeTmp("mb-buddy-ui-ud-");
	const parentA = makeTmp("mb-buddy-alpha-");
	const parentB = makeTmp("mb-buddy-beta-");
	const dirA = path.join(parentA, "notes");
	const dirB = path.join(parentB, "notes");
	fs.mkdirSync(dirA, { recursive: true });
	fs.mkdirSync(dirB, { recursive: true });
	const unrelatedCwd = makeTmp("mb-buddy-cwd-");
	const gw = await startMockGateway(dirA, dirB);
	const lockPath = path.join(userDataDir, "mini-buddy.sqlite.owner.lock");
	let app;

	try {
		// 1. First-use unconfigured flow
		({ app } = await launchApp(userDataDir, unrelatedCwd));
		const win = await app.firstWindow();
		await win.setViewportSize({ width: 1260, height: 800 });
		await win.waitForTimeout(300);
		const welcomeUnconf = await win.locator(".k-welcome-title").innerText();
		assert.ok(welcomeUnconf.includes("欢迎"), "First-use state should show welcome onboarding");
		await win.getByRole("button", { name: "前往设置" }).click();
		await win.waitForSelector('[data-testid="settings-view"]');
		await win.locator('[data-testid="input-base-url"]').fill(gw.baseUrl);
		await win.locator('[data-testid="input-model-id"]').fill("buddy-local-v1");
		await win.locator('[data-testid="btn-save-model"]').click();
		await win.waitForFunction(() => document.body.innerText.includes("已保存模型设置"), null, { timeout: 15_000 });
		console.log("FIRST_USE_ONBOARDING_OK");

		// Add both authorized directories (dirA & dirB)
		await win.locator('[data-testid="settings-nav-folders"]').click();
		await app.evaluate(
			(_electron, dirs) => globalThis.__mbE2E.setNextOpenDialogResult({ canceled: false, filePaths: dirs }),
			[dirA, dirB],
		);
		await win.locator(".k-card-section").nth(1).getByRole("button", { name: "添加目录" }).click();
		await win.waitForFunction(
			() => document.querySelectorAll(".k-dir-row").length >= 2,
			null,
			{ timeout: 10_000 },
		);
		await app.evaluate(() => globalThis.__mbE2E.quitApp());
		await app.close().catch(() => {});
		app = undefined;
		await new Promise((r) => setTimeout(r, 350));

		// Seed a personal memory item into real SQLite and relaunch
		await seedMemory(path.join(userDataDir, "mini-buddy.sqlite"));
		({ app } = await launchApp(userDataDir, unrelatedCwd));
		const win2 = await app.firstWindow();
		await win2.setViewportSize({ width: 1260, height: 800 });
		await win2.evaluate(() => window.miniBuddy.setTheme("light"));
		await win2.waitForTimeout(350);

		// 2. Measure Kettu Desk & Sheets geometry on configured welcome view
		const geom = await win2.evaluate(() => {
			const sidebar = document.querySelector('[data-testid="sidebar"]')?.getBoundingClientRect();
			const topbar = document.querySelector('[data-testid="topbar"]')?.getBoundingClientRect();
			const composer = document.querySelector(".k-composer-card")?.getBoundingClientRect();
			return {
				sidebarW: sidebar?.width ?? 0,
				titleH: topbar?.height ?? 0,
				composerW: composer?.width ?? 0,
				overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
			};
		});
		assert.ok(geom.sidebarW >= 236 && geom.sidebarW <= 244, `Classic Sidebar width ${geom.sidebarW} must be ~240px`);
		assert.equal(Math.round(geom.titleH), 44, "TopBar must be 44px tall");
		assert.ok(geom.composerW >= 500 && geom.composerW <= 761, `Composer width ${geom.composerW} must fit centered column <=760px`);
		assert.equal(geom.overflowX, false, "Welcome view must have zero horizontal overflow");
		console.log("GEOMETRY_KETTU_OK", geom);

		// 3. Test Chinese IME composition guard + streaming + same-name dual-directory writes
		const composer = win2.locator('[data-testid="composer-input"]');
		await composer.fill("拼音输入中");
		await composer.dispatchEvent("keydown", { key: "Enter", keyCode: 229, isComposing: true });
		await win2.waitForTimeout(150);
		assert.equal(await composer.inputValue(), "拼音输入中", "IME composing Enter must NOT submit");

		await composer.fill("双目录整理简报");
		await composer.press("Enter");

		// Wait for first approval card (dirA/notes.md) and allow once
		await win2.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });
		await win2.getByRole("button", { name: "允许本次" }).click();
		await win2.waitForTimeout(300);

		// Wait for second approval card (dirB/notes.md) — capture active chat shot showing approval card + stream!
		await win2.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });
		await win2.waitForFunction(
			() =>
				document.querySelectorAll('[data-testid^="settled-decision-"]').length === 1 &&
				document.querySelectorAll('[data-testid^="approval-card-"]').length === 1 &&
				document.body.innerText.includes("请核对上方审批卡片"),
			null,
			{ timeout: 10_000 },
		);
		// Assert B's approval card actually targets dirB (beta/notes/notes.md), not stale A!
		const bCardTarget = await win2.locator('[data-testid^="approval-card-"] .k-approval-target').innerText();
		assert.ok(bCardTarget.includes(path.basename(parentB)), `Pending approval must target beta/notes, got: ${bCardTarget}`);
		// Verify B is NOT written yet and UI does NOT prematurely claim both briefs are saved!
		assert.equal(fs.existsSync(gw.briefA), true, "dirA/notes.md must exist once A is approved");
		assert.equal(fs.existsSync(gw.briefB), false, "dirB/notes.md MUST NOT exist while B approval is pending");
		const pendingBodyText = await win2.locator("body").innerText();
		assert.equal(
			pendingBodyText.includes("两份同名简报都已确认落盘"),
			false,
			"MUST NOT claim both briefs saved while B is still pending approval!",
		);
		assert.ok(pendingBodyText.includes("1 项待确认"), "Status capsule must show 1 项待确认 while B is pending");
		await win2.waitForTimeout(200);
		await win2.screenshot({ path: path.join(SHOT_DIR, "01-chat-approval-pending-light.png") });
		console.log("SHOT 01-chat-approval-pending-light.png saved (A=exists, B=absent, 0 premature completion)");

		await win2.getByRole("button", { name: "允许本次" }).click();
		await win2.waitForFunction(
			() => document.body.innerText.includes("两份同名简报都已确认落盘"),
			null,
			{ timeout: 10_000 },
		);
		await win2.waitForFunction(
			() => document.querySelector('[data-testid="status-capsule"]')?.textContent?.includes("在线"),
			null,
			{ timeout: 5_000 },
		);
		await win2.waitForTimeout(250);
		// Keep natural bottom reading position so the full final conclusion & top Online status are visible (zero scrollTop=0 clip!)
		assert.ok((await win2.locator(".k-row.is-user").count()) >= 1, "Chat must display user bubble");
		assert.ok((await win2.locator(".k-deliverable-row").count()) === 2, "Chat must display 2 deliverable rows");
		assert.equal(await win2.locator('[data-testid^="approval-card-"]').count(), 0, "No pending approval card may remain after both approved");
		assert.equal(await win2.locator('[data-testid="worker-pane"]').count(), 0, "Drawer must be closed for clean full chat delivery shot");
		const chatText = await win2.locator(".k-chat-column").innerText();
		assert.equal(chatText.includes("已受理并交办后台执行（wrk_"), false, "Superseded kernel auto-acceptance receipt with internal wrk_ ID must NOT remain in main chat");
		assert.equal(chatText.includes("已允许 · 已执行"), false, "Settled approval pill must NOT compete with delivered prose");
		await win2.screenshot({ path: path.join(SHOT_DIR, "02-chat-completed-light.png") });
		console.log("SHOT 02-chat-completed-light.png saved");
		// Verify direct preview + continue-edit directly from chat deliverable card
		const dirATag = `${path.basename(parentA)}/notes`;
		const dirBTag = `${path.basename(parentB)}/notes`;
		await win2.locator(".k-record-toggle").first().click();
		await win2.getByRole("button", { name: /查看完整执行详情/ }).first().click();
		await win2.waitForSelector('[data-testid="worker-pane"]');
		const drawerText = await win2.getByTestId("worker-pane").innerText();
		assert.ok(drawerText.includes(dirATag) && drawerText.includes(dirBTag), `TaskDrawer must display disambiguated parent/root labels: ${drawerText}`);
		const drawerCardH = await win2.getByTestId("worker-pane").locator(".k-file-card").first().evaluate((el) => el.getBoundingClientRect().height);
		assert.ok(drawerCardH > 36 && drawerCardH < 100, `TaskDrawer file card must stay compact (<100px), got ${drawerCardH}px`);
		await win2.screenshot({ path: path.join(SHOT_DIR, "02-worker-pane-compact-card.png") });
		await win2.getByTestId("worker-pane").locator(".k-file-card", { hasText: dirBTag }).getByRole("button", { name: /预览/ }).click();
		await win2.waitForSelector('[data-testid="artifact-preview-pane"]');
		const modalSub = await win2.locator('[data-testid="artifact-preview-pane"] .k-preview-sub').innerText();
		assert.ok(modalSub.includes(dirBTag), `ArtifactPreviewPane subtitle must display ${dirBTag}, got: ${modalSub}`);
		await win2.screenshot({ path: path.join(SHOT_DIR, "03-same-name-preview-light.png") });
		await win2.keyboard.press("Escape");
		await win2.waitForFunction(() => !document.querySelector('[data-testid="artifact-preview-pane"]'));
		await win2.locator(".k-deliverable-name").first().click();
		await win2.waitForSelector('[data-testid="artifact-preview-pane"]');
		await win2.keyboard.press("Escape");
		await win2.waitForFunction(() => !document.querySelector('[data-testid="artifact-preview-pane"]'));
		assert.equal(fs.existsSync(gw.briefA), true, "dirA/notes.md must be written after Allow");
		assert.equal(fs.existsSync(gw.briefB), true, "dirB/notes.md must be written after Allow");
		assert.ok(fs.readFileSync(gw.briefA, "utf8").includes("目录 A"));
		assert.ok(fs.readFileSync(gw.briefB, "utf8").includes("目录 B"));
		console.log("DUAL_DIR_ALLOW_OK");

		// 4. Test Library cross-conversation view with TWO distinct same-name parent folders (alpha/notes & beta/notes)
		await win2.locator('[data-testid="nav-library"]').click();
		await win2.waitForSelector('[data-testid="library-view"]');
		await win2.waitForTimeout(300);
		const libRows = await win2.locator(".k-library-row").count();
		assert.equal(libRows, 2, `Library must keep both dirA/notes.md and dirB/notes.md distinct, got ${libRows}`);
		const libWidth = await win2.locator(".k-page-container").evaluate((el) => el.getBoundingClientRect().width);
		assert.ok(libWidth <= 961, `Library width ${libWidth} must stay bounded <=960px`);
		// Both items are 'created' (0 patched), so empty category tabs must stay hidden!
		assert.equal(await win2.locator(".k-pill-tabs").count(), 0, "Library must hide empty category tabs when only one file kind exists");
		await win2.screenshot({ path: path.join(SHOT_DIR, "03-library-light.png") });
		console.log("SHOT 03-library-light.png saved");

		// Preview dirB/notes.md and assert exact content B
		await win2.locator(".k-library-row").filter({ hasText: dirBTag }).locator(".k-library-row-btn").click();
		await win2.waitForSelector('[data-testid="artifact-preview-pane"]');
		await win2.waitForFunction(
			() => document.querySelector('[data-testid="artifact-preview-pane"]')?.innerText.includes("目录 B 内容独立保存"),
			null,
			{ timeout: 10_000 },
		);
		await win2.getByRole("button", { name: "继续修改" }).click();
		await win2.waitForSelector(".k-chip.is-quote");
		const quoteText = await win2.locator(".k-chip.is-quote").innerText();
		assert.ok(quoteText.includes(dirBTag), "Continue-edit quote must stay bound to exact parent/root beta/notes");
		await win2.getByRole("button", { name: "取消引用" }).click();
		console.log("LIBRARY_DISAMBIGUATED_PREVIEW_AND_CONTINUE_OK");

		// 5. Schedules view (Light for OPC comparison) with REAL matching rules: weekdays 18:00 & weekly Monday 09:30!
		await win2.locator('[data-testid="nav-schedules"]').click();
		await win2.waitForSelector('[data-testid="schedules-view"]');
		await win2.locator('[data-testid="btn-new-schedule"]').click();
		await win2.locator('.k-form-modal input[type="text"]').first().fill("工作日傍晚工作核对");
		await win2.locator(".k-form-modal textarea").fill("整理今天已完成的交付与明天优先级。");
		await win2.locator(".k-form-modal select").nth(2).selectOption("weekdays");
		await win2.locator('.k-form-modal input[type="time"]').fill("18:00");
		await win2.getByRole("button", { name: "创建日程" }).click();
		await win2.waitForSelector('[data-testid^="schedule-card-"]');

		await win2.locator('[data-testid="btn-new-schedule"]').click();
		await win2.locator('.k-form-modal input[type="text"]').first().fill("每周一风险回顾");
		await win2.locator(".k-form-modal textarea").fill("回顾本周需要关注的阻塞项与待审批改动。");
		await win2.locator(".k-form-modal select").nth(2).selectOption("weekly");
		await win2.locator('.k-form-modal input[type="time"]').fill("09:30");
		await win2.locator(".k-form-modal select").nth(3).selectOption("1");
		await win2.getByRole("button", { name: "创建日程" }).click();
		await win2.waitForFunction(
			() => document.body.innerText.includes("工作日 18:00") && document.body.innerText.includes("每周一 09:30"),
			null,
			{ timeout: 5_000 },
		);
		await win2.waitForTimeout(200);
		await win2.screenshot({ path: path.join(SHOT_DIR, "04-schedules-light.png") });
		console.log("SHOT 04-schedules-light.png saved");

		// Toggle green switch to pause the first schedule (pausing re-sorts it below active schedules)
		const targetCard = win2.locator(".k-schedule-card").first();
		const targetCardId = await targetCard.getAttribute("data-testid");
		assert.ok(targetCardId, "Expected schedule card data-testid");
		await targetCard.locator(".k-switch").click();
		await win2.waitForTimeout(250);
		assert.equal(
			await win2.locator(`[data-testid="${targetCardId}"] .k-switch`).getAttribute("aria-checked"),
			"false",
			"Paused schedule switch must report aria-checked=false after re-sort",
		);
		// Verify Paused tab count updates to 1
		await win2.getByRole("button", { name: /已暂停\s*1/ }).click();
		assert.equal(await win2.locator(".k-schedule-card").count(), 1, "Paused tab must show the 1 paused schedule");
		// Re-enable from paused tab and verify it moves back to Active
		await win2.locator(`[data-testid="${targetCardId}"] .k-switch`).click();
		await win2.waitForTimeout(250);
		await win2.getByRole("button", { name: /进行中\s*2/ }).click();
		assert.equal(await win2.locator(".k-schedule-card").count(), 2, "Re-enabled schedule must return to Active tab");
		// Test inline cancel confirmation inside Schedule detail drawer
		await win2.locator(`[data-testid="${targetCardId}"] .k-schedule-main`).click();
		await win2.getByRole("button", { name: "取消日程" }).click();
		await win2.getByRole("button", { name: "确认删除" }).click();
		await win2.waitForFunction(() => document.querySelectorAll(".k-schedule-card").length === 1, null, { timeout: 5_000 });
		// Quick dark-theme check & readback (zero regression)
		await win2.evaluate(() => window.miniBuddy.setTheme("dark"));
		await win2.waitForTimeout(150);
		assert.equal(await win2.evaluate(() => document.documentElement.dataset.theme), "dark");
		await win2.evaluate(() => window.miniBuddy.setTheme("light"));
		console.log("SCHEDULES_CREATE_AND_TOGGLE_OK");

		// 6. Settings view (Light) — verify real sections, NO fake entries, memory card collapsible key
		await win2.evaluate(() => window.miniBuddy.setTheme("light"));
		await win2.locator('[data-testid="nav-settings"]').click();
		await win2.waitForSelector('[data-testid="settings-view"]');
		await win2.waitForTimeout(250);
		const settingsNavText = await win2.locator(".k-settings-nav").innerText();
		assert.equal(settingsNavText.includes("远程"), false, "No fake remote entry");
		assert.equal(settingsNavText.includes("语音"), false, "No fake voice entry");
		assert.equal(settingsNavText.includes("桌宠"), false, "No fake pet entry");
		assert.equal(await win2.locator('[data-testid="theme-btn-light"]').getAttribute("aria-pressed"), "true");
		await win2.screenshot({ path: path.join(SHOT_DIR, "05-settings-light.png") });
		console.log("SHOT 05-settings-light.png saved");

		await win2.locator('[data-testid="settings-nav-memory"]').click();
		await win2.waitForSelector('[data-testid="memory-card-brief-style-preference"]');
		console.log("SETTINGS_AND_MEMORY_OK");

		// 7. Edge variants: 980x650 + 720x520 narrow deny (same-row reachable buttons) + external conflict + Ctrl+K search
		await win2.keyboard.press("Escape");
		await win2.waitForFunction(() => !document.querySelector('[data-testid="settings-view"]'));
		await win2.locator('[data-testid="nav-chat"]').click();
		await win2.setViewportSize({ width: 980, height: 650 });
		await win2.waitForTimeout(150);
		assert.equal(
			await win2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1),
			false,
			"980x650 must not overflow horizontally",
		);

		// Narrow 720x520 deny long filename with spaces & parentheses
		await win2.setViewportSize({ width: 720, height: 520 });
		await win2.waitForFunction(() => window.innerWidth <= 725, null, { timeout: 5_000 });
		await win2.locator('[data-testid="btn-new-chat"]').click();
		await win2.locator('[data-testid="composer-input"]').fill("未批准超长草稿");
		await win2.locator('[data-testid="composer-input"]').press("Enter");
		await win2.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });
		const denyBtn = win2.getByRole("button", { name: "拒绝" });
		const allowBtn = win2.getByRole("button", { name: "允许本次" });
		await allowBtn.scrollIntoViewIfNeeded();
		await win2.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
		const narrowOverflow = await win2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
		assert.equal(narrowOverflow, false, "720x520 approval view must not overflow horizontally");
		const boxes = await win2.evaluate(() => {
			const card = document.querySelector('[data-testid^="approval-card-"]');
			const btns = card ? Array.from(card.querySelectorAll("button")) : [];
			const d = btns.find((b) => b.textContent?.trim() === "拒绝")?.getBoundingClientRect();
			const a = btns.find((b) => b.textContent?.trim() === "允许本次")?.getBoundingClientRect();
			return {
				deny: d ? { x: d.x, y: d.y, width: d.width, height: d.height } : null,
				allow: a ? { x: a.x, y: a.y, width: a.width, height: a.height } : null,
			};
		});
		assert.ok(boxes.deny && boxes.allow, `Approval buttons missing rect: ${JSON.stringify(boxes)}`);
		assert.ok(Math.abs(boxes.deny.y - boxes.allow.y) < 3, `Approval buttons split rows at 720x520: ${JSON.stringify(boxes)}`);
		assert.ok(boxes.allow.x + boxes.allow.width <= 721, "Allow button must stay visible inside 720px viewport");
		await denyBtn.click();
		await win2.waitForSelector('[data-testid^="settled-decision-"]', { timeout: 10_000 });
		assert.equal(
			fs.existsSync(path.join(dirA, "Q4 跨部门季度评审纪要与风险核对清单 (未批准草稿 draft-denied).md")),
			false,
			"Denied write must NOT touch disk",
		);
		await win2.waitForTimeout(300);
		assert.equal(
			(await win2.locator("body").innerText()).includes("两份同名简报都已确认落盘"),
			false,
			"Denied write conversation MUST NOT claim success",
		);
		// Denied worker card MUST show 已拒绝 (NOT green 已完成!)
		await win2.waitForFunction(() => {
			const note = document.querySelector(".k-delivery-status-note")?.textContent ?? "";
			const settled = document.querySelector(".k-settled-row.is-denied")?.textContent ?? "";
			return note.includes("已拒绝") || settled.includes("已拒绝");
		}, null, { timeout: 5_000 });
		console.log("NARROW_720_DENY_OK");

		// External edit conflict test
		await win2.setViewportSize({ width: 1260, height: 800 });
		await win2.locator('[data-testid="btn-new-chat"]').click();
		await win2.locator('[data-testid="composer-input"]').fill("冲突测试修改");
		await win2.locator('[data-testid="composer-input"]').press("Enter");
		await win2.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });
		const externalEdit = "# Q1 计划\n- 用户刚刚在外部修改的内容\n";
		fs.writeFileSync(gw.conflictFile, externalEdit, "utf8");
		await win2.getByRole("button", { name: "允许本次" }).click();
		await win2.waitForTimeout(500);
		assert.equal(fs.readFileSync(gw.conflictFile, "utf8"), externalEdit, "Conflict must NOT overwrite external edit");
		assert.equal(
			(await win2.locator("body").innerText()).includes("两份同名简报都已确认落盘"),
			false,
			"Conflict conversation MUST NOT claim success",
		);
		console.log("EXTERNAL_CONFLICT_BLOCK_OK");

		// Cross-session restart confirmation in real Electron:
		// Session A holds a live pending approval -> switch to idle Session B -> Settings -> Memory toggle
		// -> MUST show restart-confirm-dialog -> Cancel leaves config untouched & pending approval alive!
		await win2.getByTestId("btn-new-chat").click();
		await win2.getByTestId("composer-input").fill("冲突测试修改");
		await win2.getByTestId("btn-send").click();
		await win2.waitForSelector('[data-testid^="approval-card-"]', { timeout: 15_000 });
		await win2.getByTestId("btn-new-chat").click();
		await win2.getByTestId("nav-settings").click();
		await win2.getByTestId("settings-nav-memory").click();
		await win2.getByRole("switch", { name: "启用个人记忆" }).click();
		await win2.waitForSelector('[data-testid="restart-confirm-dialog"]', { timeout: 5_000 });
		const warningBannerCount = await win2.locator("output.k-alert-strip").count();
		assert.equal(warningBannerCount, 0, "Duplicate top warning banner MUST hide while restart-confirm-dialog is open");
		const liveImpact = await win2.evaluate(() => window.miniBuddy.getHostRestartImpact());
		const dialogText = await win2.getByTestId("restart-confirm-dialog").innerText();
		assert.ok(
			dialogText.includes(`涉及 ${liveImpact.affectedSessions} 个对话`) || dialogText.includes(`影响 ${liveImpact.affectedSessions} 个对话`),
			`Confirm dialog must report exact affected conversation count ${liveImpact.affectedSessions}, got: ${dialogText}`,
		);
		assert.ok(
			dialogText.includes(`待确认 ${liveImpact.pendingCount}`),
			`Confirm dialog must report exact live pendingCount ${liveImpact.pendingCount}, got: ${dialogText}`,
		);
		await win2.screenshot({ path: path.join(SHOT_DIR, "01-restart-confirm-single-banner.png") });
		await win2.getByTestId("restart-confirm-dialog").getByRole("button", { name: "取消" }).click();
		await win2.waitForFunction(() => !document.querySelector('[data-testid="restart-confirm-dialog"]'));
		const snapAfterCancel = await win2.evaluate(() => window.miniBuddy.getSnapshot());
		assert.equal(snapAfterCancel.config.memoryEnabled, true, "Cancelled memory toggle must NOT change config");
		assert.ok(snapAfterCancel.conversations.some((c) => c.pendingCount >= 1), "Cancelled restart must leave pending approval intact");
		console.log("CROSS_SESSION_RESTART_GUARD_ELECTRON_OK");

		// Ctrl+K search modal finds message across conversations
		await win2.keyboard.press("Control+k");
		await win2.waitForSelector('[data-testid="command-palette"]');
		await win2.locator(".k-search-input").fill("双目录");
		await win2.waitForTimeout(350);
		const hitCount = await win2.locator(".k-search-row").count();
		assert.ok(hitCount >= 1, "Search modal must find cross-conversation message");
		await win2.keyboard.press("Escape");
		await win2.waitForTimeout(150);
		console.log("CTRL_K_SEARCH_OK");

		// Clean quit releases owner lock
		await app.evaluate(() => globalThis.__mbE2E.quitApp());
		await app.close().catch(() => {});
		app = undefined;
		await new Promise((r) => setTimeout(r, 350));
		assert.equal(fs.existsSync(lockPath), false, "Owner lock must be released on explicit quit");

		for (const f of fs.readdirSync(SHOT_DIR).filter((x) => x.endsWith(".png"))) {
			const sz = fs.statSync(path.join(SHOT_DIR, f)).size;
			assert.ok(sz > 5_000 && sz < 10 * 1024 * 1024, `Screenshot ${f} invalid size: ${sz}`);
			console.log(`VERIFIED_SHOT ${f} ${sz}B`);
		}
		console.log("BUDDY_UI_E2E_PASSED");
	} finally {
		if (app) await app.close().catch(() => {});
		await gw.close().catch(() => {});
		fs.rmSync(userDataDir, { recursive: true, force: true });
		fs.rmSync(parentA, { recursive: true, force: true });
		fs.rmSync(parentB, { recursive: true, force: true });
		fs.rmSync(unrelatedCwd, { recursive: true, force: true });
	}
}

run().catch((err) => {
	console.error("BUDDY_UI_E2E_FAILED:", err);
	process.exitCode = 1;
});
