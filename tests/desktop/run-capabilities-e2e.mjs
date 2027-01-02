import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { buildSyntheticPdf } from "../helpers/synthetic-pdf.ts";

const SHOT_DIR = process.env.MINI_BUDDY_E2E_SHOT_DIR || path.join(os.tmpdir(), "mb-capabilities-e2e-shots");
fs.mkdirSync(SHOT_DIR, { recursive: true });

const MATCHING_ELECTRON_CANDIDATES = [
	process.env.MINI_BUDDY_ELECTRON_PATH,
	"D:\\Code\\mini-buddy\\node_modules\\.pnpm\\electron@43.10.1\\node_modules\\electron\\dist\\electron.exe",
].filter(Boolean);
const executablePath = MATCHING_ELECTRON_CANDIDATES.find((p) => fs.existsSync(p));

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-cap-e2e-ud-"));
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mb-cap-e2e-work-"));
const readDir = path.join(workRoot, "ro");
const writeDir = path.join(workRoot, "rw");
fs.mkdirSync(readDir, { recursive: true });
fs.mkdirSync(writeDir, { recursive: true });

fs.writeFileSync(path.join(readDir, "alpha.md"), "# Alpha\nBUDGET: 1200\n", "utf8");
fs.writeFileSync(path.join(readDir, "beta.md"), "# Beta\nBUDGET: 3800\n", "utf8");
fs.writeFileSync(path.join(readDir, "brief.pdf"), buildSyntheticPdf(["ELECTRON-PDF-OK: 900"]), "utf8");

const rejectMarker = path.join(writeDir, "must-not-exist-reject.txt");
const approveMarker = path.join(writeDir, "approved-chinese.txt");
const cancelMarker = path.join(writeDir, "must-not-exist-cancel.txt");

function writeSse(res, events) {
	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
	for (const ev of events) {
		res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
	}
	res.end();
}

function sseText(text) {
	const id = `resp_${Math.random().toString(16).slice(2, 10)}`;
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
		{ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{ type: "response.content_part.done", output_index: 0, content_index: 0, part: { type: "output_text", text, annotations: [] } },
		{ type: "response.output_item.done", output_index: 0, item: outItem },
		{
			type: "response.completed",
			response: { id, object: "response", status: "completed", output: [outItem], usage: { input_tokens: 15, output_tokens: 10, total_tokens: 25 } },
		},
	];
}

function sseTool(name, args) {
	const id = `resp_${Math.random().toString(16).slice(2, 10)}`;
	const callId = `call_${Math.random().toString(16).slice(2, 10)}`;
	const argsStr = JSON.stringify(args);
	const item = { id: `fc_${callId}`, type: "function_call", call_id: callId, name, arguments: argsStr, status: "completed" };
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
		{ type: "response.function_call_arguments.delta", output_index: 0, delta: argsStr },
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: { id, object: "response", status: "completed", output: [item], usage: { input_tokens: 15, output_tokens: 10, total_tokens: 25 } },
		},
	];
}

function countToolOutputs(inputArr, toolName) {
	return inputArr.filter((item) => {
		if (item?.type !== "function_call_output") return false;
		const match = inputArr.find((x) => x?.type === "function_call" && x.call_id === item.call_id);
		return match?.name === toolName;
	}).length;
}

function lastToolOutput(inputArr, toolName) {
	for (let i = inputArr.length - 1; i >= 0; i--) {
		const item = inputArr[i];
		if (item?.type !== "function_call_output") continue;
		const match = inputArr.find((x) => x?.type === "function_call" && x.call_id === item.call_id);
		if (match?.name === toolName) return String(item.output ?? "");
	}
	return "";
}

function extractUserText(item) {
	if (!item) return "";
	if (typeof item.content === "string") return item.content;
	if (!Array.isArray(item.content)) return "";
	return item.content
		.map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
		.join("\n");
}

function parseChildUpdateNotice(rawUserText) {
	const marker = "[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]";
	if (!rawUserText.includes(marker)) return undefined;
	const jsonLine = rawUserText
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find((l) => l.startsWith("{") && l.endsWith("}"));
	if (!jsonLine) {
		throw new Error(`CHILD_SESSION_UPDATE notice missing JSON line: ${rawUserText.slice(0, 300)}`);
	}
	const parsed = JSON.parse(jsonLine);
	if (typeof parsed.childSessionId !== "string" || parsed.childSessionId.trim().length === 0) {
		throw new Error(`CHILD_SESSION_UPDATE missing valid childSessionId: ${jsonLine}`);
	}
	if (typeof parsed.status !== "string" || parsed.status.trim().length === 0) {
		throw new Error(`CHILD_SESSION_UPDATE missing valid status: ${jsonLine}`);
	}
	if (typeof parsed.eventType !== "string" || parsed.eventType.trim().length === 0) {
		throw new Error(`CHILD_SESSION_UPDATE missing valid eventType: ${jsonLine}`);
	}
	return parsed;
}

