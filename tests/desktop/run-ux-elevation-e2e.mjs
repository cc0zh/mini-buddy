import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-ux-elev-data-"));
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-ux-elev-work-"));
const screenshotDir = process.env.MB_E2E_SCREENSHOT_DIR?.trim() || "";

if (screenshotDir) {
	fs.mkdirSync(screenshotDir, { recursive: true });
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
		if (item.delayMs) setTimeout(pump, item.delayMs);
		else setImmediate(pump);
	};
	pump();
}

function buildTextResponse(text, usage) {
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
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text.slice(0, split), delayMs: 25 },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text.slice(split), delayMs: 15 },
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
				usage,
			},
		},
	];
}

const LONG_TS_CODE_LINES = Array.from({ length: 34 }, (_, idx) => {
	const n = idx + 1;
	if (n === 1) return "export interface ContextBudgetSnapshot {";
	if (n === 2) return "\treadonly sessionId: string;";
	if (n === 3) return "\treadonly inputTokens: number;";
	if (n === 4) return "\treadonly outputTokens: number;";
	if (n === 5) return "\treadonly cacheReadTokens: number;";
	if (n === 6) return "}";
	if (n === 7) return "";
	if (n === 8) return "export function formatTokenUtilization(used: number, windowSize: number): string {";
	if (n === 9) return "\tif (windowSize <= 0) return `${used} tok`;";
	if (n === 10) return "\tconst pct = Math.min(100, Math.round((used / windowSize) * 100));";
	if (n === 11) return "\treturn `${used.toLocaleString()} / ${windowSize.toLocaleString()} (${pct}%)`;";
	if (n === 12) return "}";
	if (n === 34) return "export const READY = true;";
	return `export const STEP_${n} = "pipeline-stage-${n}-very-long-identifier-for-word-wrap-verification-check";`;
}).join("\n");

const TURN_1_REPLY = `这是第一轮架构摘要，包含一段可引用分析与超过 24 行的 TypeScript 代码块，方便验证粘性头部、自动折叠、换行切换和一键复制：

\`\`\`typescript
${LONG_TS_CODE_LINES}
\`\`\`

核心结论：保持 Secretary 与 Worker 的严格职责隔离，并确保所有上下文用量均来自真实模型回报。`;

const TURN_2_REPLY = `第二轮补充说明：我们已经核对了侧栏代码预览与 Diff 视图的工具栏布局。

- 支持行号显示开关（Line Numbers）
- 支持自动换行开关（Word Wrap）
- 支持文件内查找、匹配计数与高亮跳转
- Diff 视图顶部提供增删统计与一键复制 Diff

你可以在上方任意回复中选中文字，点击浮动的“引用”按钮直接插入引用块到输入框。`;

const TURN_3_REPLY = `第三轮确认完成：长对话导航支持 \`Alt+↑\` / \`Alt+↓\` 按轮次跳转，以及右下角紧凑导航组与回到底部按钮。

以下是一段较长的说明文本，用于确保消息流产生垂直滚动区域，从而验证向上滚动后“回到底部”按钮的出现与点击回归行为。

1. 保持视觉层级克制，浅色与深色主题维持一致的对比度。
2. 模态框打开时依然严格隐藏原生嵌入式浏览器视图，杜绝穿透。
3. 所有上下文指标均基于真实 \`usage\` 数据展示，不做任何估算伪造。`;

