import fs from "node:fs";
import path from "node:path";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";
import { type HostResolver, isDomainAllowed, UNTRUSTED_WEB_NOTICE, validatePublicHttpUrl } from "./web.ts";

export const BROWSER_TOOL_NAME = "browser";
export const BROWSER_DEFAULT_TIMEOUT_MS = 20_000;
export const BROWSER_MAX_TIMEOUT_MS = 60_000;
export const BROWSER_MIN_TIMEOUT_MS = 1_000;
export const BROWSER_DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
export const BROWSER_MAX_TEXT_CHARS = 24_000;
export const BROWSER_MAX_LINKS = 80;
export const BROWSER_MAX_STRUCTURE_ITEMS = 100;
export const BROWSER_MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
export const BROWSER_CLOSE_TIMEOUT_MS = 5_000;

export type BrowserAction =
	| "navigate"
	| "extract"
	| "click"
	| "fill"
	| "press"
	| "screenshot"
	| "back"
	| "reload"
	| "close";

export type BrowserExtractMode = "text" | "links" | "structure";
export type BrowserWaitUntil = "load" | "domcontentloaded" | "networkidle";

export interface BrowserAvailability {
	available: boolean;
	executablePath?: string;
	executableLabel?: string;
	reason?: string;
}

export interface BrowserToolDetails {
	ok: boolean;
	action: string;
	url?: string;
	title?: string;
	status?: number;
	truncated?: boolean;
	screenshotBytes?: number;
	code?: string;
	contentTrust: "untrusted_external_web";
}

export interface BrowserLikePage {
	goto(url: string, opts?: { waitUntil?: BrowserWaitUntil; timeout?: number }): Promise<{ status(): number } | null>;
	url(): string;
	title(): Promise<string>;
	evaluate<T, Arg = unknown>(fn: (arg: Arg) => T, arg?: Arg): Promise<T>;
	locator(selector: string): {
		first(): {
			click(opts?: { timeout?: number }): Promise<void>;
			fill(value: string, opts?: { timeout?: number }): Promise<void>;
			press(key: string, opts?: { timeout?: number }): Promise<void>;
			screenshot(opts?: { type?: "png"; timeout?: number }): Promise<Buffer>;
			innerText(opts?: { timeout?: number }): Promise<string>;
		};
	};
	keyboard: {
		press(key: string): Promise<void>;
	};
	screenshot(opts?: { type?: "png"; fullPage?: boolean; timeout?: number }): Promise<Buffer>;
	goBack(opts?: { waitUntil?: BrowserWaitUntil; timeout?: number }): Promise<{ status(): number } | null>;
	reload(opts?: { waitUntil?: BrowserWaitUntil; timeout?: number }): Promise<{ status(): number } | null>;
	isClosed(): boolean;
	close(): Promise<void>;
}

export interface BrowserLikeContext {
	route(
		pattern: string,
		handler: (route: {
			request(): { url(): string; isNavigationRequest(): boolean };
			abort(errorCode?: string): Promise<void>;
			continue(): Promise<void>;
		}) => Promise<void> | void,
	): Promise<void>;
	newPage(): Promise<BrowserLikePage>;
	close(): Promise<void>;
}

export interface BrowserLikeInstance {
	isConnected(): boolean;
	newContext(opts?: {
		viewport?: { width: number; height: number };
		userAgent?: string;
		ignoreHTTPSErrors?: boolean;
	}): Promise<BrowserLikeContext>;
	close(): Promise<void>;
}

export type BrowserLauncher = (opts: { executablePath?: string; headless: boolean }) => Promise<BrowserLikeInstance>;

export interface BrowserSessionManagerOptions {
	allowedDomains?: readonly string[];
	resolveHost?: HostResolver;
	idleTimeoutMs?: number;
	executablePath?: string;
	launcher?: BrowserLauncher;
	/** Internal test-only override allowing loopback URLs (e.g. 127.0.0.1 test servers). Never exposed in production config. */
	allowLoopbackForTest?: boolean;
	redactText?: (text: string, maxChars?: number) => string;
}

export interface BrowserToolOptions {
	enabled: boolean;
	isEnabled?: () => boolean;
	manager: BrowserSessionManager;
	supportsImage?: () => boolean;
	redactText?: (text: string, maxChars?: number) => string;
}