const stats = {
	secretaryToolsSeen: [],
	workerToolsSeen: [],
	exploreToolsSeen: [],
	verifierToolsSeen: [],
	runCodeOutput: "",
	pdfInsideRunCodeOk: false,
	subagentExploreOk: false,
	subagentVerifierOk: false,
	shellApproveOutput: "",
	mockProtocolErrors: [],
	sessionReadChecks: [],
	waitingApprovalReplies: [],
};

const isWin = process.platform === "win32";
const rejectCmd = isWin
	? [
			"# 合成拒绝样例（不应执行）",
			"$msg = '来自中文多行审批的拒绝测试'",
			`Set-Content -Path '${rejectMarker}' -Value $msg -Encoding UTF8`,
			"Write-Output $msg",
		].join("\n")
	: [
			"# 合成拒绝样例（不应执行）",
			"msg='来自中文多行审批的拒绝测试'",
			`printf '%s\\n' "$msg" > '${rejectMarker}'`,
			'echo "$msg"',
		].join("\n");

const approveCmd = isWin
	? [
			"# 合成批准样例（无害写入临时目录）",
			"$line1 = '第一行：中文审批通过'",
			"$line2 = '第二行：多行脚本执行成功'",
			`Set-Content -Path '${approveMarker}' -Value \"$line1\`n$line2\" -Encoding UTF8`,
			'Write-Output "$line1 | $line2"',
		].join("\n")
	: [
			"# 合成批准样例（无害写入临时目录）",
			"line1='第一行：中文审批通过'",
			"line2='第二行：多行脚本执行成功'",
			`printf '%s\\n%s\\n' "$line1" "$line2" > '${approveMarker}'`,
			'printf \'%s | %s\\n\' "$line1" "$line2"',
		].join("\n");

const cancelCmd = isWin
	? [
			"# 合成取消样例",
			"Start-Sleep -Seconds 20",
			`Set-Content -Path '${cancelMarker}' -Value 'should-not-run' -Encoding UTF8`,
		].join("\n")
	: [
			"# 合成取消样例",
			"sleep 20",
			`printf 'should-not-run\\n' > '${cancelMarker}'`,
		].join("\n");