async function startMockLlmServer() {
	let turnCounter = 0;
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
			const allText = JSON.stringify(body.input ?? []);
			// Handle manual compaction summary request cleanly if triggered
			if (allText.includes("增量摘要") || allText.includes("摘要") && body.tools === undefined) {
				writeSseResponses(
					res,
					buildTextResponse("已整理较早对话历史摘要：确认了上下文计量、代码折叠与预览工具栏需求。", {
						input_tokens: 920,
						output_tokens: 140,
						total_tokens: 1060,
					}),
				);
				return;
			}
			turnCounter++;
			if (turnCounter === 1) {
				writeSseResponses(
					res,
					buildTextResponse(TURN_1_REPLY, {
						input_tokens: 1840,
						output_tokens: 420,
						total_tokens: 2260,
						input_tokens_details: { cached_tokens: 320 },
					}),
				);
				return;
			}
			if (turnCounter === 2) {
				writeSseResponses(
					res,
					buildTextResponse(TURN_2_REPLY, {
						input_tokens: 3120,
						output_tokens: 510,
						total_tokens: 3630,
						input_tokens_details: { cached_tokens: 640 },
					}),
				);
				return;
			}
			writeSseResponses(
				res,
				buildTextResponse(TURN_3_REPLY, {
					input_tokens: 4480,
					output_tokens: 390,
					total_tokens: 4870,
					input_tokens_details: { cached_tokens: 960 },
				}),
			);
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

	// Seed desktop config in Light theme with authorized readDir + live watcher enabled
	fs.writeFileSync(
		path.join(userDataDir, "desktop-config.json"),
		JSON.stringify(
			{
				baseUrl: mock.baseUrl,
				modelId: "gpt-4o",
				authMode: "none",
				theme: "light",
				readDirs: [workDir],
				writeDirs: [],
				fileWatcherEnabled: true,
				browserEnabled: true,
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
	await page.waitForLoadState("domcontentloaded");
	await page.setViewportSize({ width: 1320, height: 840 });

	// Wait for composer to be ready
	const composerInput = page.getByTestId("composer-input");
	await composerInput.waitFor({ state: "visible", timeout: 12_000 });

	// ── Feature 1 (Empty State): Context Meter before any turns ───────────────
	const ctxTrigger = page.getByTestId("context-meter-trigger");
	await ctxTrigger.waitFor({ state: "visible", timeout: 8_000 });
	assert.ok(
		(await ctxTrigger.textContent())?.includes("暂无用量"),
		`Expected empty context meter label, got: ${await ctxTrigger.textContent()}`,
	);
	await ctxTrigger.click();
	await page.getByTestId("context-meter-popover").waitFor({ state: "visible", timeout: 5_000 });
	await page.getByTestId("ctx-empty-state").waitFor({ state: "visible", timeout: 5_000 });
	assert.equal(
		await page.getByTestId("btn-compact-context").isDisabled(),
		true,
		"Expected compact button to be disabled when no history exists",
	);
	// Close popover with Escape
	await page.keyboard.press("Escape");
	await page.getByTestId("context-meter-popover").waitFor({ state: "hidden", timeout: 5_000 });

	// ── Send 3 turns to exercise usage meter, code block ergonomics, quote, nav ─
	const sendTurn = async (text, expectedAssistantCount) => {
		await composerInput.fill(text);
		await page.getByTestId("btn-send").click();
		await page.waitForFunction(
			(count) => {
				const msgs = document.querySelectorAll(".k-row.is-assistant:not(.is-streaming)");
				const streaming = document.querySelector('[data-testid="streaming-preview"]');
				return msgs.length >= count && !streaming;
			},
			expectedAssistantCount,
			{ timeout: 15_000 },
		);
		await page.waitForTimeout(300);
	};

	await sendTurn("请给出上下文预算格式化示例（超过 24 行）与核心隔离结论。", 1);

	// ── Feature 2: Code Block Ergonomics ─────────────────────────────────────
	const codeBlock = page.getByTestId("md-code-block").first();
	await codeBlock.waitFor({ state: "visible", timeout: 10_000 });
	const codeHead = codeBlock.getByTestId("code-sticky-head");
	const headText = await codeHead.textContent();
	assert.ok(headText?.toLowerCase().includes("typescript"), `Expected typescript label in header, got: ${headText}`);
	assert.ok(headText?.includes("34 行"), `Expected 34 行 in header, got: ${headText}`);
	assert.equal(await codeBlock.getAttribute("data-folded"), "true", "Expected >24 line code block folded by default");
	assert.equal(await codeBlock.getAttribute("data-wrapped"), "false", "Expected code block unwrapped by default");

	// Expand via bottom fade bar
	const expandBtn = codeBlock.getByTestId("code-btn-expand-more");
	await expandBtn.waitFor({ state: "visible", timeout: 5_000 });
	await expandBtn.click();
	assert.equal(await codeBlock.getAttribute("data-folded"), "false", "Expected code block expanded after click");

	// Toggle wrap
	await codeBlock.getByTestId("code-btn-wrap").click();
	assert.equal(await codeBlock.getAttribute("data-wrapped"), "true", "Expected code block wrapped after toggle");

	// Copy button feedback
	await codeBlock.getByTestId("code-btn-copy").click();
	await page.waitForFunction(
		() => document.querySelector('[data-testid="code-btn-copy"]')?.textContent?.includes("已复制"),
		undefined,
		{ timeout: 5_000 },
	);

	// Fold back so screenshot shows clean folded state with expand bar
	await codeBlock.getByTestId("code-btn-fold").click();
	assert.equal(await codeBlock.getAttribute("data-folded"), "true");

	// ── Send turns 2 and 3 for real usage progression & long-conversation nav ─
	await sendTurn("请总结侧栏预览与 Diff 视图的新增工具栏能力。", 2);
	await sendTurn("请确认长对话导航快捷键与视觉对比度规范。", 3);

	// ── Feature 1 (Populated State): Context Meter shows real reported usage ──
	await page.waitForFunction(
		() => {
			const el = document.querySelector('[data-testid="context-meter-trigger"]');
			return Boolean(el && el.textContent && !el.textContent.includes("暂无用量"));
		},
		undefined,
		{ timeout: 8_000 },
	);
	await ctxTrigger.click();
	await page.getByTestId("context-meter-popover").waitFor({ state: "visible", timeout: 5_000 });
	const lastInputText = await page.getByTestId("ctx-last-input").textContent();
	const lastOutputText = await page.getByTestId("ctx-last-output").textContent();
	const totalTokensText = await page.getByTestId("ctx-total-tokens").textContent();
	assert.ok(lastInputText && lastInputText !== "0", `Expected real reported input tokens, got: ${lastInputText}`);
	assert.ok(lastOutputText && lastOutputText !== "0", `Expected real reported output tokens, got: ${lastOutputText}`);
	assert.ok(totalTokensText && totalTokensText !== "0", `Expected real reported total tokens, got: ${totalTokensText}`);

	if (screenshotDir) {
		await page.screenshot({ path: path.join(screenshotDir, "ux-chat-light.png") });
	}

	// Close popover
	await page.keyboard.press("Escape");
	await page.getByTestId("context-meter-popover").waitFor({ state: "hidden", timeout: 5_000 });

	// ── Feature 3: Quote Selection in Chat ────────────────────────────────────
	await page.evaluate(() => {
		const bodies = document.querySelectorAll(".k-assistant-body");
		const target = bodies[bodies.length - 1];
		if (!target) throw new Error("No assistant body found");
		const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
		let textNode = null;
		while (walker.nextNode()) {
			const node = walker.currentNode;
			if (node.textContent && node.textContent.includes("长对话导航")) {
				textNode = node;
				break;
			}
		}
		if (!textNode) throw new Error("Target quote text node not found");
		const text = textNode.textContent;
		const start = text.indexOf("长对话导航");
		const range = document.createRange();
		range.setStart(textNode, start);
		range.setEnd(textNode, Math.min(text.length, start + 14));
		const sel = window.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		document.dispatchEvent(new Event("selectionchange"));
		target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
	});

	const quotePill = page.getByTestId("quote-selection-pill");
	await quotePill.waitFor({ state: "visible", timeout: 5_000 });
	await quotePill.click();
	const composerVal = await composerInput.inputValue();
	assert.ok(composerVal.includes("> 长对话导航"), `Expected quoted markdown in composer, got: ${composerVal}`);
	const isComposerFocused = await page.evaluate(
		() => document.activeElement?.getAttribute("data-testid") === "composer-input",
	);
	assert.equal(isComposerFocused, true, "Expected composer input to be focused after quoting");
	// Clear composer draft
	await composerInput.fill("");

	// ── Feature 4: Long-Conversation Navigation ──────────────────────────────
	await page.getByTestId("chat-nav-cluster").waitFor({ state: "visible", timeout: 5_000 });
	await page.getByTestId("btn-nav-prev-turn").waitFor({ state: "visible", timeout: 5_000 });
	await page.getByTestId("btn-nav-next-turn").waitFor({ state: "visible", timeout: 5_000 });

	// Scroll to top so scroll-to-bottom button appears
	await page.evaluate(() => {
		const el = document.querySelector(".k-thread-scroll");
		if (el) {
			el.scrollTop = 0;
			el.dispatchEvent(new Event("scroll"));
		}
	});
	// Verify Alt+ArrowDown and prev/next turn buttons work without error
	await page.keyboard.press("Alt+ArrowDown");
	await page.waitForTimeout(150);
	await page.getByTestId("btn-nav-prev-turn").click();
	await page.waitForTimeout(150);
	const scrollBtn = page.getByTestId("btn-scroll-bottom");
	if (await scrollBtn.isVisible()) {
		await scrollBtn.click();
		await page.waitForTimeout(200);
	}

	// ── Feature 5: Preview & Diff Toolbar Polish ─────────────────────────────
	await page.getByTestId("btn-workspace-activity").click();
	await page.getByTestId("workspace-activity-pane").waitFor({ state: "visible", timeout: 8_000 });

	fs.writeFileSync(
		path.join(workDir, "budget-meter.ts"),
		`export interface UsageBreakdown {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	contextWindow?: number;
}

export function computeUtilization(usage: UsageBreakdown): number | null {
	if (!usage.contextWindow || usage.contextWindow <= 0) return null;
	const promptTotal = usage.inputTokens + usage.cacheReadTokens;
	return Math.min(1, promptTotal / usage.contextWindow);
}

export function describeUtilization(usage: UsageBreakdown): string {
	const ratio = computeUtilization(usage);
	if (ratio === null) return "unknown";
	return \`\${Math.round(ratio * 100)}% used (contextWindow=\${usage.contextWindow})\`;
}
`,
	);

	fs.writeFileSync(
		path.join(workDir, "surface-polish.diff"),
		`--- a/src/desktop/renderer/styles/tokens.css
+++ b/src/desktop/renderer/styles/tokens.css
@@ -12,6 +12,8 @@
 	--bg-subtle: #f4f5f7;
-	--border-subtle: rgba(15, 23, 42, 0.08);
+	--border-subtle: rgba(15, 23, 42, 0.09);
+	--border-strong: rgba(15, 23, 42, 0.16);
 	--shadow-popover: 0 12px 32px rgba(15, 23, 42, 0.12);
 }
`,
	);

	await page.getByTestId("watcher-preview-budget-meter.ts").waitFor({ state: "visible", timeout: 10_000 });
	await page.getByTestId("watcher-preview-surface-polish.diff").waitFor({ state: "visible", timeout: 10_000 });

	// Open Code/Text Preview
	await page.getByTestId("watcher-preview-budget-meter.ts").click();
	await page.getByTestId("code-text-preview").waitFor({ state: "visible", timeout: 8_000 });
	const codeSurface = page.getByTestId("preview-code-surface");
	assert.equal(await codeSurface.getAttribute("data-linenumbers"), "true");
	assert.equal(await codeSurface.getAttribute("data-wrap"), "false");

	// Toggle line numbers & wrap
	await page.getByTestId("preview-btn-linenumbers").click();
	assert.equal(await codeSurface.getAttribute("data-linenumbers"), "false");
	await page.getByTestId("preview-btn-linenumbers").click();
	assert.equal(await codeSurface.getAttribute("data-linenumbers"), "true");

	await page.getByTestId("preview-btn-wrap").click();
	assert.equal(await codeSurface.getAttribute("data-wrap"), "true");

	// In-file search with match count & prev/next highlight
	const searchInput = page.getByTestId("preview-search-input");
	await searchInput.fill("contextWindow");
	const searchCount = page.getByTestId("preview-search-count");
	await searchCount.waitFor({ state: "visible", timeout: 5_000 });
	const countText1 = await searchCount.textContent();
	assert.ok(countText1?.startsWith("1/"), `Expected match counter starting with '1/', got: ${countText1}`);
	await page.getByTestId("preview-search-next").click();
	const countText2 = await searchCount.textContent();
	assert.ok(countText2?.startsWith("2/"), `Expected match counter advancing to '2/', got: ${countText2}`);

	if (screenshotDir) {
		await page.screenshot({ path: path.join(screenshotDir, "ux-preview-code-light.png") });
	}

	// Switch to Dark Theme and capture Dark screenshots of Chat + Code Preview + Diff View
	await page.evaluate(async () => {
		await window.miniBuddy.saveConfig({ theme: "dark" });
	});
	await page.waitForFunction(() => document.documentElement.dataset.theme === "dark", undefined, { timeout: 8_000 });
	await page.waitForTimeout(200);

	if (screenshotDir) {
		await page.screenshot({ path: path.join(screenshotDir, "ux-preview-code-dark.png") });
	}

	// Open Diff Preview in Dark Theme and verify Diff summary bar + Copy Diff
	await page.getByTestId("btn-workspace-activity").click();
	await page.getByTestId("watcher-preview-surface-polish.diff").click();
	await page.getByTestId("diff-view").waitFor({ state: "visible", timeout: 8_000 });
	await page.getByTestId("diff-summary-bar").waitFor({ state: "visible", timeout: 5_000 });
	assert.equal(await page.getByTestId("diff-add-count").textContent(), "+2");
	assert.equal(await page.getByTestId("diff-del-count").textContent(), "-1");
	await page.getByTestId("btn-copy-diff").click();
	await page.waitForFunction(
		() => document.querySelector('[data-testid="btn-copy-diff"]')?.textContent?.includes("已复制"),
		undefined,
		{ timeout: 5_000 },
	);

	if (screenshotDir) {
		// Open context meter popover in dark mode too so we inspect dark popover + diff side-by-side
		await ctxTrigger.click();
		await page.getByTestId("context-meter-popover").waitFor({ state: "visible", timeout: 5_000 });
		await page.screenshot({ path: path.join(screenshotDir, "ux-diff-context-dark.png") });
		await page.keyboard.press("Escape");
	}

	console.log("UX_ELEVATION_E2E_OK");
} finally {
	if (electronApp) {
		await electronApp.close().catch(() => {});
	}
	if (mockServer) {
		await new Promise((resolve) => mockServer.close(() => resolve()));
	}
	fs.rmSync(userDataDir, { recursive: true, force: true });
	fs.rmSync(workDir, { recursive: true, force: true });
}
