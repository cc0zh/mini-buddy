import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSecretaryHost } from "../src/host/secretary-host.ts";
import { createModelRegistry } from "../src/model/index.ts";
import { createRedactor } from "../src/runtime/index.ts";
import {
	BrowserSessionManager,
	createBrowserTool,
	detectBrowserAvailability,
	validateBrowserNavigationUrl,
} from "../src/tools/browser.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

type TestModel = Parameters<typeof openSecretaryHost>[0]["modelBundle"]["model"];

function fakeModel(): TestModel {
	return {
		id: "test-model",
		name: "test-model",
		provider: "openai-compatible",
		api: "openai-responses",
		baseUrl: "http://127.0.0.1:9/v1",
		contextWindow: 128_000,
		maxTokens: 4_096,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

describe("Phase 3: Playwright browser automation (Worker-only)", () => {
	it("enforces URL scheme, SSRF/loopback, and domain allowlist validation", async () => {
		expect((await validateBrowserNavigationUrl("file:///etc/passwd")).ok).toBe(false);
		expect((await validateBrowserNavigationUrl("javascript:alert(1)")).ok).toBe(false);
		expect((await validateBrowserNavigationUrl("data:text/html,<h1>x</h1>")).ok).toBe(false);
		expect((await validateBrowserNavigationUrl("http://127.0.0.1:8080/admin")).ok).toBe(false);
		expect((await validateBrowserNavigationUrl("http://localhost:3000/")).ok).toBe(false);
		expect((await validateBrowserNavigationUrl("http://169.254.169.254/latest/meta-data")).ok).toBe(false);

		const blockedDomain = await validateBrowserNavigationUrl("https://evil.example.org/", {
			allowedDomains: ["docs.example.com"],
		});
		expect(blockedDomain.ok).toBe(false);
		if (!blockedDomain.ok) {
			expect(blockedDomain.message).toContain("allowed domain");
		}
	});

	it("strictly isolates browser tool to Worker only and never exposes it to Secretary", async () => {
		const workspace = makeTempDir("mb-browser-isolation-");
		const dbPath = path.join(makeTempDir("mb-browser-db-"), "test.sqlite");
		const models = createModelRegistry({ env: {} });
		const host = await openSecretaryHost({
			dbPath,
			sessionId: "sec-browser-1",
			modelBundle: { models, model: fakeModel(), authSource: "test" },
			allowDirs: [workspace],
			allowWriteDirs: [],
			enableBrowser: true,
			allowDomains: ["example.com"],
		});
		try {
			const secSession = host.runtime.getSession("sec-browser-1");
			expect(secSession?.role).toBe("secretary");
			expect(secSession?.systemPrompt).toContain("browser");

			// Secretary bindings must NEVER contain browser, shell, or file_read.
			const secBinding = (
				host.runtime as unknown as { bindings: Map<string, { tools?: Array<{ tool: { name: string } }> }> }
			).bindings.get("sec-browser-1");
			const secToolNames = (secBinding?.tools ?? []).map((t) => t.tool.name);
			expect(secToolNames).not.toContain("browser");
			expect(secToolNames).not.toContain("shell");
			expect(secToolNames).not.toContain("file_read");

			// Worker tool list must include browser.
			const workerBinding = (
				host.coordinator as unknown as {
					createWorkerBinding: () => { tools?: Array<{ name?: string; tool?: { name: string } }> };
				}
			).createWorkerBinding();
			const workerToolNames = (workerBinding.tools ?? []).map((t) => t.name ?? t.tool?.name ?? "");
			expect(workerToolNames).toContain("browser");
		} finally {
			await host.close();
		}
	});

	it("does not expose browser tool when enableBrowser is false", async () => {
		const workspace = makeTempDir("mb-browser-disabled-");
		const dbPath = path.join(makeTempDir("mb-browser-db-off-"), "test.sqlite");
		const models = createModelRegistry({ env: {} });
		const host = await openSecretaryHost({
			dbPath,
			sessionId: "sec-browser-off",
			modelBundle: { models, model: fakeModel(), authSource: "test" },
			allowDirs: [workspace],
			allowWriteDirs: [],
			enableBrowser: false,
		});
		try {
			const secBinding = (
				host.runtime as unknown as { bindings: Map<string, { tools?: Array<{ tool: { name: string } }> }> }
			).bindings.get("sec-browser-off");
			const secToolNames = (secBinding?.tools ?? []).map((t) => t.tool.name);
			expect(secToolNames).not.toContain("browser");
			const workerBinding = (
				host.coordinator as unknown as {
					createWorkerBinding: () => { tools?: Array<{ name?: string; tool?: { name: string } }> };
				}
			).createWorkerBinding();
			const workerToolNames = (workerBinding.tools ?? []).map((t) => t.name ?? t.tool?.name ?? "");
			expect(workerToolNames).not.toContain("browser");
		} finally {
			await host.close();
		}
	});

	it("handles missing Chromium binary gracefully without crashing and keeps launch lazy", async () => {
		const workspace = makeTempDir("mb-browser-missing-");
		const manager = new BrowserSessionManager({
			executablePath: path.join(workspace, "nonexistent-chrome-bin"),
			allowLoopbackForTest: true,
		});
		expect(manager.getLaunchCount()).toBe(0);
		expect(manager.isRunning()).toBe(false);

		const tool = createBrowserTool({
			enabled: true,
			manager,
		});
		const res = await tool.execute("call-1", { action: "navigate", url: "http://127.0.0.1:9999/" });
		expect(res.isError).toBe(true);
		const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		expect(text).toContain("BROWSER_UNAVAILABLE");
		expect(manager.isRunning()).toBe(false);
		await manager.close();
	});

	it("drives real headless Chromium against a local fixture page with redaction, screenshot, and idle teardown", async () => {
		const availability = await detectBrowserAvailability();
		expect(availability.available).toBe(true);

		const secretToken = "sk-phase3-browser-secret-9876543210";
		const server = http.createServer((req, res) => {
			if (req.url === "/submitted") {
				res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
				res.end("<html><head><title>Submitted</title></head><body><h1>Done</h1><p>Form received</p></body></html>");
				return;
			}
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(`<!doctype html>
<html>
<head><title>Phase 3 Fixture</title></head>
<body>
  <h1>Welcome to Phase 3</h1>
  <p>Secret value: ${secretToken}</p>
  <a href="/submitted">Go Submitted</a>
  <form id="demo-form">
    <input id="name-input" type="text" placeholder="Your name" />
    <button id="submit-btn" type="button" onclick="document.getElementById('status').textContent = 'Hello ' + document.getElementById('name-input').value">Submit</button>
  </form>
  <div id="status">Idle</div>
</body>
</html>`);
		});

		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		const baseUrl = `http://127.0.0.1:${port}`;

		const redactor = createRedactor([secretToken]);

		const manager = new BrowserSessionManager({
			allowLoopbackForTest: true,
			idleTimeoutMs: 250,
		});
		const tool = createBrowserTool({
			enabled: true,
			manager,
			supportsImage: () => true,
			redactText: (t, max) => redactor.text(t, max),
		});

		try {
			// Lazy: no browser launched yet.
			expect(manager.getLaunchCount()).toBe(0);

			// 1. Navigate
			const navRes = await tool.execute("call-nav", { action: "navigate", url: baseUrl });
			expect(navRes.isError).toBeFalsy();
			expect(manager.getLaunchCount()).toBe(1);
			expect(manager.isRunning()).toBe(true);
			const navText = navRes.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
			expect(navText).toContain("Phase 3 Fixture");
			expect(navText).not.toContain(secretToken);

			// 2. Extract text (redacted), links, and structure
			const textRes = await tool.execute("call-text", { action: "extract", mode: "text" });
			expect(textRes.isError).toBeFalsy();
			const extractedText = textRes.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
			expect(extractedText).toContain("Welcome to Phase 3");
			expect(extractedText).not.toContain(secretToken);

			const linksRes = await tool.execute("call-links", { action: "extract", mode: "links" });
			const linksText = linksRes.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
			expect(linksText).toContain("Go Submitted");
			expect(linksText).toContain("/submitted");

			const structRes = await tool.execute("call-struct", { action: "extract", mode: "structure" });
			const structText = structRes.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
			expect(structText).toContain("<h1> Welcome to Phase 3");
			expect(structText).toContain("<button#submit-btn");
			expect(structText).toContain("Submit");

			// 3. Fill + Click
			const fillRes = await tool.execute("call-fill", {
				action: "fill",
				selector: "#name-input",
				value: "MiniBuddy",
			});
			expect(fillRes.isError).toBeFalsy();
			const clickRes = await tool.execute("call-click", { action: "click", selector: "#submit-btn" });
			expect(clickRes.isError).toBeFalsy();
			const afterClick = await tool.execute("call-status", { action: "extract", mode: "text", selector: "#status" });
			const afterText = afterClick.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
			expect(afterText).toContain("Hello MiniBuddy");

			// 4. Screenshot
			const shotRes = await tool.execute("call-shot", { action: "screenshot" });
			expect(shotRes.isError).toBeFalsy();
			expect(shotRes.details.screenshotBytes).toBeGreaterThan(100);
			const imageBlock = shotRes.content.find((c) => c.type === "image");
			expect(imageBlock).toBeDefined();

			// 5. Idle timeout automatic teardown
			await new Promise((r) => setTimeout(r, 450));
			expect(manager.isRunning()).toBe(false);
		} finally {
			await manager.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}, 25_000);
});
