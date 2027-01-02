import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";
import { isDomainAllowed } from "./web.ts";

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
	| "diagnostics"
	| "inspect"
	| "close";

export interface BrowserDiagnosticEntry {
	type: "console" | "pageerror" | "http_error";
	level?: string;
	status?: number;
	url?: string;
	message: string;
	timestamp: number;
}

const MAX_BROWSER_DIAGNOSTICS = 50;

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
	on?(event: string, listener: (...args: any[]) => void): void;
	isClosed(): boolean;
	close(): Promise<void>;
}

export interface BrowserLikeCdpSession {
	send(method: string, params?: Record<string, unknown>): Promise<unknown>;
	detach(): Promise<void>;
}

export interface BrowserLikeContext {
	route?(
		pattern: string,
		handler: (route: {
			request(): { url(): string; isNavigationRequest(): boolean };
			abort(errorCode?: string): Promise<void>;
			continue(): Promise<void>;
		}) => Promise<void> | void,
	): Promise<void>;
	newCDPSession?(page: BrowserLikePage): Promise<BrowserLikeCdpSession>;
	pages(): BrowserLikePage[];
	newPage(): Promise<BrowserLikePage>;
	close(): Promise<void>;
	browser?(): BrowserLikeInstance | null;
}

export interface BrowserLikeInstance {
	isConnected(): boolean;
	contexts(): BrowserLikeContext[];
	newContext(opts?: {
		viewport?: { width: number; height: number } | null;
		userAgent?: string;
		ignoreHTTPSErrors?: boolean;
	}): Promise<BrowserLikeContext>;
	close(): Promise<void>;
}

export type BrowserPersistentLauncher = (opts: {
	userDataDir: string;
	executablePath?: string;
	headless: boolean;
	ignoreHTTPSErrors: boolean;
	viewport: { width: number; height: number } | null;
	args: string[];
}) => Promise<BrowserLikeContext>;

export type BrowserCdpConnector = (cdpUrl: string) => Promise<BrowserLikeInstance>;

export interface BrowserEmbeddedCdpTarget {
	/** Local loopback CDP endpoint exposed by Electron (e.g. http://127.0.0.1:19222). */
	cdpUrl: string;
	/** Exact CDP targetId of the embedded WebContentsView (strictly matched). */
	targetId?: string;
	/** Optional URL matcher fallback when targetId is unavailable (never matches file:// or devtools://). */
	matchUrl?: (url: string) => boolean;
	/** Optional extra URL exclusion filter (file:// and devtools:// are always excluded in embedded mode). */
	excludeUrl?: (url: string) => boolean;
}

export interface BrowserEmbeddedCdpProvider {
	/** Ensures the embedded WebContentsView exists, opens/focuses the Browser tab, and returns its CDP target info. */
	ensureTarget(): Promise<BrowserEmbeddedCdpTarget>;
	/** Optional callback invoked when a Worker reuses an already-attached embedded page. */
	onWorkerActivity?: () => void;
}

export interface BrowserSessionManagerOptions {
	allowedDomains?: readonly string[];
	idleTimeoutMs?: number;
	executablePath?: string;
	/** Default false (visible Chromium window or inline embedded browser so the user can watch & take over). */
	headless?: boolean;
	/** Persistent Chromium profile directory (preserves cookies, localStorage, SSO, 2FA, QR logins). */
	userDataDir?: string;
	/** Optional external CDP URL (e.g. http://127.0.0.1:9222) to attach to an already-running Chrome/Chromium instance. */
	cdpUrl?: string;
	/** Optional Desktop inline embedded WebContentsView CDP provider (strictly isolated from the main React UI window). */
	embeddedCdpProvider?: BrowserEmbeddedCdpProvider;
	/** Injectable persistent-context launcher for tests. */
	persistentLauncher?: BrowserPersistentLauncher;
	/** Injectable CDP connector for tests. */
	cdpConnector?: BrowserCdpConnector;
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
	} = {},
): Promise<{ ok: true; url: URL } | { ok: false; code: string; message: string }> {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		return { ok: false, code: "INVALID_URL", message: "URL must be a non-empty http:// or https:// URL." };
	}
	if (/[\x00-\x1f\x7f]/.test(trimmed)) {
		return { ok: false, code: "INVALID_URL", message: "URL contains control characters." };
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

	const host = parsed.hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "");
	if (opts.allowedDomains && opts.allowedDomains.length > 0 && !isDomainAllowed(host, opts.allowedDomains)) {
		return {
			ok: false,
			code: "DOMAIN_NOT_ALLOWED",
			message: `Host "${host}" is outside the host allowed domain list.`,
		};
	}
	return { ok: true, url: parsed };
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