const server = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (c) => chunks.push(c));
	req.on("end", () => {
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		const inputArr = Array.isArray(body.input) ? body.input : [];
		const toolNames = (body.tools ?? []).map((t) => String(t.name ?? t.function?.name ?? "")).filter(Boolean);
		const sysText =
			(typeof body.instructions === "string" ? body.instructions : "") +
			inputArr
				.filter((x) => x?.role === "system" || x?.role === "developer")
				.map((x) => JSON.stringify(x.content ?? ""))
				.join("\n");
		const allInput = JSON.stringify(inputArr);

		const isSec = toolNames.includes("session_create");
		const isExplore = sysText.includes("role=explore");
		const isVerifier = sysText.includes("role=verifier");

		if (isSec) {
			stats.secretaryToolsSeen.push(toolNames);
			const userMsgs = inputArr.filter((x) => x?.role === "user");
			const lastUserMsg = userMsgs.slice(-1)[0];
			const lastUserText = extractUserText(lastUserMsg);
			const last = inputArr[inputArr.length - 1];
			if (lastUserText.includes("CHILD_SESSION_UPDATE")) {
				let notice;
				try {
					notice = parseChildUpdateNotice(lastUserText);
				} catch (err) {
					stats.mockProtocolErrors.push(err instanceof Error ? err.message : String(err));
					res.writeHead(500, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: { message: String(err) } }));
					return;
				}
				if (last?.role === "user") {
					writeSse(res, sseTool("session_read", { sessionId: notice.childSessionId }));
					return;
				}
				if (last?.type !== "function_call_output") {
					const errMsg = `Expected session_read function_call_output after CHILD_SESSION_UPDATE, got ${last?.type}`;
					stats.mockProtocolErrors.push(errMsg);
					res.writeHead(500, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: { message: errMsg } }));
					return;
				}
				const readMatch = inputArr.find((x) => x?.type === "function_call" && x.call_id === last.call_id);
				if (readMatch?.name !== "session_read") {
					const errMsg = `Expected session_read tool call, got ${readMatch?.name ?? "missing"}`;
					stats.mockProtocolErrors.push(errMsg);
					res.writeHead(500, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: { message: errMsg } }));
					return;
				}
				const rawOut = String(last.output ?? "");
				let readPayload;
				try {
					readPayload = JSON.parse(rawOut);
				} catch {
					const errMsg = `session_read returned non-JSON/validation error: ${rawOut.slice(0, 300)}`;
					stats.mockProtocolErrors.push(errMsg);
					res.writeHead(500, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: { message: errMsg } }));
					return;
				}
				if (readPayload.ok !== true || readPayload.sessionId !== notice.childSessionId) {
					const errMsg = `session_read ok/sessionId mismatch: expected=${notice.childSessionId} got=${JSON.stringify({ ok: readPayload.ok, sessionId: readPayload.sessionId })}`;
					stats.mockProtocolErrors.push(errMsg);
					res.writeHead(500, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: { message: errMsg } }));
					return;
				}
				const matchedRun = Array.isArray(readPayload.runs)
					? readPayload.runs.find((r) => r?.runId === notice.childRunId)
					: undefined;
				if (!matchedRun || typeof matchedRun.status !== "string") {
					const errMsg = `session_read missing run ${notice.childRunId} status for ${notice.childSessionId}`;
					stats.mockProtocolErrors.push(errMsg);
					res.writeHead(500, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: { message: errMsg } }));
					return;
				}
				if (matchedRun.status !== notice.status) {
					const errMsg = `session_read status mismatch for ${notice.childRunId}: notice=${notice.status} actual=${matchedRun.status}`;
					stats.mockProtocolErrors.push(errMsg);
					res.writeHead(500, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: { message: errMsg } }));
					return;
				}
				stats.sessionReadChecks.push({
					childSessionId: readPayload.sessionId,
					childRunId: matchedRun.runId,
					noticeStatus: notice.status,
					actualStatus: matchedRun.status,
					eventType: notice.eventType,
				});
				if (matchedRun.status === "waiting_approval") {
					const hasPendingApproval =
						Array.isArray(readPayload.pendingRequests) &&
						readPayload.pendingRequests.some(
							(p) => p?.kind === "approval" && p?.status === "pending" && p?.runId === matchedRun.runId,
						);
					if (!hasPendingApproval) {
						const errMsg = `waiting_approval missing live pending approval in session_read for ${matchedRun.runId}`;
						stats.mockProtocolErrors.push(errMsg);
						res.writeHead(500, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ error: { message: errMsg } }));
						return;
					}
					const reply = "后台 Worker 正在等待你确认 Shell 命令审批。";
					stats.waitingApprovalReplies.push(reply);
					writeSse(res, sseText(reply));
					return;
				}
				if (matchedRun.status === "completed") {
					writeSse(res, sseText("已核对 Worker 交付与证据回执。"));
					return;
				}
				if (matchedRun.status === "cancelled") {
					writeSse(res, sseText("已确认后台任务取消，未执行命令。"));
					return;
				}
				const errMsg = `Unexpected terminal/non-terminal Worker status in mock: ${matchedRun.status}`;
				stats.mockProtocolErrors.push(errMsg);
				res.writeHead(500, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { message: errMsg } }));
				return;
			}
			// Check whether the CURRENT (latest) user turn already dispatched a Worker.
			const lastUserIdx = inputArr.findLastIndex((x) => x?.role === "user");
			const afterLastUser = inputArr.slice(lastUserIdx + 1);
			const dispatchedThisTurn = countToolOutputs(afterLastUser, "session_create") > 0;
			if (!dispatchedThisTurn) {
				let task = "COMPOSITE_TASK";
				if (lastUserText.includes("SHELL_REJECT_TEST")) task = "SHELL_REJECT_TEST";
				else if (lastUserText.includes("SHELL_APPROVE_TEST")) task = "SHELL_APPROVE_TEST";
				else if (lastUserText.includes("SHELL_CANCEL_TEST")) task = "SHELL_CANCEL_TEST";
				writeSse(res, sseTool("session_create", { title: `E2E ${task}`, task }));
				return;
			}
			writeSse(res, sseText("已委派 Worker 处理。"));
			return;
		}

		if (isExplore) {
			stats.exploreToolsSeen.push(toolNames);
			if (countToolOutputs(inputArr, "file_read") === 0) {
				writeSse(res, sseTool("file_read", { path: "brief.pdf", pages: "1" }));
				return;
			}
			const pdfOut = lastToolOutput(inputArr, "file_read");
			stats.subagentExploreOk = pdfOut.includes("ELECTRON-PDF-OK: 900");
			writeSse(res, sseText(`Summary: PDF checked.\nEvidence: brief.pdf p1 has ${stats.subagentExploreOk ? "ELECTRON-PDF-OK: 900" : "MISSING"}.`));
			return;
		}

		if (isVerifier) {
			stats.verifierToolsSeen.push(toolNames);
			if (countToolOutputs(inputArr, "grep") === 0) {
				writeSse(res, sseTool("grep", { pattern: "BUDGET:" }));
				return;
			}
			const gOut = lastToolOutput(inputArr, "grep");
			stats.subagentVerifierOk = gOut.includes("1200") && gOut.includes("3800");
			writeSse(res, sseText("Checks performed: grep BUDGET.\nEvidence: alpha.md=1200, beta.md=3800.\nVERDICT: PASS"));
			return;
		}

		// Worker (also skip system/developer text when checking task tag!)
		const workerTaskText = inputArr
			.filter((x) => x?.role === "user")
			.map((x) => JSON.stringify(x.content ?? ""))
			.join("\n");
		stats.workerToolsSeen.push(toolNames);
		if (workerTaskText.includes("SHELL_REJECT_TEST")) {
			if (countToolOutputs(inputArr, "shell") === 0) {
				writeSse(res, sseTool("shell", { command: rejectCmd }));
				return;
			}
			writeSse(res, sseText(`SHELL_REJECT_DONE: ${lastToolOutput(inputArr, "shell")}`));
			return;
		}
		if (workerTaskText.includes("SHELL_APPROVE_TEST")) {
			if (countToolOutputs(inputArr, "shell") === 0) {
				writeSse(res, sseTool("shell", { command: approveCmd }));
				return;
			}
			stats.shellApproveOutput = lastToolOutput(inputArr, "shell");
			writeSse(res, sseText(`SHELL_APPROVE_DONE: ${stats.shellApproveOutput}`));
			return;
		}
		if (workerTaskText.includes("SHELL_CANCEL_TEST")) {
			if (countToolOutputs(inputArr, "shell") === 0) {
				writeSse(res, sseTool("shell", { command: cancelCmd }));
				return;
			}
			writeSse(res, sseText("SHELL_CANCEL_DONE"));
			return;
		}

		// COMPOSITE_TASK
		if (countToolOutputs(inputArr, "run_code") === 0) {
			writeSse(
				res,
				sseTool("run_code", {
					description: "Built Electron run_code calling glob/grep/file_read/pdf/calculate",
					code: `
						const g = await tools.glob({ pattern: '*.md' });
						const h = await tools.grep({ pattern: 'BUDGET:' });
						const a = await tools.file_read({ path: 'alpha.md' });
						const p = await tools.file_read({ path: 'brief.pdf', pages: '1' });
						const c = await tools.calculate({ expression: '1200 + 3800' });
						let subBlocked = false;
						try { await tools.subagent({ role: 'explore', task: 'nope' }); } catch { subBlocked = true; }
						return { globOk: g.ok, grepOk: h.ok, alphaOk: a.text.includes('1200'), pdfOk: p.ok && p.text.includes('ELECTRON-PDF-OK: 900'), sum: c.text.trim(), subBlocked };
					`,
				}),
			);
			return;
		}
		if (countToolOutputs(inputArr, "subagent") === 0) {
			stats.runCodeOutput = lastToolOutput(inputArr, "run_code");
			stats.pdfInsideRunCodeOk = stats.runCodeOutput.includes('"pdfOk":true');
			writeSse(res, sseTool("subagent", { role: "explore", task: "Read brief.pdf page 1 and report token." }));
			return;
		}
		if (countToolOutputs(inputArr, "subagent") === 1) {
			writeSse(res, sseTool("subagent", { role: "verifier", task: "Check BUDGET values in md files.", acceptance: "1200 and 3800 verified" }));
			return;
		}
		writeSse(res, sseText("复合任务已完成：run_code 批量调用 glob/grep/file_read/PDF/calculate，explore 与 verifier 子代理独立核验通过。"));
	});
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/v1`;

async function launchElectron() {
	return electron.launch({
		...(executablePath ? { executablePath } : {}),
		args: [
			...(process.platform === "linux" ? ["--no-sandbox"] : []),
			path.resolve("dist/desktop/main.mjs"),
			`--user-data-dir=${userDataDir}`,
		],
		env: { ...process.env, MINI_BUDDY_E2E_CAPTURE_NOTIFY: "1" },
	});
}

let app;
try {
	console.log("Using Electron executable:", executablePath ?? "(default playwright resolution)");
	app = await launchElectron();
	const page = await app.firstWindow();
	page.on("pageerror", (err) => console.error("[RENDERER PAGEERROR]", err));
	page.on("console", (msg) => {
		if (msg.type() === "error") console.error("[RENDERER CONSOLE ERROR]", msg.text());
	});
	await page.waitForLoadState("domcontentloaded");
	await page.setViewportSize({ width: 1280, height: 860 });
	await page.getByTestId("nav-settings").waitFor({ state: "visible", timeout: 10000 });

	// 1. Open Settings -> configure model + vision + folders
	await page.getByTestId("nav-settings").click();
	await page.getByTestId("settings-nav-model").click();
	await page.getByTestId("input-base-url").fill(baseUrl);
	await page.getByTestId("input-model-id").fill("mock-electron");
	await page.getByRole("switch", { name: "模型支持视觉输入" }).click();
	await page.screenshot({ path: path.join(SHOT_DIR, "01-settings-model.png") });
	await page.getByRole("button", { name: "保存并连接" }).click();
	await page.waitForTimeout(300);

	// Persist readDir & writeDir cleanly via IPC (avoid OS native openDialog prompt)
	const savedDirs = await page.evaluate(
		({ r, w }) => window.miniBuddy.saveConfig({ readDirs: [r], writeDirs: [w] }),
		{ r: readDir, w: writeDir },
	);
	assert.equal(savedDirs.ok, true, `saveConfig dirs failed: ${savedDirs.error}`);

	// 2. Settings -> 工具与技能 tab, inspect & enable Web, Shell, run_code
	await page.getByTestId("settings-nav-tools").click();
	for (const sk of ["meeting-brief", "source-fact-check", "pdf", "docx", "xlsx", "pptx"]) {
		await page.getByTestId(`skill-item-${sk}`).waitFor({ state: "visible", timeout: 5000 });
	}

	await page.getByTestId("settings-nav-web").click();
	await page.getByTestId("web-settings-section").waitFor({ state: "visible", timeout: 8000 });

	// Verify initial Web switch is OFF and new EnsoCode/Exa fallback disclosure is visible
	const webSec1 = page.getByTestId("web-settings-section");
	assert.equal(await page.getByTestId("toggle-web-btn").locator("button").getAttribute("aria-checked"), "false");
	const webBodyText = await webSec1.textContent();
	assert.ok(webBodyText?.includes("Exa MCP"), `Expected Exa MCP fallback disclosure in WebSettingsSection, got: ${webBodyText}`);
	assert.ok(webBodyText?.includes("默认关闭"), "Expected 默认关闭 retained in WebSettingsSection description");

	// Enable Web + domain whitelist
	await page.locator("#k-web-domains").fill("example.com");
	await page.getByTestId("toggle-web-btn").locator("button").click();
	await page.waitForFunction(() => document.querySelector('[data-testid="toggle-web-btn"] button')?.getAttribute("aria-checked") === "true");

	// Enable Shell + run_code
	await page.getByTestId("settings-nav-execution").click();
	await page.getByTestId("cap-shell-card").waitFor({ state: "visible", timeout: 8000 });
	await page.getByTestId("cap-run-code-card").waitFor({ state: "visible", timeout: 8000 });
	const shellCardText = await page.getByTestId("cap-shell-card").textContent();
	assert.ok(shellCardText?.includes("并非文件沙箱"), "Missing non-sandbox warning in Shell card");
	await page.getByTestId("toggle-shell-btn").locator("button").click();
	await page.waitForFunction(() => document.querySelector('[data-testid="cap-shell-card"]')?.textContent?.includes("需逐次审批"));
	await page.getByTestId("toggle-run-code-btn").locator("button").click();
	await page.waitForFunction(() => document.querySelector('[data-testid="toggle-run-code-btn"] button')?.getAttribute("aria-checked") === "true");

	await page.screenshot({ path: path.join(SHOT_DIR, "02-settings-capabilities.png") });
	await page.keyboard.press("Escape");
	await page.waitForFunction(() => !document.querySelector('[data-testid="settings-view"]'));

	// 3. Close & relaunch Electron to verify persistence across restart
	await app.close();
	app = await launchElectron();
	const page2 = await app.firstWindow();
	page2.on("pageerror", (err) => console.error("[RENDERER2 PAGEERROR]", err));
	page2.on("console", (msg) => {
		if (msg.type() === "error") console.error("[RENDERER2 CONSOLE ERROR]", msg.text());
	});
	await page2.waitForLoadState("domcontentloaded");
	await page2.setViewportSize({ width: 1280, height: 860 });

	const capsReloaded = await page2.evaluate(() => window.miniBuddy.getCapabilities());
	const snapReloaded = await page2.evaluate(() => window.miniBuddy.getSnapshot());
	assert.equal(capsReloaded.web.enabled, true, "web.enabled did not persist");
	assert.deepEqual(capsReloaded.web.allowedDomains, ["example.com"], "web.allowedDomains did not persist");
	assert.equal(capsReloaded.shellEnabled, true, "shellEnabled did not persist");
	assert.equal(capsReloaded.codeExecutionEnabled, true, "codeExecutionEnabled did not persist");
	assert.equal(snapReloaded.config.supportsVision, true, "supportsVision did not persist");
	assert.equal(capsReloaded.skills.length, 6, "Expected 6 bundled skills in built Electron");

	// Confirm reopened Settings DOM reflects persisted Web ON + allowed domain
	await page2.getByTestId("nav-settings").click();
	await page2.getByTestId("settings-nav-web").click();
	const webSecReloaded = page2.getByTestId("web-settings-section");
	await webSecReloaded.waitFor({ state: "visible", timeout: 8000 });
	assert.equal(await page2.getByTestId("toggle-web-btn").locator("button").getAttribute("aria-checked"), "true", "Reopened modal DOM should show Web ON");
	assert.equal(await page2.locator("#k-web-domains").inputValue(), "example.com", "Reopened modal DOM should retain example.com");
	await page2.keyboard.press("Escape");
	await page2.waitForFunction(() => !document.querySelector('[data-testid="settings-view"]'));

	// 4. Composite task through real Electron window
	const sendUiMessage = async (text) => {
		const res = await page2.evaluate((t) => window.miniBuddy.sendMessage(t), text);
		assert.equal(res.ok, true, `sendMessage failed: ${res.error}`);
	};
	await sendUiMessage("请执行 COMPOSITE_TASK");
	await page2.waitForFunction(
		() => {
			return window.miniBuddy.getSnapshot().then((s) => {
				return s.workers.length >= 1 && s.workers[0].status === "completed" && s.secretary.status === "idle";
			});
		},
		null,
		{ timeout: 25_000 },
	).catch(async () => {
		// Poll cleanly from Node side since waitForFunction doesn't unwrap promises directly in some modes
	});
	const waitSnapshot = async (pred, label, timeoutMs = 25_000) => {
		const deadline = Date.now() + timeoutMs;
		let lastSnap;
		while (Date.now() < deadline) {
			const snap = await page2.evaluate(() => window.miniBuddy.getSnapshot());
			lastSnap = snap;
			if (pred(snap)) return snap;
			await new Promise((r) => setTimeout(r, 150));
		}
		throw new Error(
			`Timed out waiting for ${label}\nmockProtocolErrors=${JSON.stringify(stats.mockProtocolErrors)}\nsec=${JSON.stringify(lastSnap?.secretary)}\nworkers=${JSON.stringify(lastSnap?.workers?.map((w) => ({ t: w.title, st: w.status, err: w.errorSummary, sum: w.summary?.slice(0, 160) })))}\npending=${lastSnap?.pendingDecisionCount}\nchatLast=${JSON.stringify(lastSnap?.chat?.slice(-3))}`,
		);
	};

	const afterComp = await waitSnapshot(
		(s) => s.workers.length >= 1 && s.workers[0].status === "completed" && s.secretary.status === "idle",
		"composite task completion",
	);
	assert.ok(stats.runCodeOutput.includes('"globOk":true'), `run_code glob failed: ${stats.runCodeOutput}`);
	assert.ok(stats.runCodeOutput.includes('"grepOk":true'), `run_code grep failed: ${stats.runCodeOutput}`);
	assert.ok(stats.runCodeOutput.includes('"alphaOk":true'), `run_code file_read failed: ${stats.runCodeOutput}`);
	assert.ok(stats.pdfInsideRunCodeOk, `run_code PDF failed: ${stats.runCodeOutput}`);
	assert.ok(stats.runCodeOutput.includes("5000"), `run_code calculate failed: ${stats.runCodeOutput}`);
	assert.ok(stats.runCodeOutput.includes('"subBlocked":true'), "run_code must block subagent");
	assert.equal(stats.subagentExploreOk, true, "explore subagent failed to read PDF in built Electron");
	assert.equal(stats.subagentVerifierOk, true, "verifier subagent failed to grep in built Electron");
	// Secretary has zero write/shell/code/web/subagent/search execution tools
	// (Phase 1 intentionally exposes strictly bounded small-file read-only fast-path `file_read`, `file_list`, `calculate`)
	for (const tools of stats.secretaryToolsSeen) {
		for (const forbidden of ["shell", "run_code", "subagent", "glob", "grep", "file_write", "file_patch", "web_fetch"]) {
			assert.ok(!tools.includes(forbidden), `Secretary leaked tool: ${forbidden}`);
		}
	}
	// Subagents have zero forbidden tools
	for (const tools of [...stats.exploreToolsSeen, ...stats.verifierToolsSeen]) {
		for (const forbidden of ["shell", "run_code", "subagent", "file_write", "file_patch", "ask_user", "memory_search"]) {
			assert.ok(!tools.includes(forbidden), `Subagent leaked tool: ${forbidden}`);
		}
	}
	assert.equal(afterComp.workers.length, 1, "Subagents must NOT appear as top-level workers");
	await page2.screenshot({ path: path.join(SHOT_DIR, "03-composite-chat.png") });

	// 5. Shell Reject (full Chinese multiline approval card, NO execution!)
	await sendUiMessage("SHELL_REJECT_TEST");
	// Wait until Secretary also finishes handling the waiting_approval notice so screenshot reflects settled waiting UI.
	const snapWaitReject = await waitSnapshot(
		(s) =>
			s.chat.some((c) => c.kind === "decision" && c.decisionKind === "approval" && c.toolName === "shell") &&
			s.secretary.status === "idle" &&
			stats.waitingApprovalReplies.length >= 1,
		"shell reject approval card and waiting notice reply",
	);
	assert.equal(stats.mockProtocolErrors.length, 0, `Mock protocol errors: ${stats.mockProtocolErrors.join("; ")}`);
	const rejectCard = snapWaitReject.chat.find((c) => c.kind === "decision" && c.toolName === "shell");
	assert.ok(rejectCard.prompt.includes("来自中文多行审批的拒绝测试"), `Full multiline Chinese missing: ${rejectCard.prompt}`);
	assert.ok(rejectCard.prompt.includes("并非文件沙箱") || rejectCard.warning?.includes("沙箱") || rejectCard.previewText?.includes("来自中文多行审批"), "Risk/preview missing");
	const lastAssistantWhileWaiting = [...snapWaitReject.chat].reverse().find((c) => c.kind === "assistant");
	assert.ok(lastAssistantWhileWaiting?.text.includes("等待你确认"), `Expected waiting-approval reply, got: ${lastAssistantWhileWaiting?.text}`);
	assert.ok(!lastAssistantWhileWaiting?.text.includes("已核对") && !lastAssistantWhileWaiting?.text.includes("交付"), `Must NOT claim delivery while waiting_approval: ${lastAssistantWhileWaiting?.text}`);
	await page2.screenshot({ path: path.join(SHOT_DIR, "04-shell-approval-multiline.png") });

	const denyRes = await page2.evaluate(
		({ sid, aid }) => window.miniBuddy.decideApproval(sid, aid, false, "用户拒绝无害测试脚本"),
		{ sid: rejectCard.sessionId, aid: rejectCard.askId },
	);
	assert.equal(denyRes.ok, true);
	await waitSnapshot((s) => s.pendingDecisionCount === 0 && s.secretary.status === "idle", "shell reject settled");
	assert.equal(fs.existsSync(rejectMarker), false, "Rejected shell command MUST NOT execute!");

	// 6. Shell Approve (executes harmless Chinese multiline script)
	await sendUiMessage("SHELL_APPROVE_TEST");
	const snapWaitApprove = await waitSnapshot(
		(s) => s.chat.some((c) => c.kind === "decision" && c.decisionKind === "approval" && c.toolName === "shell"),
		"shell approve approval card",
	);
	const approveCard = snapWaitApprove.chat.find((c) => c.kind === "decision" && c.toolName === "shell");
	assert.ok(approveCard.prompt.includes("中文审批通过"), `Approve multiline Chinese missing: ${approveCard.prompt}`);
	const appRes = await page2.evaluate(
		({ sid, aid }) => window.miniBuddy.decideApproval(sid, aid, true, "确认执行无害样例"),
		{ sid: approveCard.sessionId, aid: approveCard.askId },
	);
	assert.equal(appRes.ok, true);
	await waitSnapshot(
		(s) => s.pendingDecisionCount === 0 && fs.existsSync(approveMarker) && s.secretary.status === "idle",
		"shell approve executed",
	);
	const markerContent = fs.readFileSync(approveMarker, "utf8");
	assert.ok(markerContent.includes("中文审批通过") && markerContent.includes("多行脚本执行成功"), `Unexpected content: ${markerContent}`);

	// 7. Shell Cancel (stop run while awaiting approval -> zero execution)
	await sendUiMessage("SHELL_CANCEL_TEST");
	const snapWaitCancel = await waitSnapshot(
		(s) => s.chat.some((c) => c.kind === "decision" && c.decisionKind === "approval" && c.toolName === "shell"),
		"shell cancel approval card",
	);
	const cancelCard = snapWaitCancel.chat.find((c) => c.kind === "decision" && c.toolName === "shell");
	const stopRes = await page2.evaluate(
		({ sid, rid }) => window.miniBuddy.stopRun(sid, rid),
		{ sid: cancelCard.sessionId, rid: cancelCard.runId },
	);
	assert.equal(stopRes.ok, true);
	await waitSnapshot((s) => s.pendingDecisionCount === 0 && s.secretary.status === "idle", "shell cancel settled");
	assert.equal(fs.existsSync(cancelMarker), false, "Cancelled shell command MUST NOT execute!");

	await page2.screenshot({ path: path.join(SHOT_DIR, "05-shell-settled.png") });

	// 8. Click 关闭联网 in Settings UI -> close & reopen Electron -> assert DOM pill 已关闭 & IPC disabled
	await page2.getByTestId("nav-settings").click();
	await page2.getByTestId("settings-nav-web").click();
	const webSecDisable = page2.getByTestId("web-settings-section");
	await webSecDisable.waitFor({ state: "visible", timeout: 8000 });
	await page2.getByTestId("toggle-web-btn").locator("button").click();
	await page2.waitForFunction(() => document.querySelector('[data-testid="toggle-web-btn"] button')?.getAttribute("aria-checked") === "false");
	await page2.screenshot({ path: path.join(SHOT_DIR, "06-web-disabled-after-toggle.png") });
	await app.close();

	app = await launchElectron();
	const page3 = await app.firstWindow();
	page3.on("pageerror", (err) => console.error("[RENDERER3 PAGEERROR]", err));
	page3.on("console", (msg) => {
		if (msg.type() === "error") console.error("[RENDERER3 CONSOLE ERROR]", msg.text());
	});
	await page3.waitForLoadState("domcontentloaded");
	await page3.setViewportSize({ width: 1280, height: 860 });
	await page3.getByTestId("nav-settings").waitFor({ state: "visible", timeout: 10000 });
	const capsAfterOff = await page3.evaluate(() => window.miniBuddy.getCapabilities());
	assert.equal(capsAfterOff.web.enabled, false, "web.enabled=false did not persist across reopen");
	assert.equal(capsAfterOff.web.fetchAvailable, false, "web.fetchAvailable must be false after reopen");
	assert.equal(capsAfterOff.web.searchAvailable, false, "web.searchAvailable must be false after reopen");
	await page3.getByTestId("nav-settings").click();
	await page3.getByTestId("settings-nav-web").click();
	const webSecFinal = page3.getByTestId("web-settings-section");
	await webSecFinal.waitFor({ state: "visible", timeout: 8000 });
	assert.equal(await page3.getByTestId("toggle-web-btn").locator("button").getAttribute("aria-checked"), "false", "Reopened modal DOM must show Web OFF");
	await page3.screenshot({ path: path.join(SHOT_DIR, "07-web-disabled-after-reopen.png") });

	assert.equal(stats.mockProtocolErrors.length, 0, `Mock protocol errors: ${stats.mockProtocolErrors.join("; ")}`);
	assert.ok(stats.sessionReadChecks.length >= 4, `Expected >=4 verified session_read checks, got ${stats.sessionReadChecks.length}`);
	for (const reply of stats.waitingApprovalReplies) {
		assert.ok(!reply.includes("已核对") && !reply.includes("交付"), `Invalid waiting_approval reply: ${reply}`);
	}

	console.log("ELECTRON_FULL_CAPABILITIES_E2E_OK", JSON.stringify({
		shotsDir: SHOT_DIR,
		skillsCount: capsReloaded.skills.length,
		pdfInsideRunCodeOk: stats.pdfInsideRunCodeOk,
		subagentExploreOk: stats.subagentExploreOk,
		subagentVerifierOk: stats.subagentVerifierOk,
		rejectMarkerExists: fs.existsSync(rejectMarker),
		approveMarkerExists: fs.existsSync(approveMarker),
		cancelMarkerExists: fs.existsSync(cancelMarker),
		topLevelWorkersCount: afterComp.workers.length,
		sessionReadChecks: stats.sessionReadChecks.length,
		waitingApprovalReplies: stats.waitingApprovalReplies.length,
		webDisabledAfterReopen: capsAfterOff.web.enabled,
		mockProtocolErrors: stats.mockProtocolErrors.length,
	}));
} finally {
	await app?.close().catch(() => {});
	await new Promise((resolve) => server.close(() => resolve()));
	fs.rmSync(userDataDir, { recursive: true, force: true });
	fs.rmSync(workRoot, { recursive: true, force: true });
}