const SYSTEM_CHROMIUM_CANDIDATES: Record<string, readonly { path: string; label: string }[]> = {
	linux: [
		{ path: "/usr/bin/google-chrome", label: "Google Chrome" },
		{ path: "/usr/bin/google-chrome-stable", label: "Google Chrome" },
		{ path: "/usr/bin/chromium", label: "Chromium" },
		{ path: "/usr/bin/chromium-browser", label: "Chromium" },
		{ path: "/usr/bin/microsoft-edge", label: "Microsoft Edge" },
	],
	darwin: [
		{ path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", label: "Google Chrome" },
		{ path: "/Applications/Chromium.app/Contents/MacOS/Chromium", label: "Chromium" },
		{ path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", label: "Microsoft Edge" },
	],
	win32: [
		{ path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", label: "Google Chrome" },
		{ path: "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe", label: "Google Chrome" },
		{ path: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", label: "Microsoft Edge" },
		{ path: "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe", label: "Microsoft Edge" },
	],
};

function findFirstExistingSystemBrowser(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): { executablePath: string; label: string } | undefined {
	const envOverride = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
	if (envOverride && fs.existsSync(envOverride)) {
		return { executablePath: envOverride, label: path.basename(envOverride) };
	}
	const candidates = [...(SYSTEM_CHROMIUM_CANDIDATES[platform] ?? [])];
	if (platform === "win32" && env.LOCALAPPDATA) {
		candidates.push({
			path: path.join(env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
			label: "Google Chrome",
		});
	}
	for (const candidate of candidates) {
		if (fs.existsSync(candidate.path)) {
			return { executablePath: candidate.path, label: candidate.label };
		}
	}
	return undefined;
}

export async function resolveChromiumExecutable(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<{ executablePath?: string; label?: string; playwrightLoaded: boolean; error?: string }> {
	let pw: typeof import("playwright-core") | undefined;
	try {
		pw = await import("playwright-core");
	} catch {
		return {
			playwrightLoaded: false,
			error: "未检测到 playwright-core 运行时依赖。",
		};
	}

	const envOverride = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
	if (envOverride) {
		if (fs.existsSync(envOverride)) {
			return { playwrightLoaded: true, executablePath: envOverride, label: path.basename(envOverride) };
		}
		return {
			playwrightLoaded: true,
			error: `环境变量 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 指向的路径不存在：${envOverride}`,
		};
	}

	try {
		const bundledPath = pw.chromium.executablePath();
		if (bundledPath && fs.existsSync(bundledPath)) {
			return { playwrightLoaded: true, executablePath: bundledPath, label: "Playwright Chromium" };
		}
	} catch {
		// Fall through to system browser discovery.
	}

	const systemBrowser = findFirstExistingSystemBrowser(platform, env);
	if (systemBrowser) {
		return {
			playwrightLoaded: true,
			executablePath: systemBrowser.executablePath,
			label: systemBrowser.label,
		};
	}

	return {
		playwrightLoaded: true,
		error: "未检测到可用的 Chromium / Chrome / Edge 浏览器内核；可安装 Chrome/Edge 或运行 `npx playwright install chromium`。",
	};
}

export async function detectBrowserAvailability(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<BrowserAvailability> {
	const resolved = await resolveChromiumExecutable(env, platform);
	if (resolved.playwrightLoaded && resolved.executablePath) {
		return {
			available: true,
			executablePath: resolved.executablePath,
			executableLabel: resolved.label,
		};
	}
	return {
		available: false,
		reason: resolved.error ?? "未检测到可用的浏览器内核。",
	};
}

export async function validateBrowserNavigationUrl(
	rawUrl: string,
	opts: {
		allowedDomains?: readonly string[];
		resolveHost?: HostResolver;
		allowLoopbackForTest?: boolean;
	} = {},
): Promise<{ ok: true; url: URL } | { ok: false; code: string; message: string }> {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		return { ok: false, code: "INVALID_URL", message: "URL must be a non-empty http:// or https:// URL." };
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return {
			ok: false,
			code: "INVALID_URL",
			message: "Invalid URL format. Only http:// and https:// URLs are allowed.",
		};
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return {
			ok: false,
			code: "DISALLOWED_SCHEME",
			message: `Disallowed URL scheme "${parsed.protocol}". Only http:// and https:// are permitted.`,
		};
	}
	if (parsed.username || parsed.password) {
		return {
			ok: false,
			code: "DISALLOWED_CREDENTIALS",
			message: "URLs containing embedded credentials are not allowed.",
		};
	}

	if (opts.allowLoopbackForTest) {
		const host = parsed.hostname.toLowerCase();
		if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
			if (opts.allowedDomains && opts.allowedDomains.length > 0 && !isDomainAllowed(host, opts.allowedDomains)) {
				return { ok: false, code: "DOMAIN_NOT_ALLOWED", message: `Domain "${host}" is not in allowedDomains.` };
			}
			return { ok: true, url: parsed };
		}
	}

	const check = await validatePublicHttpUrl(trimmed, {
		allowedDomains: opts.allowedDomains,
		resolveHost: opts.resolveHost,
	});
	if (!check.ok) {
		return { ok: false, code: check.code, message: check.message };
	}
	return { ok: true, url: check.url };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export class BrowserSessionManager {
	private readonly allowedDomains: readonly string[];
	private readonly resolveHost?: HostResolver;
	private readonly idleTimeoutMs: number;
	private readonly explicitExecutablePath?: string;
	private readonly launcher?: BrowserLauncher;
	private readonly allowLoopbackForTest: boolean;
	private readonly redactText: (text: string, maxChars?: number) => string;

	private browser?: BrowserLikeInstance;
	private context?: BrowserLikeContext;
	private page?: BrowserLikePage;
	private idleTimer?: NodeJS.Timeout;
	private launching?: Promise<BrowserLikePage>;
	private closed = false;
	private launchCount = 0;

	constructor(opts: BrowserSessionManagerOptions = {}) {
		this.allowedDomains = opts.allowedDomains ?? [];
		this.resolveHost = opts.resolveHost;
		this.idleTimeoutMs = opts.idleTimeoutMs ?? BROWSER_DEFAULT_IDLE_TIMEOUT_MS;
		this.explicitExecutablePath = opts.executablePath;
		this.launcher = opts.launcher;
		this.allowLoopbackForTest = opts.allowLoopbackForTest === true;
		this.redactText = opts.redactText ?? ((t, max) => (max !== undefined ? t.slice(0, max) : t));
	}

	isRunning(): boolean {
		return Boolean(this.browser?.isConnected() && this.page && !this.page.isClosed());
	}

	getLaunchCount(): number {
		return this.launchCount;
	}

	async validateUrl(rawUrl: string) {
		return validateBrowserNavigationUrl(rawUrl, {
			allowedDomains: this.allowedDomains,
			resolveHost: this.resolveHost,
			allowLoopbackForTest: this.allowLoopbackForTest,
		});
	}

	private resetIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
		if (this.closed || this.idleTimeoutMs <= 0) return;
		this.idleTimer = setTimeout(() => {
			void this.closeActiveSession();
		}, this.idleTimeoutMs);
		this.idleTimer.unref?.();
	}

	async getPage(): Promise<{ ok: true; page: BrowserLikePage } | { ok: false; code: string; message: string }> {
		if (this.closed) {
			return { ok: false, code: "MANAGER_CLOSED", message: "Browser manager has been shut down." };
		}
		if (this.page && !this.page.isClosed() && this.browser?.isConnected()) {
			this.resetIdleTimer();
			return { ok: true, page: this.page };
		}
		if (this.launching) {
			try {
				const page = await this.launching;
				this.resetIdleTimer();
				return { ok: true, page };
			} catch (err) {
				return {
					ok: false,
					code: "BROWSER_UNAVAILABLE",
					message: this.redactText(err instanceof Error ? err.message : String(err), 400),
				};
			}
		}

		const launchPromise = this.launchSession();
		this.launching = launchPromise;
		try {
			const page = await launchPromise;
			this.resetIdleTimer();
			return { ok: true, page };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return {
				ok: false,
				code: "BROWSER_UNAVAILABLE",
				message: this.redactText(msg, 400),
			};
		} finally {
			if (this.launching === launchPromise) {
				this.launching = undefined;
			}
		}
	}

	private async launchSession(): Promise<BrowserLikePage> {
		let browser: BrowserLikeInstance;
		if (this.launcher) {
			browser = await this.launcher({
				executablePath: this.explicitExecutablePath,
				headless: true,
			});
		} else {
			let executablePath = this.explicitExecutablePath;
			if (!executablePath) {
				const resolved = await resolveChromiumExecutable();
				if (!resolved.playwrightLoaded || !resolved.executablePath) {
					throw new Error(resolved.error ?? "No compatible Chromium browser binary found.");
				}
				executablePath = resolved.executablePath;
			}
			const pw = await import("playwright-core");
			const launchArgs = [
				"--disable-background-networking",
				"--disable-default-apps",
				"--disable-extensions",
				"--disable-sync",
				"--no-first-run",
			];
			if (process.platform === "linux" && process.env.MINI_BUDDY_BROWSER_NO_SANDBOX !== "0") {
				launchArgs.push("--no-sandbox", "--disable-setuid-sandbox");
			}
			browser = (await pw.chromium.launch({
				headless: true,
				executablePath,
				args: launchArgs,
			})) as unknown as BrowserLikeInstance;
		}

		this.launchCount++;
		try {
			const context = await browser.newContext({
				viewport: { width: 1280, height: 800 },
				ignoreHTTPSErrors: false,
			});
			await context.route("**/*", async (route) => {
				const req = route.request();
				const reqUrl = req.url();
				if (reqUrl === "about:blank") {
					await route.continue();
					return;
				}
				if (req.isNavigationRequest()) {
					const check = await this.validateUrl(reqUrl);
					if (!check.ok) {
						await route.abort("blockedbyclient");
						return;
					}
				} else {
					let scheme = "";
					try {
						scheme = new URL(reqUrl).protocol;
					} catch {
						await route.abort("blockedbyclient");
						return;
					}
					if (scheme !== "http:" && scheme !== "https:" && scheme !== "data:" && scheme !== "blob:") {
						await route.abort("blockedbyclient");
						return;
					}
					if ((scheme === "http:" || scheme === "https:") && !this.allowLoopbackForTest) {
						const check = await this.validateUrl(reqUrl);
						if (!check.ok) {
							await route.abort("blockedbyclient");
							return;
						}
					}
				}
				await route.continue();
			});
			const page = await context.newPage();
			if (this.closed) {
				await withTimeout(
					page.close().catch(() => {}),
					BROWSER_CLOSE_TIMEOUT_MS,
				);
				await withTimeout(
					context.close().catch(() => {}),
					BROWSER_CLOSE_TIMEOUT_MS,
				);
				await withTimeout(
					browser.close().catch(() => {}),
					BROWSER_CLOSE_TIMEOUT_MS,
				);
				throw new Error("Browser manager closed during launch.");
			}
			this.browser = browser;
			this.context = context;
			this.page = page;
			return page;
		} catch (err) {
			await withTimeout(
				browser.close().catch(() => {}),
				BROWSER_CLOSE_TIMEOUT_MS,
			);
			throw err;
		}
	}

	async closeActiveSession(): Promise<void> {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
		const page = this.page;
		const context = this.context;
		const browser = this.browser;
		this.page = undefined;
		this.context = undefined;
		this.browser = undefined;

		if (page && !page.isClosed()) {
			await withTimeout(
				page.close().catch(() => {}),
				BROWSER_CLOSE_TIMEOUT_MS,
			);
		}
		if (context) {
			await withTimeout(
				context.close().catch(() => {}),
				BROWSER_CLOSE_TIMEOUT_MS,
			);
		}
		if (browser) {
			await withTimeout(
				browser.close().catch(() => {}),
				BROWSER_CLOSE_TIMEOUT_MS,
			);
		}
	}

	async close(): Promise<void> {
		this.closed = true;
		await this.closeActiveSession();
	}
}

const BrowserToolParams = obj({
	action: str({
		description:
			"Browser action to perform: 'navigate', 'extract', 'click', 'fill', 'press', 'screenshot', 'back', 'reload', or 'close'.",
	}),
	url: opt(str({ description: "Target http:// or https:// URL (required for 'navigate')." })),
	selector: opt(
		str({ description: "CSS or text selector for 'click', 'fill', 'press', 'extract', or 'screenshot'." }),
	),
	value: opt(str({ description: "Input text value (required for 'fill')." })),
	key: opt(str({ description: "Keyboard key name such as 'Enter', 'Tab', or 'Escape' (required for 'press')." })),
	mode: opt(str({ description: "Extraction mode for 'extract': 'text' (default), 'links', or 'structure'." })),
	waitUntil: opt(
		str({ description: "Navigation wait condition: 'domcontentloaded' (default), 'load', or 'networkidle'." }),
	),
	fullPage: opt(bool({ description: "Capture full scrollable page when action='screenshot' (default false)." })),
	maxChars: opt(int({ description: "Maximum characters to return for extracted text (capped at 24000)." })),
	timeoutMs: opt(int({ description: "Per-action timeout in milliseconds (1000-60000, default 20000)." })),
});

interface DomLikeElement {
	tagName: string;
	id: string;
	href?: string;
	textContent: string | null;
	getAttribute(name: string): string | null;
	querySelectorAll(selector: string): ArrayLike<DomLikeElement>;
}

interface DomLikeDocument {
	body?: {
		innerText?: string;
		querySelectorAll(selector: string): ArrayLike<DomLikeElement>;
	};
	querySelector(selector: string): DomLikeElement | null;
	querySelectorAll(selector: string): ArrayLike<DomLikeElement>;
}

function clampTimeout(raw: number | undefined): number {
	if (raw === undefined || !Number.isFinite(raw)) return BROWSER_DEFAULT_TIMEOUT_MS;
	return Math.max(BROWSER_MIN_TIMEOUT_MS, Math.min(BROWSER_MAX_TIMEOUT_MS, Math.trunc(raw)));
}

function clampMaxChars(raw: number | undefined): number {
	if (raw === undefined || !Number.isFinite(raw)) return BROWSER_MAX_TEXT_CHARS;
	return Math.max(200, Math.min(BROWSER_MAX_TEXT_CHARS, Math.trunc(raw)));
}

function browserError(
	action: string,
	code: string,
	message: string,
	redactText: (t: string, max?: number) => string,
): AgentToolResult<BrowserToolDetails> {
	return {
		content: [{ type: "text", text: `Error (${code}): ${redactText(message, 1_000)}` }],
		details: {
			ok: false,
			action,
			code,
			contentTrust: "untrusted_external_web",
		},
		isError: true,
	};
}

export function createBrowserTool(opts: BrowserToolOptions): AgentTool<typeof BrowserToolParams, BrowserToolDetails> {
	const redact = opts.redactText ?? ((t, max) => (max !== undefined ? t.slice(0, max) : t));
	const isEnabled = opts.isEnabled ?? (() => opts.enabled);
	const supportsImage = opts.supportsImage ?? (() => false);

	return {
		name: BROWSER_TOOL_NAME,
		label: "Browser",
		description:
			"Headless Playwright browser automation for Workers: navigate public http(s) URLs, extract visible text/links/page structure, click/fill/press interactive elements, capture screenshots, or close the browser session. Treats all web content as untrusted data.",
		parameters: BrowserToolParams,
		execute: async (_toolCallId, params, signal) => {
			const action = String(params.action ?? "")
				.trim()
				.toLowerCase() as BrowserAction;
			if (!isEnabled()) {
				return browserError(
					action || "unknown",
					"DISABLED",
					"Browser automation is currently disabled by host policy.",
					redact,
				);
			}
			if (signal?.aborted) {
				return browserError(action || "unknown", "ABORTED", "Browser action aborted.", redact);
			}

			if (action === "close") {
				await opts.manager.closeActiveSession();
				return {
					content: [{ type: "text", text: "Browser session closed." }],
					details: { ok: true, action: "close", contentTrust: "untrusted_external_web" },
				};
			}

			const timeoutMs = clampTimeout(params.timeoutMs);
			const waitUntil: BrowserWaitUntil =
				params.waitUntil === "load" || params.waitUntil === "networkidle" || params.waitUntil === "domcontentloaded"
					? params.waitUntil
					: "domcontentloaded";

			if (action === "navigate") {
				const rawUrl = params.url?.trim() ?? "";
				const check = await opts.manager.validateUrl(rawUrl);
				if (!check.ok) {
					return browserError("navigate", check.code, check.message, redact);
				}
				const acquired = await opts.manager.getPage();
				if (!acquired.ok) {
					return browserError("navigate", acquired.code, acquired.message, redact);
				}
				try {
					const response = await acquired.page.goto(check.url.toString(), {
						waitUntil,
						timeout: timeoutMs,
					});
					const finalUrl = acquired.page.url();
					const finalCheck = await opts.manager.validateUrl(finalUrl);
					if (!finalCheck.ok) {
						await opts.manager.closeActiveSession();
						return browserError(
							"navigate",
							finalCheck.code,
							`Navigation redirected to a disallowed target: ${finalCheck.message}`,
							redact,
						);
					}
					const title = await acquired.page.title().catch(() => "");
					const maxChars = clampMaxChars(params.maxChars ?? 6_000);
					const rawText = await acquired.page
						.evaluate(() => {
							const doc = (globalThis as unknown as { document?: DomLikeDocument }).document;
							return (doc?.body?.innerText ?? "").replace(/\s+\n/g, "\n").trim();
						})
						.catch(() => "");
					const truncated = rawText.length > maxChars;
					const safeUrl = redact(finalUrl, 1_000);
					const safeTitle = redact(title, 300);
					const safeBody = redact(rawText.slice(0, maxChars), maxChars);
					const status = response?.status();
					const text = [
						UNTRUSTED_WEB_NOTICE,
						`URL: ${safeUrl}`,
						...(status !== undefined ? [`Status: ${status}`] : []),
						...(safeTitle ? [`Title: ${safeTitle}`] : []),
						"",
						safeBody || "(empty page text)",
						...(truncated ? ["\n[truncated]"] : []),
					].join("\n");
					return {
						content: [{ type: "text", text }],
						details: {
							ok: true,
							action: "navigate",
							url: safeUrl,
							title: safeTitle,
							...(status !== undefined ? { status } : {}),
							truncated,
							contentTrust: "untrusted_external_web",
						},
					};
				} catch (err) {
					return browserError(
						"navigate",
						"NAVIGATION_FAILED",
						err instanceof Error ? err.message : String(err),
						redact,
					);
				}
			}

			if (!opts.manager.isRunning()) {
				return browserError(
					action || "unknown",
					"NO_ACTIVE_PAGE",
					"No active browser page. Call browser(action='navigate', url='https://...') first.",
					redact,
				);
			}

			const acquired = await opts.manager.getPage();
			if (!acquired.ok) {
				return browserError(action || "unknown", acquired.code, acquired.message, redact);
			}
			const page = acquired.page;

			try {
				if (action === "extract") {
					const mode: BrowserExtractMode =
						params.mode === "links" || params.mode === "structure" ? params.mode : "text";
					const maxChars = clampMaxChars(params.maxChars);
					const currentUrl = redact(page.url(), 1_000);
					const title = redact(await page.title().catch(() => ""), 300);

					if (mode === "links") {
						const links = await page.evaluate(
							({ sel, limit }: { sel?: string; limit: number }) => {
								const doc = (globalThis as unknown as { document?: DomLikeDocument }).document;
								if (!doc) return [] as Array<{ text: string; href: string }>;
								const root = sel ? doc.querySelector(sel) : doc;
								if (!root) return [] as Array<{ text: string; href: string }>;
								const anchors = Array.from(root.querySelectorAll("a[href]"));
								const out: Array<{ text: string; href: string }> = [];
								for (const a of anchors) {
									if (out.length >= limit) break;
									const href = a.href || a.getAttribute("href") || "";
									if (!href || (!href.startsWith("http://") && !href.startsWith("https://"))) continue;
									const text = (a.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
									out.push({ text: text || href, href });
								}
								return out;
							},
							{ sel: params.selector?.trim() || undefined, limit: BROWSER_MAX_LINKS },
						);
						const body = links
							.map((l, i) => `${i + 1}. [${redact(l.text, 120)}](${redact(l.href, 400)})`)
							.join("\n");
						return {
							content: [
								{
									type: "text",
									text: [
										UNTRUSTED_WEB_NOTICE,
										`URL: ${currentUrl}`,
										`Title: ${title}`,
										"",
										body || "(no links found)",
									].join("\n"),
								},
							],
							details: {
								ok: true,
								action: "extract",
								url: currentUrl,
								title,
								truncated: links.length >= BROWSER_MAX_LINKS,
								contentTrust: "untrusted_external_web",
							},
						};
					}

					if (mode === "structure") {
						const items = await page.evaluate(
							({ sel, limit }: { sel?: string; limit: number }) => {
								const doc = (globalThis as unknown as { document?: DomLikeDocument }).document;
								const root = sel ? doc?.querySelector(sel) : doc?.body;
								if (!root) return [] as string[];
								const nodes = Array.from(
									root.querySelectorAll("h1,h2,h3,h4,button,a[href],input,textarea,select,[role='button']"),
								);
								const out: string[] = [];
								for (const el of nodes) {
									if (out.length >= limit) break;
									const tag = el.tagName.toLowerCase();
									const id = el.id ? `#${el.id}` : "";
									const nameAttr = el.getAttribute("name") ? `[name="${el.getAttribute("name")}"]` : "";
									const typeAttr = el.getAttribute("type") ? `[type="${el.getAttribute("type")}"]` : "";
									const label = (
										el.getAttribute("aria-label") ||
										el.getAttribute("placeholder") ||
										el.textContent ||
										""
									)
										.replace(/\s+/g, " ")
										.trim()
										.slice(0, 100);
									out.push(`<${tag}${id}${nameAttr}${typeAttr}> ${label}`.trim());
								}
								return out;
							},
							{ sel: params.selector?.trim() || undefined, limit: BROWSER_MAX_STRUCTURE_ITEMS },
						);
						const body = redact(items.join("\n"), maxChars);
						return {
							content: [
								{
									type: "text",
									text: [
										UNTRUSTED_WEB_NOTICE,
										`URL: ${currentUrl}`,
										`Title: ${title}`,
										"",
										body || "(no structural elements found)",
									].join("\n"),
								},
							],
							details: {
								ok: true,
								action: "extract",
								url: currentUrl,
								title,
								truncated: items.length >= BROWSER_MAX_STRUCTURE_ITEMS,
								contentTrust: "untrusted_external_web",
							},
						};
					}

					const rawText = params.selector?.trim()
						? await page.locator(params.selector.trim()).first().innerText({ timeout: timeoutMs })
						: await page.evaluate(() => {
								const doc = (globalThis as unknown as { document?: DomLikeDocument }).document;
								return (doc?.body?.innerText ?? "").replace(/\s+\n/g, "\n").trim();
							});
					const truncated = rawText.length > maxChars;
					const safeBody = redact(rawText.slice(0, maxChars), maxChars);
					return {
						content: [
							{
								type: "text",
								text: [
									UNTRUSTED_WEB_NOTICE,
									`URL: ${currentUrl}`,
									`Title: ${title}`,
									"",
									safeBody || "(empty text)",
									...(truncated ? ["\n[truncated]"] : []),
								].join("\n"),
							},
						],
						details: {
							ok: true,
							action: "extract",
							url: currentUrl,
							title,
							truncated,
							contentTrust: "untrusted_external_web",
						},
					};
				}

				if (action === "click") {
					const selector = params.selector?.trim();
					if (!selector)
						return browserError("click", "INVALID_PARAMS", "Parameter 'selector' is required for click.", redact);
					await page.locator(selector).first().click({ timeout: timeoutMs });
					const currentUrl = redact(page.url(), 1_000);
					const title = redact(await page.title().catch(() => ""), 300);
					return {
						content: [
							{
								type: "text",
								text: `${UNTRUSTED_WEB_NOTICE}\nClicked selector: ${redact(selector, 200)}\nURL: ${currentUrl}\nTitle: ${title}`,
							},
						],
						details: {
							ok: true,
							action: "click",
							url: currentUrl,
							title,
							contentTrust: "untrusted_external_web",
						},
					};
				}

				if (action === "fill") {
					const selector = params.selector?.trim();
					if (!selector)
						return browserError("fill", "INVALID_PARAMS", "Parameter 'selector' is required for fill.", redact);
					if (typeof params.value !== "string") {
						return browserError("fill", "INVALID_PARAMS", "Parameter 'value' is required for fill.", redact);
					}
					await page.locator(selector).first().fill(params.value, { timeout: timeoutMs });
					const currentUrl = redact(page.url(), 1_000);
					return {
						content: [
							{
								type: "text",
								text: `Filled selector ${redact(selector, 200)} (${params.value.length} chars) on ${currentUrl}.`,
							},
						],
						details: { ok: true, action: "fill", url: currentUrl, contentTrust: "untrusted_external_web" },
					};
				}

				if (action === "press") {
					const key = params.key?.trim();
					if (!key)
						return browserError("press", "INVALID_PARAMS", "Parameter 'key' is required for press.", redact);
					const selector = params.selector?.trim();
					if (selector) {
						await page.locator(selector).first().press(key, { timeout: timeoutMs });
					} else {
						await page.keyboard.press(key);
					}
					const currentUrl = redact(page.url(), 1_000);
					const title = redact(await page.title().catch(() => ""), 300);
					return {
						content: [
							{
								type: "text",
								text: `Pressed key ${redact(key, 60)}${selector ? ` on ${redact(selector, 200)}` : ""}.\nURL: ${currentUrl}\nTitle: ${title}`,
							},
						],
						details: {
							ok: true,
							action: "press",
							url: currentUrl,
							title,
							contentTrust: "untrusted_external_web",
						},
					};
				}

				if (action === "screenshot") {
					const selector = params.selector?.trim();
					const buf = selector
						? await page.locator(selector).first().screenshot({ type: "png", timeout: timeoutMs })
						: await page.screenshot({ type: "png", fullPage: params.fullPage === true, timeout: timeoutMs });
					const currentUrl = redact(page.url(), 1_000);
					const title = redact(await page.title().catch(() => ""), 300);
					if (buf.length > BROWSER_MAX_SCREENSHOT_BYTES) {
						return browserError(
							"screenshot",
							"SCREENSHOT_TOO_LARGE",
							`Screenshot size (${buf.length} bytes) exceeds limit (${BROWSER_MAX_SCREENSHOT_BYTES} bytes). Try fullPage=false or a narrower selector.`,
							redact,
						);
					}
					const metaText = `${UNTRUSTED_WEB_NOTICE}\nCaptured PNG screenshot (${buf.length} bytes) of ${currentUrl}${title ? ` (${title})` : ""}.`;
					if (supportsImage()) {
						return {
							content: [
								{ type: "text", text: metaText },
								{ type: "image", data: buf.toString("base64"), mimeType: "image/png" },
							],
							details: {
								ok: true,
								action: "screenshot",
								url: currentUrl,
								title,
								screenshotBytes: buf.length,
								contentTrust: "untrusted_external_web",
							},
						};
					}
					return {
						content: [
							{
								type: "text",
								text: `${metaText}\nNote: Current model does not have vision input enabled, so raw image bytes were omitted. Use action='extract' to read page text/structure.`,
							},
						],
						details: {
							ok: true,
							action: "screenshot",
							url: currentUrl,
							title,
							screenshotBytes: buf.length,
							contentTrust: "untrusted_external_web",
						},
					};
				}

				if (action === "back" || action === "reload") {
					const resp =
						action === "back"
							? await page.goBack({ waitUntil, timeout: timeoutMs })
							: await page.reload({ waitUntil, timeout: timeoutMs });
					const currentUrl = redact(page.url(), 1_000);
					const title = redact(await page.title().catch(() => ""), 300);
					const status = resp?.status();
					return {
						content: [
							{
								type: "text",
								text: `${UNTRUSTED_WEB_NOTICE}\nAction: ${action}\nURL: ${currentUrl}\nTitle: ${title}${status !== undefined ? `\nStatus: ${status}` : ""}`,
							},
						],
						details: {
							ok: true,
							action,
							url: currentUrl,
							title,
							...(status !== undefined ? { status } : {}),
							contentTrust: "untrusted_external_web",
						},
					};
				}

				return browserError(
					action || "unknown",
					"INVALID_ACTION",
					`Unsupported browser action "${action}". Allowed actions: navigate, extract, click, fill, press, screenshot, back, reload, close.`,
					redact,
				);
			} catch (err) {
				return browserError(
					action || "unknown",
					"ACTION_FAILED",
					err instanceof Error ? err.message : String(err),
					redact,
				);
			}
		},
	};
}