function isDisallowedEmbeddedTargetUrl(rawUrl: string): boolean {
	const lower = rawUrl.trim().toLowerCase();
	return (
		lower.startsWith("file://") ||
		lower.startsWith("devtools://") ||
		lower.startsWith("chrome-devtools://") ||
		lower.startsWith("chrome-extension://")
	);
}

async function resolveCdpTargetId(context: BrowserLikeContext, page: BrowserLikePage): Promise<string | undefined> {
	if (!context.newCDPSession) return undefined;
	let session: BrowserLikeCdpSession | undefined;
	try {
		session = await context.newCDPSession(page);
		const res = (await session.send("Target.getTargetInfo")) as {
			targetInfo?: { targetId?: string };
		};
		const id = res?.targetInfo?.targetId;
		return typeof id === "string" && id.length > 0 ? id : undefined;
	} catch {
		return undefined;
	} finally {
		if (session) {
			await session.detach().catch(() => {});
		}
	}
}

export async function selectStrictEmbeddedCdpPage(
	browser: BrowserLikeInstance,
	target: Pick<BrowserEmbeddedCdpTarget, "targetId" | "matchUrl" | "excludeUrl">,
): Promise<{ context: BrowserLikeContext; page: BrowserLikePage } | null> {
	const candidates: Array<{ context: BrowserLikeContext; page: BrowserLikePage }> = [];
	for (const context of browser.contexts()) {
		for (const page of context.pages()) {
			if (page.isClosed()) continue;
			const url = page.url();
			if (isDisallowedEmbeddedTargetUrl(url)) continue;
			if (target.excludeUrl?.(url)) continue;
			candidates.push({ context, page });
		}
	}

	if (target.targetId) {
		for (const candidate of candidates) {
			const pageTargetId = await resolveCdpTargetId(candidate.context, candidate.page);
			if (pageTargetId === target.targetId) {
				return candidate;
			}
		}
		return null;
	}

	if (target.matchUrl) {
		for (const candidate of candidates) {
			if (target.matchUrl(candidate.page.url())) {
				return candidate;
			}
		}
		return null;
	}

	// Strict fail-closed: never blindly grab an arbitrary Electron page (could be the main React UI window).
	return null;
}

export class BrowserSessionManager {
	private readonly allowedDomains: readonly string[];
	private readonly idleTimeoutMs: number;
	private readonly explicitExecutablePath?: string;
	private readonly headless: boolean;
	private readonly userDataDir: string;
	private readonly cdpUrl?: string;
	private readonly embeddedCdpProvider?: BrowserEmbeddedCdpProvider;
	private readonly persistentLauncher?: BrowserPersistentLauncher;
	private readonly cdpConnector?: BrowserCdpConnector;
	private readonly redactText: (text: string, maxChars?: number) => string;

	private browser?: BrowserLikeInstance;
	private context?: BrowserLikeContext;
	private page?: BrowserLikePage;
	private attachedOverCdp = false;
	private attachedEmbedded = false;
	private inFlightOps = 0;
	private idleTimer?: NodeJS.Timeout;
	private launching?: Promise<BrowserLikePage>;
	private closed = false;
	private launchCount = 0;
	private opChain: Promise<unknown> = Promise.resolve();
	private readonly diagnostics: BrowserDiagnosticEntry[] = [];
	private readonly attachedDiagnosticPages = new WeakSet<BrowserLikePage>();

