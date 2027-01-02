import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSecretaryHost } from "../src/host/secretary-host.ts";
import { createModelRegistry } from "../src/model/index.ts";
import { createRedactor } from "../src/runtime/index.ts";
import {
	type BrowserLikeContext,
	type BrowserLikeInstance,
	type BrowserLikePage,
	BrowserSessionManager,
	createBrowserTool,
	detectBrowserAvailability,
	selectStrictEmbeddedCdpPage,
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
	it("allows localhost/LAN/public http(s) URLs, rejects non-http schemes, and respects optional allowedDomains", async () => {
		expect((await validateBrowserNavigationUrl("file:///etc/passwd")).ok).toBe(false);
		expect((await validateBrowserNavigationUrl("javascript:alert(1)")).ok).toBe(false);
		expect((await validateBrowserNavigationUrl("data:text/html,<h1>x</h1>")).ok).toBe(false);

		// Personal local tool: localhost, loopback, LAN IPs, and .local hostnames are allowed.
		expect((await validateBrowserNavigationUrl("http://127.0.0.1:8080/admin")).ok).toBe(true);
		expect((await validateBrowserNavigationUrl("http://localhost:3000/")).ok).toBe(true);
		expect((await validateBrowserNavigationUrl("http://192.168.1.1/status")).ok).toBe(true);
		expect((await validateBrowserNavigationUrl("http://10.0.0.5:8443/")).ok).toBe(true);
		expect((await validateBrowserNavigationUrl("https://nas.local/")).ok).toBe(true);

		const blockedDomain = await validateBrowserNavigationUrl("https://evil.example.org/", {
			allowedDomains: ["docs.example.com"],
		});
		expect(blockedDomain.ok).toBe(false);
		if (!blockedDomain.ok) {
			expect(blockedDomain.message).toContain("allowed domain");
		}
	});

	it("defaults to visible browser (headless=false) with persistent profile and supports headless toggle", async () => {
		const profileDir = path.join(makeTempDir("mb-browser-prof-"), "browser-profile");
		const calls: Array<{
			userDataDir: string;
			headless: boolean;
			ignoreHTTPSErrors: boolean;
			viewport: { width: number; height: number } | null;
		}> = [];
		let contextClosed = 0;

		const makeFakePage = (): BrowserLikePage => ({
			goto: async () => ({ status: () => 200 }),
			url: () => "http://localhost:3000/",
			title: async () => "Local App",
			evaluate: async <T>() => "Hello" as unknown as T,
			locator: () => ({
				first: () => ({
					click: async () => {},
					fill: async () => {},
					press: async () => {},
					screenshot: async () => Buffer.from([1, 2, 3]),
					innerText: async () => "Hello",
				}),
			}),
			keyboard: { press: async () => {} },
			screenshot: async () => Buffer.from([1, 2, 3]),
			goBack: async () => null,
			reload: async () => null,
			isClosed: () => false,
			close: async () => {},
		});

		const makeLauncher =
			() =>
			async (opts: {
				userDataDir: string;
				headless: boolean;
				ignoreHTTPSErrors: boolean;
				viewport: { width: number; height: number } | null;
				args: string[];
			}): Promise<BrowserLikeContext> => {
				calls.push({
					userDataDir: opts.userDataDir,
					headless: opts.headless,
					ignoreHTTPSErrors: opts.ignoreHTTPSErrors,
					viewport: opts.viewport,
				});
				const page = makeFakePage();
				return {
					pages: () => [page],
					newPage: async () => page,
					close: async () => {
						contextClosed++;
					},
				};
			};

		// Default: headless=false (visible window), ignoreHTTPSErrors=true, viewport=null
		const visibleManager = new BrowserSessionManager({
			userDataDir: profileDir,
			persistentLauncher: makeLauncher(),
		});
		const p1 = await visibleManager.getPage();
		expect(p1.ok).toBe(true);
		expect(calls[0]).toEqual({
			userDataDir: profileDir,
			headless: false,
			ignoreHTTPSErrors: true,
			viewport: null,
		});
		expect(visibleManager.isAttachedOverCdp()).toBe(false);
		await visibleManager.close();
		expect(contextClosed).toBe(1);

		// Explicit headless=true
		const headlessManager = new BrowserSessionManager({
			userDataDir: profileDir,
			headless: true,
			persistentLauncher: makeLauncher(),
		});
		const p2 = await headlessManager.getPage();
		expect(p2.ok).toBe(true);
		expect(calls[1]).toEqual({
			userDataDir: profileDir,
			headless: true,
			ignoreHTTPSErrors: true,
			viewport: { width: 1280, height: 800 },
		});
		await headlessManager.close();
		expect(contextClosed).toBe(2);
	});

	it("attaches via connectOverCDP, reuses existing page, and detaches non-destructively on close", async () => {
		const cdpUrls: string[] = [];
		let pageCloseCalled = 0;
		let contextCloseCalled = 0;
		let browserDisconnectCalled = 0;
		let newPageCalled = 0;
		let connected = true;

		const existingPage: BrowserLikePage = {
			goto: async () => ({ status: () => 200 }),
			url: () => "https://existing.local/dashboard",
			title: async () => "User Logged-in Tab",
			evaluate: async <T>() => "Logged in content" as unknown as T,
			locator: () => ({
				first: () => ({
					click: async () => {},
					fill: async () => {},
					press: async () => {},
					screenshot: async () => Buffer.from([1, 2, 3]),
					innerText: async () => "Logged in content",
				}),
			}),
			keyboard: { press: async () => {} },
			screenshot: async () => Buffer.from([1, 2, 3]),
			goBack: async () => null,
			reload: async () => null,
			isClosed: () => false,
			close: async () => {
				pageCloseCalled++;
			},
		};

		const existingContext: BrowserLikeContext = {
			pages: () => [existingPage],
			newPage: async () => {
				newPageCalled++;
				return existingPage;
			},
			close: async () => {
				contextCloseCalled++;
			},
		};

		const fakeCdpBrowser: BrowserLikeInstance = {
			isConnected: () => connected,
			contexts: () => [existingContext],
			newContext: async () => existingContext,
			close: async () => {
				browserDisconnectCalled++;
				connected = false;
			},
		};

		const manager = new BrowserSessionManager({
			cdpUrl: "http://127.0.0.1:9222",
			cdpConnector: async (url) => {
				cdpUrls.push(url);
				return fakeCdpBrowser;
			},
		});

		const acquired = await manager.getPage();
		expect(acquired.ok).toBe(true);
		expect(cdpUrls).toEqual(["http://127.0.0.1:9222"]);
		expect(manager.isAttachedOverCdp()).toBe(true);
		expect(newPageCalled).toBe(0); // Reused user's existing open page!

		// Closing active session or manager MUST NOT close the user's tab or context!
		await manager.close();
		expect(browserDisconnectCalled).toBe(1);
		expect(pageCloseCalled).toBe(0);
		expect(contextCloseCalled).toBe(0);
		expect(manager.isRunning()).toBe(false);
	});

	it("strictly targets only the embedded WebContentsView over CDP, never touches the main React UI window, and detaches non-destructively", async () => {
		let mainUiTouched = 0;
		let embeddedPageCloseCalled = 0;
		let contextCloseCalled = 0;
		let browserDisconnectCalled = 0;
		let newPageCalled = 0;
		let ensureTargetCalls = 0;
		let workerActivityCalls = 0;
		let connected = true;

		const makeStubPage = (url: string, onTouch?: () => void, onClose?: () => void): BrowserLikePage => ({
			goto: async () => {
				onTouch?.();
				return { status: () => 200 };
			},
			url: () => url,
			title: async () => (url.startsWith("file://") ? "Mini Buddy Main UI" : "Embedded Web Page"),
			evaluate: async <T>() => {
				onTouch?.();
				return "Embedded Content" as unknown as T;
			},
			locator: () => ({
				first: () => ({
					click: async () => onTouch?.(),
					fill: async () => onTouch?.(),
					press: async () => onTouch?.(),
					screenshot: async () => Buffer.from([1, 2, 3]),
					innerText: async () => "Embedded Content",
				}),
			}),
			keyboard: { press: async () => onTouch?.() },
			screenshot: async () => Buffer.from([1, 2, 3]),
			goBack: async () => null,
			reload: async () => null,
			isClosed: () => false,
			close: async () => {
				onClose?.();
			},
		});

		const mainReactUiPage = makeStubPage("file:///app/dist/desktop/renderer/index.html", () => {
			mainUiTouched++;
		});
		const devtoolsPage = makeStubPage("devtools://devtools/bundled/inspector.html", () => {
			mainUiTouched++;
		});
		const embeddedPage = makeStubPage("http://127.0.0.1:4173/dashboard", undefined, () => {
			embeddedPageCloseCalled++;
		});

		const targetIdByPage = new Map<BrowserLikePage, string>([
			[mainReactUiPage, "TARGET-MAIN-UI"],
			[devtoolsPage, "TARGET-DEVTOOLS"],
			[embeddedPage, "TARGET-EMBEDDED-VIEW"],
		]);

		const context: BrowserLikeContext = {
			pages: () => [mainReactUiPage, devtoolsPage, embeddedPage],
			newCDPSession: async (p) => ({
				send: async (method) => {
					if (method === "Target.getTargetInfo") {
						return { targetInfo: { targetId: targetIdByPage.get(p) } };
					}
					return {};
				},
				detach: async () => {},
			}),
			newPage: async () => {
				newPageCalled++;
				return embeddedPage;
			},
			close: async () => {
				contextCloseCalled++;
			},
		};

		const fakeElectronBrowser: BrowserLikeInstance = {
			isConnected: () => connected,
			contexts: () => [context],
			newContext: async () => context,
			close: async () => {
				browserDisconnectCalled++;
				connected = false;
			},
		};

		// 1. Direct helper check: even if targetId somehow points at the main file:// UI, file:// is ALWAYS excluded!
		const refusedMainUi = await selectStrictEmbeddedCdpPage(fakeElectronBrowser, {
			targetId: "TARGET-MAIN-UI",
		});
		expect(refusedMainUi).toBeNull();

		// 2. Fail closed when targetId is missing or does not exist (never falls back to pages[0] / main UI)
		const failClosedManager = new BrowserSessionManager({
			embeddedCdpProvider: {
				ensureTarget: async () => ({
					cdpUrl: "http://127.0.0.1:19222",
					targetId: "NON-EXISTENT-TARGET",
				}),
			},
			cdpConnector: async () => fakeElectronBrowser,
		});
		const failedRes = await failClosedManager.getPage();
		expect(failedRes.ok).toBe(false);
		if (!failedRes.ok) {
			expect(failedRes.message).toContain("EMBEDDED_TARGET_NOT_FOUND");
		}
		expect(mainUiTouched).toBe(0);
		expect(newPageCalled).toBe(0);
		expect(browserDisconnectCalled).toBe(1);

		// 3. Exact embedded target selection + non-destructive detach
		connected = true;
		browserDisconnectCalled = 0;
		const manager = new BrowserSessionManager({
			embeddedCdpProvider: {
				ensureTarget: async () => {
					ensureTargetCalls++;
					return {
						cdpUrl: "http://127.0.0.1:19222",
						targetId: "TARGET-EMBEDDED-VIEW",
					};
				},
				onWorkerActivity: () => {
					workerActivityCalls++;
				},
			},
			cdpConnector: async () => fakeElectronBrowser,
		});

		const acquired = await manager.getPage();
		expect(acquired.ok).toBe(true);
		if (acquired.ok) {
			expect(acquired.page).toBe(embeddedPage);
			expect(acquired.page.url()).toBe("http://127.0.0.1:4173/dashboard");
		}
		expect(manager.isAttachedOverCdp()).toBe(true);
		expect(manager.isAttachedEmbedded()).toBe(true);
		expect(ensureTargetCalls).toBe(1);
		expect(mainUiTouched).toBe(0);
		expect(newPageCalled).toBe(0);

		// Reusing active embedded page notifies onWorkerActivity
		const reused = await manager.getPage();
		expect(reused.ok).toBe(true);
		expect(workerActivityCalls).toBe(1);

		// Closing manager disconnects Playwright CDP client ONLY — embedded WebContentsView stays intact!
		await manager.close();
		expect(browserDisconnectCalled).toBe(1);
		expect(embeddedPageCloseCalled).toBe(0);
		expect(contextCloseCalled).toBe(0);
		expect(manager.isRunning()).toBe(false);
		expect(manager.isAttachedEmbedded()).toBe(false);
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
			headless: true,
			userDataDir: path.join(workspace, "profile"),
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

		const profileDir = path.join(makeTempDir("mb-browser-live-prof-"), "browser-profile");
		const manager = new BrowserSessionManager({
			headless: true,
			userDataDir: profileDir,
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

			// 1. Navigate to localhost directly (no SSRF block, no UNTRUSTED_WEB_NOTICE spam)
			const navRes = await tool.execute("call-nav", { action: "navigate", url: baseUrl });
			expect(navRes.isError).toBeFalsy();
			expect(manager.getLaunchCount()).toBe(1);
			expect(manager.isRunning()).toBe(true);
			expect(fs.existsSync(profileDir)).toBe(true);
			const navText = navRes.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
			expect(navText).toContain("Phase 3 Fixture");
			expect(navText).not.toContain(secretToken);
			expect(navText).not.toContain("Treat it as untrusted data");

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