	constructor(opts: BrowserSessionManagerOptions = {}) {
		this.allowedDomains = opts.allowedDomains ?? [];
		this.idleTimeoutMs = opts.idleTimeoutMs ?? BROWSER_DEFAULT_IDLE_TIMEOUT_MS;
		this.explicitExecutablePath = opts.executablePath;
		this.headless = opts.headless === true;
		this.userDataDir = opts.userDataDir?.trim() || path.join(os.tmpdir(), "mini-buddy-browser-profile");
		const trimmedCdp = opts.cdpUrl?.trim();
		this.cdpUrl = trimmedCdp ? trimmedCdp : undefined;
		this.embeddedCdpProvider = opts.embeddedCdpProvider;
		this.persistentLauncher = opts.persistentLauncher;
		this.cdpConnector = opts.cdpConnector;
		this.redactText = opts.redactText ?? ((t, max) => (max !== undefined ? t.slice(0, max) : t));
	}

	isRunning(): boolean {
		if (!this.page || this.page.isClosed()) return false;
		if (this.attachedOverCdp) {
			return Boolean(this.browser?.isConnected());
		}
		return Boolean(this.context && (this.browser ? this.browser.isConnected() : true));
	}

	isAttachedOverCdp(): boolean {
		return this.attachedOverCdp;
	}

	isAttachedEmbedded(): boolean {
		return this.attachedEmbedded;
	}

	hasEmbeddedProvider(): boolean {
		return Boolean(this.embeddedCdpProvider && !this.cdpUrl && !this.headless);
	}

	getLaunchCount(): number {
		return this.launchCount;
	}

	async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
		const prev = this.opChain;
		let release!: () => void;
		this.opChain = new Promise<void>((resolve) => {
			release = resolve;
		});
		await prev;
		try {
			return await fn();
		} finally {
			release();
		}
	}

	private pushDiagnostic(entry: BrowserDiagnosticEntry): void {
		this.diagnostics.push(entry);
		if (this.diagnostics.length > MAX_BROWSER_DIAGNOSTICS) {
			this.diagnostics.splice(0, this.diagnostics.length - MAX_BROWSER_DIAGNOSTICS);
		}
	}

	private attachPageDiagnostics(page: BrowserLikePage): void {
		if (typeof page.on !== "function" || this.attachedDiagnosticPages.has(page)) return;
		this.attachedDiagnosticPages.add(page);
		try {
			page.on("console", (msg: { type?: () => string; text?: () => string }) => {
				const level = typeof msg?.type === "function" ? msg.type() : "";
				if (level !== "error" && level !== "warning") return;
				const text = typeof msg?.text === "function" ? msg.text() : String(msg);
				this.pushDiagnostic({
					type: "console",
					level,
					message: this.redactText(text, 400),
					timestamp: Date.now(),
				});
			});
			page.on("pageerror", (err: unknown) => {
				const text = err instanceof Error ? err.message : String(err);
				this.pushDiagnostic({
					type: "pageerror",
					message: this.redactText(text, 400),
					timestamp: Date.now(),
				});
			});
			page.on("response", (res: { status?: () => number; url?: () => string }) => {
				const status = typeof res?.status === "function" ? res.status() : 0;
				if (status < 400) return;
				const url = typeof res?.url === "function" ? this.redactText(res.url(), 300) : "";
				this.pushDiagnostic({
					type: "http_error",
					status,
					url,
					message: `HTTP ${status}${url ? ` ${url}` : ""}`,
					timestamp: Date.now(),
				});
			});
		} catch {
			// Best-effort diagnostics listener attachment.
		}
	}

	getDiagnostics(): readonly BrowserDiagnosticEntry[] {
		return this.diagnostics.slice();
	}

	clearDiagnostics(): void {
		this.diagnostics.length = 0;
	}

	async validateUrl(rawUrl: string) {
		return validateBrowserNavigationUrl(rawUrl, {
			allowedDomains: this.allowedDomains,
		});
	}

	beginActivity(): void {
		this.inFlightOps++;
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
	}

	endActivity(): void {
		if (this.inFlightOps > 0) this.inFlightOps--;
		if (this.inFlightOps === 0 && this.isRunning()) {
			this.resetIdleTimer();
		}
	}

	private resetIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
		if (this.closed || this.idleTimeoutMs <= 0 || this.inFlightOps > 0) return;
		this.idleTimer = setTimeout(() => {
			void this.closeActiveSession();
		}, this.idleTimeoutMs);
		this.idleTimer.unref?.();
	}

	async getPage(): Promise<{ ok: true; page: BrowserLikePage } | { ok: false; code: string; message: string }> {
		if (this.closed) {
			return { ok: false, code: "MANAGER_CLOSED", message: "Browser manager has been shut down." };
		}
		if (this.isRunning() && this.page) {
			this.attachPageDiagnostics(this.page);
			if (this.attachedEmbedded) {
				this.embeddedCdpProvider?.onWorkerActivity?.();
			}
			this.resetIdleTimer();
			return { ok: true, page: this.page };
		}
		if (this.launching) {
			try {
				const page = await this.launching;
				this.attachPageDiagnostics(page);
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
			this.attachPageDiagnostics(page);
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
		// Mode 1: Attach to an already-running Chrome/Chromium instance over CDP.
		if (this.cdpUrl) {
			const browser = this.cdpConnector
				? await this.cdpConnector(this.cdpUrl)
				: ((await (
						await import("playwright-core")
					).chromium.connectOverCDP(this.cdpUrl)) as unknown as BrowserLikeInstance);
			this.launchCount++;
			try {
				const existingContexts = browser.contexts();
				const context = existingContexts[0] ?? (await browser.newContext({ ignoreHTTPSErrors: true }));
				const existingPage = context.pages().find((p) => !p.isClosed());
				const page = existingPage ?? (await context.newPage());
				if (this.closed) {
					// Non-destructive disconnect only: never close the user's tabs/windows in external Chrome.
					await withTimeout(
						browser.close().catch(() => {}),
						BROWSER_CLOSE_TIMEOUT_MS,
					);
					throw new Error("Browser manager closed during CDP attach.");
				}
				this.browser = browser;
				this.context = context;
				this.page = page;
				this.attachedOverCdp = true;
				this.attachedEmbedded = false;
				return page;
			} catch (err) {
				await withTimeout(
					browser.close().catch(() => {}),
					BROWSER_CLOSE_TIMEOUT_MS,
				);
				throw err;
			}
		}

		// Mode 2: Attach to Desktop's inline embedded WebContentsView over local loopback CDP (strict target isolation).
		if (this.embeddedCdpProvider && !this.headless) {
			const target = await this.embeddedCdpProvider.ensureTarget();
			const browser = this.cdpConnector
				? await this.cdpConnector(target.cdpUrl)
				: ((await (
						await import("playwright-core")
					).chromium.connectOverCDP(target.cdpUrl)) as unknown as BrowserLikeInstance);
			this.launchCount++;
			try {
				const matched = await selectStrictEmbeddedCdpPage(browser, target);
				if (!matched) {
					throw new Error(
						"EMBEDDED_TARGET_NOT_FOUND: Could not locate the embedded WebContentsView CDP target (refusing to attach to the main UI window).",
					);
				}
				if (this.closed) {
					await withTimeout(
						browser.close().catch(() => {}),
						BROWSER_CLOSE_TIMEOUT_MS,
					);
					throw new Error("Browser manager closed during embedded CDP attach.");
				}
				this.browser = browser;
				this.context = matched.context;
				this.page = matched.page;
				this.attachedOverCdp = true;
				this.attachedEmbedded = true;
				return matched.page;
			} catch (err) {
				await withTimeout(
					browser.close().catch(() => {}),
					BROWSER_CLOSE_TIMEOUT_MS,
				);
				throw err;
			}
		}

		// Mode 3: Launch local persistent Chromium context (headless or standalone outside Electron).
		fs.mkdirSync(this.userDataDir, { recursive: true });
		const launchArgs = ["--no-first-run", "--disable-default-apps"];
		if (!this.headless) {
			launchArgs.push("--window-size=1280,860");
		}
		if (process.platform === "linux" && process.env.MINI_BUDDY_BROWSER_NO_SANDBOX !== "0") {
			launchArgs.push("--no-sandbox", "--disable-setuid-sandbox");
		}
		const viewport = this.headless ? { width: 1280, height: 800 } : null;

		let context: BrowserLikeContext;
		if (this.persistentLauncher) {
			context = await this.persistentLauncher({
				userDataDir: this.userDataDir,
				executablePath: this.explicitExecutablePath,
				headless: this.headless,
				ignoreHTTPSErrors: true,
				viewport,
				args: launchArgs,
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
			context = (await pw.chromium.launchPersistentContext(this.userDataDir, {
				headless: this.headless,
				executablePath,
				ignoreHTTPSErrors: true,
				viewport,
				args: launchArgs,
			})) as unknown as BrowserLikeContext;
		}

		this.launchCount++;
		try {
			// Enforce optional allowedDomains only when explicitly configured; never block localhost/LAN by default.
			if (this.allowedDomains.length > 0 && context.route) {
				await context.route("**/*", async (route) => {
					const req = route.request();
					const reqUrl = req.url();
					if (reqUrl === "about:blank" || !req.isNavigationRequest()) {
						await route.continue();
						return;
					}
					const check = await this.validateUrl(reqUrl);
					if (!check.ok) {
						await route.abort("blockedbyclient");
						return;
					}
					await route.continue();
				});
			}

			const existingPage = context.pages().find((p) => !p.isClosed());
			const page = existingPage ?? (await context.newPage());
			const browser = context.browser?.() ?? undefined;
			if (this.closed) {
				await withTimeout(
					context.close().catch(() => {}),
					BROWSER_CLOSE_TIMEOUT_MS,
				);
				throw new Error("Browser manager closed during launch.");
			}
			this.browser = browser;
			this.context = context;
			this.page = page;
			this.attachedOverCdp = false;
			this.attachedEmbedded = false;
			return page;
		} catch (err) {
			await withTimeout(
				context.close().catch(() => {}),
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
		const wasCdp = this.attachedOverCdp;
		this.page = undefined;
		this.context = undefined;
		this.browser = undefined;
		this.attachedOverCdp = false;
		this.attachedEmbedded = false;

		if (wasCdp) {
			// Lifecycle safety for CDP: disconnect Playwright's CDP client ONLY.
			// Never close the user's pages/context or kill their external Chrome process.
			if (browser) {
				await withTimeout(
					browser.close().catch(() => {}),
					BROWSER_CLOSE_TIMEOUT_MS,
				);
			}
			return;
		}

		// Local persistent context: closing the context flushes profile state and cleanly terminates Chromium.
		if (context) {
			await withTimeout(
				context.close().catch(() => {}),
				BROWSER_CLOSE_TIMEOUT_MS,
			);
		} else if (page && !page.isClosed()) {
			await withTimeout(
				page.close().catch(() => {}),
				BROWSER_CLOSE_TIMEOUT_MS,
			);
		}
	}

	async close(): Promise<void> {
		this.closed = true;
		if (this.launching) {
			await this.launching.catch(() => {});
		}
		await this.closeActiveSession();
	}
}

const BrowserToolParams = obj({
	action: str({
		description:
			"Browser action to perform: 'navigate', 'extract', 'click', 'fill', 'press', 'screenshot', 'back', 'reload', 'diagnostics', 'inspect', or 'close'.",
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
			"Playwright browser automation for Workers (visible Chromium window with persistent profile by default, or attached via CDP): navigate local/LAN/public http(s) URLs, extract visible text/links/page structure, click/fill/press interactive elements, capture screenshots, or close the browser session.",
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

			return opts.manager.runExclusive(async () => {
				if (signal?.aborted) {
					return browserError(action || "unknown", "ABORTED", "Browser action aborted.", redact);
				}

				if (action === "close") {
					opts.manager.clearDiagnostics();
					await opts.manager.closeActiveSession();
					return {
						content: [{ type: "text", text: "Browser session closed." }],
						details: { ok: true, action: "close", contentTrust: "untrusted_external_web" },
					};
				}

				if (action === "diagnostics" || action === "inspect") {
					const items = opts.manager.getDiagnostics();
					const currentUrl = opts.manager.isRunning()
						? await opts.manager.getPage().then((r) => (r.ok ? redact(r.page.url(), 1_000) : undefined))
						: undefined;
					const lines =
						items.length > 0
							? items.map(
									(d) =>
										`- [${d.type}${d.level ? `:${d.level}` : ""}${d.status ? `:${d.status}` : ""}] ${d.message}`,
								)
							: ["(no console errors, page errors, or HTTP >=400 responses recorded)"];
					return {
						content: [
							{
								type: "text",
								text: [
									...(currentUrl ? [`URL: ${currentUrl}`] : []),
									`Diagnostics (${items.length}):`,
									...lines,
								].join("\n"),
							},
						],
						details: {
							ok: true,
							action,
							...(currentUrl ? { url: currentUrl } : {}),
							contentTrust: "untrusted_external_web",
						},
					};
				}

				const timeoutMs = clampTimeout(params.timeoutMs);
				const waitUntil: BrowserWaitUntil =
					params.waitUntil === "load" ||
					params.waitUntil === "networkidle" ||
					params.waitUntil === "domcontentloaded"
						? params.waitUntil
						: "domcontentloaded";

				if (action === "navigate") {
					const rawUrl = params.url?.trim() ?? "";
					const check = await opts.manager.validateUrl(rawUrl);
					if (!check.ok) {
						return browserError("navigate", check.code, check.message, redact);
					}
					opts.manager.beginActivity();
					try {
						const acquired = await opts.manager.getPage();
						if (!acquired.ok) {
							return browserError("navigate", acquired.code, acquired.message, redact);
						}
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
					} finally {
						opts.manager.endActivity();
					}
				}

				if (!opts.manager.isRunning() && !opts.manager.hasEmbeddedProvider()) {
					return browserError(
						action || "unknown",
						"NO_ACTIVE_PAGE",
						"No active browser page. Call browser(action='navigate', url='https://...') first.",
						redact,
					);
				}

				opts.manager.beginActivity();
				try {
					const acquired = await opts.manager.getPage();
					if (!acquired.ok) {
						return browserError(action || "unknown", acquired.code, acquired.message, redact);
					}
					const page = acquired.page;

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
										text: [`URL: ${currentUrl}`, `Title: ${title}`, "", body || "(no links found)"].join(
											"\n",
										),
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
							return browserError(
								"click",
								"INVALID_PARAMS",
								"Parameter 'selector' is required for click.",
								redact,
							);
						await page.locator(selector).first().click({ timeout: timeoutMs });
						const postUrl = page.url();
						const postCheck = await opts.manager.validateUrl(postUrl);
						if (!postCheck.ok) {
							await opts.manager.closeActiveSession();
							return browserError(
								"click",
								postCheck.code,
								`Click navigated to a disallowed target: ${postCheck.message}`,
								redact,
							);
						}
						const currentUrl = redact(postUrl, 1_000);
						const title = redact(await page.title().catch(() => ""), 300);
						return {
							content: [
								{
									type: "text",
									text: `Clicked selector: ${redact(selector, 200)}\nURL: ${currentUrl}\nTitle: ${title}`,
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
							return browserError(
								"fill",
								"INVALID_PARAMS",
								"Parameter 'selector' is required for fill.",
								redact,
							);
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
						const postUrl = page.url();
						const postCheck = await opts.manager.validateUrl(postUrl);
						if (!postCheck.ok) {
							await opts.manager.closeActiveSession();
							return browserError(
								"press",
								postCheck.code,
								`Key press navigated to a disallowed target: ${postCheck.message}`,
								redact,
							);
						}
						const currentUrl = redact(postUrl, 1_000);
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
						const metaText = `Captured PNG screenshot (${buf.length} bytes) of ${currentUrl}${title ? ` (${title})` : ""}.`;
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
						const postUrl = page.url();
						const postCheck = await opts.manager.validateUrl(postUrl);
						if (!postCheck.ok) {
							await opts.manager.closeActiveSession();
							return browserError(
								action,
								postCheck.code,
								`Action "${action}" navigated to a disallowed target: ${postCheck.message}`,
								redact,
							);
						}
						const currentUrl = redact(postUrl, 1_000);
						const title = redact(await page.title().catch(() => ""), 300);
						const status = resp?.status();
						return {
							content: [
								{
									type: "text",
									text: `Action: ${action}\nURL: ${currentUrl}\nTitle: ${title}${status !== undefined ? `\nStatus: ${status}` : ""}`,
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
						`Unsupported browser action "${action}". Allowed actions: navigate, extract, click, fill, press, screenshot, back, reload, diagnostics, inspect, close.`,
						redact,
					);
				} catch (err) {
					return browserError(
						action || "unknown",
						"ACTION_FAILED",
						err instanceof Error ? err.message : String(err),
						redact,
					);
				} finally {
					opts.manager.endActivity();
				}
			});
		},
	};
}
