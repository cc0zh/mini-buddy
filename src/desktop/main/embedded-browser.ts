import { type BrowserWindow, session, shell, WebContentsView } from "electron";
import type { BrowserEmbeddedCdpProvider, BrowserEmbeddedCdpTarget } from "../../tools/browser.ts";
import type { ActionResult, EmbeddedBrowserBounds, EmbeddedBrowserStateView } from "../shared/contracts.ts";

export const EMBEDDED_BROWSER_PARTITION = "persist:mini-buddy-browser";

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
	const parts = hostname.split(".");
	if (parts.length !== 4) return null;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const n = Number(part);
		if (!Number.isInteger(n) || n < 0 || n > 255) return null;
		octets.push(n);
	}
	return octets as [number, number, number, number];
}

function isLoopbackOrPrivateIpv4(hostname: string): boolean {
	const octets = parseIpv4Octets(hostname);
	if (!octets) return false;
	const [a, b] = octets;
	// 127.0.0.0/8 (loopback)
	if (a === 127) return true;
	// 10.0.0.0/8 (RFC1918)
	if (a === 10) return true;
	// 172.16.0.0/12 (RFC1918)
	if (a === 172 && b >= 16 && b <= 31) return true;
	// 192.168.0.0/16 (RFC1918)
	if (a === 192 && b === 168) return true;
	return false;
}

/**
 * Determine whether a hostname is a local loopback or LAN address where self-signed
 * HTTPS certificates should be tolerated for personal local tool ergonomics.
 * All public HTTPS origins MUST use normal Chromium TLS verification (`-3`).
 */
export function shouldAllowSelfSignedCert(rawHostname: string): boolean {
	let host = rawHostname.trim().toLowerCase();
	if (!host) return false;
	if (host.startsWith("[") && host.endsWith("]")) {
		host = host.slice(1, -1);
	}
	if (host.endsWith(".")) {
		host = host.slice(0, -1);
	}
	if (!host) return false;
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
		return true;
	}
	if (host === "::1" || host === "0:0:0:0:0:0:0:1") {
		return true;
	}
	if (host.startsWith("::ffff:")) {
		const mapped = host.slice("::ffff:".length);
		if (isLoopbackOrPrivateIpv4(mapped)) return true;
	}
	return isLoopbackOrPrivateIpv4(host);
}

/**
 * Electron `session.setCertificateVerifyProc` return code:
 * - `0`: accept certificate (only for loopback / LAN / `.local`)
 * - `-3`: defer to Chromium's default certificate verification (all public HTTPS origins)
 */
export function resolveCertificateVerifyResult(hostname: string): 0 | -3 {
	return shouldAllowSelfSignedCert(hostname) ? 0 : -3;
}

export interface EmbeddedBrowserDebugInfo {
	hasView: boolean;
	visible: boolean;
	bounds: { x: number; y: number; width: number; height: number };
	url: string;
	title: string;
	cdpUrl?: string;
	targetId?: string;
}

export interface EmbeddedBrowserManagerOptions {
	cdpUrl?: string;
	resolveCdpUrl?: () => string | undefined;
	onStateChange: (state: EmbeddedBrowserStateView, opts?: { focusTab?: boolean }) => void;
}

function normalizeUserBrowserUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
	const trimmed = raw.trim();
	if (!trimmed) {
		return { ok: false, error: "请输入有效的网址。" };
	}
	if (/[\x00-\x1f\x7f]/.test(trimmed)) {
		return { ok: false, error: "网址包含非法控制字符。" };
	}
	let candidate = trimmed;
	if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
		const isLocal =
			/^localhost(?::\d+)?(?:\/|$)/i.test(candidate) ||
			/^127\.\d+\.\d+\.\d+(?::\d+)?(?:\/|$)/.test(candidate) ||
			/^192\.168\.\d+\.\d+(?::\d+)?(?:\/|$)/.test(candidate) ||
			/^10\.\d+\.\d+\.\d+(?::\d+)?(?:\/|$)/.test(candidate) ||
			/^\[::1\](?::\d+)?(?:\/|$)/.test(candidate);
		candidate = `${isLocal ? "http://" : "https://"}${candidate}`;
	}
	try {
		const parsed = new URL(candidate);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return { ok: false, error: `不支持的协议「${parsed.protocol}」，仅支持 http:// 与 https://。` };
		}
		return { ok: true, url: parsed.toString() };
	} catch {
		return { ok: false, error: "网址格式无效，请输入 http:// 或 https:// 地址。" };
	}
}

export class EmbeddedBrowserManager {
	private cdpUrl?: string;
	private readonly resolveCdpUrlFn?: () => string | undefined;
	private readonly onStateChange: (state: EmbeddedBrowserStateView, opts?: { focusTab?: boolean }) => void;

	private mainWindow: BrowserWindow | null = null;
	private view: WebContentsView | null = null;
	private attachedToWindow: BrowserWindow | null = null;
	private partitionConfigured = false;
	private cachedTargetId?: string;

	private open = false;
	private visible = false;
	private currentBounds = { x: 0, y: 0, width: 0, height: 0 };
	private url = "";
	private title = "";
	private loading = false;
	private canGoBack = false;
	private canGoForward = false;
	private lastError?: string;
	private disposed = false;

	constructor(opts: EmbeddedBrowserManagerOptions) {
		this.cdpUrl = opts.cdpUrl?.trim() || undefined;
		this.resolveCdpUrlFn = opts.resolveCdpUrl;
		this.onStateChange = opts.onStateChange;
	}

	getCdpUrl(): string | undefined {
		if (!this.cdpUrl && this.resolveCdpUrlFn) {
			const resolved = this.resolveCdpUrlFn()?.trim();
			if (resolved) this.cdpUrl = resolved;
		}
		return this.cdpUrl;
	}

	isAvailable(): boolean {
		return !this.disposed && Boolean(this.getCdpUrl());
	}

	attachWindow(win: BrowserWindow | null): void {
		if (this.mainWindow === win) return;
		this.detachFromCurrentWindow();
		this.mainWindow = win;
		if (win && !win.isDestroyed() && this.view && !this.view.webContents.isDestroyed()) {
			win.contentView.addChildView(this.view);
			this.attachedToWindow = win;
			this.view.setBounds(this.visible ? this.currentBounds : { x: 0, y: 0, width: 0, height: 0 });
			this.view.setVisible(this.visible);
		}
	}

	private detachFromCurrentWindow(): void {
		if (this.attachedToWindow && !this.attachedToWindow.isDestroyed() && this.view) {
			try {
				this.attachedToWindow.contentView.removeChildView(this.view);
			} catch {
				// ignore if already removed
			}
		}
		this.attachedToWindow = null;
	}

	private configurePartition(): void {
		if (this.partitionConfigured) return;
		this.partitionConfigured = true;
		const ses = session.fromPartition(EMBEDDED_BROWSER_PARTITION);
		// Accept self-signed certificates only for loopback / LAN / .local hosts;
		// defer all public HTTPS origins to normal Chromium TLS verification (-3).
		ses.setCertificateVerifyProc((request, callback) => {
			callback(resolveCertificateVerifyResult(request.hostname));
		});
	}

	private ensureView(): WebContentsView {
		if (this.view && !this.view.webContents.isDestroyed()) {
			if (this.mainWindow && !this.mainWindow.isDestroyed() && this.attachedToWindow !== this.mainWindow) {
				this.detachFromCurrentWindow();
				this.mainWindow.contentView.addChildView(this.view);
				this.attachedToWindow = this.mainWindow;
			}
			return this.view;
		}

		this.configurePartition();
		const view = new WebContentsView({
			webPreferences: {
				partition: EMBEDDED_BROWSER_PARTITION,
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
				spellcheck: false,
			},
		});

		this.view = view;
		this.cachedTargetId = undefined;
		view.setVisible(false);
		view.setBounds({ x: 0, y: 0, width: 0, height: 0 });

		if (this.mainWindow && !this.mainWindow.isDestroyed()) {
			this.mainWindow.contentView.addChildView(view);
			this.attachedToWindow = this.mainWindow;
		}

		const wc = view.webContents;

		// Redirect target="_blank" and window.open() popups inline inside the embedded view.
		wc.setWindowOpenHandler(({ url }) => {
			if (url && (url.startsWith("http://") || url.startsWith("https://"))) {
				void wc.loadURL(url);
			}
			return { action: "deny" };
		});

		const syncNavState = () => {
			if (this.disposed || wc.isDestroyed()) return;
			const rawUrl = wc.getURL();
			this.url = rawUrl === "about:blank" ? "" : rawUrl;
			this.title = wc.getTitle() || "";
			this.canGoBack = wc.navigationHistory.canGoBack();
			this.canGoForward = wc.navigationHistory.canGoForward();
			this.emitState();
		};

		wc.on("did-start-loading", () => {
			if (this.disposed || wc.isDestroyed()) return;
			this.loading = true;
			this.emitState();
		});

		wc.on("did-stop-loading", () => {
			if (this.disposed || wc.isDestroyed()) return;
			this.loading = false;
			syncNavState();
		});

		wc.on("did-navigate", () => {
			this.lastError = undefined;
			syncNavState();
		});

		wc.on("did-navigate-in-page", () => {
			this.lastError = undefined;
			syncNavState();
		});

		wc.on("page-title-updated", (_event, title) => {
			if (this.disposed || wc.isDestroyed()) return;
			this.title = title || "";
			this.emitState();
		});

		wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
			if (!isMainFrame || errorCode === -3) return; // Ignore ERR_ABORTED
			if (this.disposed || wc.isDestroyed()) return;
			this.loading = false;
			this.lastError = `${errorDescription || "页面加载失败"} (${errorCode})${validatedURL ? `: ${validatedURL}` : ""}`;
			this.emitState();
		});

		wc.on("destroyed", () => {
			if (this.view === view) {
				this.view = null;
				this.attachedToWindow = null;
				this.cachedTargetId = undefined;
				this.visible = false;
				this.loading = false;
			}
		});

		// Ensure a valid initial page target exists for CDP inspection.
		void wc.loadURL("about:blank").catch(() => {});

		return view;
	}

	private async resolveTargetId(view: WebContentsView): Promise<string | undefined> {
		if (this.cachedTargetId) return this.cachedTargetId;
		const wc = view.webContents;
		if (wc.isDestroyed()) return undefined;
		const dbg = wc.debugger;
		const alreadyAttached = dbg.isAttached();
		try {
			if (!alreadyAttached) {
				dbg.attach("1.3");
			}
			const res = (await dbg.sendCommand("Target.getTargetInfo")) as {
				targetInfo?: { targetId?: string };
			};
			const id = res?.targetInfo?.targetId;
			if (typeof id === "string" && id.length > 0) {
				this.cachedTargetId = id;
				return id;
			}
			return undefined;
		} catch {
			return undefined;
		} finally {
			if (!alreadyAttached && dbg.isAttached()) {
				try {
					dbg.detach();
				} catch {
					// ignore
				}
			}
		}
	}

	private emitState(opts?: { focusTab?: boolean }): void {
		if (this.disposed) return;
		this.onStateChange(this.getState(), opts);
	}

	getState(): EmbeddedBrowserStateView {
		return {
			available: this.isAvailable(),
			open: this.open,
			url: this.url,
			title: this.title,
			loading: this.loading,
			canGoBack: this.canGoBack,
			canGoForward: this.canGoForward,
			...(this.lastError ? { lastError: this.lastError } : {}),
		};
	}

	getDebugInfo(): EmbeddedBrowserDebugInfo {
		return {
			hasView: Boolean(this.view && !this.view.webContents.isDestroyed()),
			visible: this.visible,
			bounds: { ...this.currentBounds },
			url: this.url,
			title: this.title,
			cdpUrl: this.getCdpUrl(),
			targetId: this.cachedTargetId,
		};
	}

	async captureViewPngBase64(): Promise<string | null> {
		if (!this.view || this.view.webContents.isDestroyed() || !this.visible) return null;
		const img = await this.view.webContents.capturePage();
		return img.isEmpty() ? null : img.toPNG().toString("base64");
	}

	setBounds(bounds: EmbeddedBrowserBounds): void {
		if (this.disposed) return;
		const x = Number.isFinite(bounds.x) ? Math.max(0, Math.round(bounds.x)) : 0;
		const y = Number.isFinite(bounds.y) ? Math.max(0, Math.round(bounds.y)) : 0;
		const width = Number.isFinite(bounds.width) ? Math.max(0, Math.round(bounds.width)) : 0;
		const height = Number.isFinite(bounds.height) ? Math.max(0, Math.round(bounds.height)) : 0;
		const shouldShow = Boolean(bounds.visible) && width > 0 && height > 0;

		if (!shouldShow) {
			this.visible = false;
			this.currentBounds = { x: 0, y: 0, width: 0, height: 0 };
			if (this.view && !this.view.webContents.isDestroyed()) {
				this.view.setVisible(false);
				this.view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
			}
			return;
		}

		const view = this.ensureView();
		this.open = true;
		this.visible = true;
		this.currentBounds = { x, y, width, height };
		view.setBounds(this.currentBounds);
		view.setVisible(true);
	}

	async navigate(rawUrl: string): Promise<ActionResult> {
		if (this.disposed) return { ok: false, error: "内置浏览器已关闭。" };
		const normalized = normalizeUserBrowserUrl(rawUrl);
		if (!normalized.ok) {
			return { ok: false, error: normalized.error };
		}
		const view = this.ensureView();
		this.open = true;
		this.lastError = undefined;
		this.url = normalized.url;
		this.emitState();
		try {
			await view.webContents.loadURL(normalized.url);
			return { ok: true };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			// Ignore ERR_ABORTED when superseded by a newer navigation.
			if (msg.includes("ERR_ABORTED")) {
				return { ok: true };
			}
			this.lastError = msg;
			this.emitState();
			return { ok: false, error: msg };
		}
	}

	goBack(): ActionResult {
		const wc = this.view?.webContents;
		if (!wc || wc.isDestroyed() || !wc.navigationHistory.canGoBack()) {
			return { ok: false, error: "没有上一页历史记录。" };
		}
		wc.navigationHistory.goBack();
		return { ok: true };
	}

	goForward(): ActionResult {
		const wc = this.view?.webContents;
		if (!wc || wc.isDestroyed() || !wc.navigationHistory.canGoForward()) {
			return { ok: false, error: "没有下一页历史记录。" };
		}
		wc.navigationHistory.goForward();
		return { ok: true };
	}

	reload(): ActionResult {
		const wc = this.view?.webContents;
		if (!wc || wc.isDestroyed()) {
			return { ok: false, error: "当前没有可刷新的页面。" };
		}
		wc.reload();
		return { ok: true };
	}

	async openExternal(): Promise<ActionResult> {
		const currentUrl = this.view && !this.view.webContents.isDestroyed() ? this.view.webContents.getURL() : this.url;
		if (!currentUrl || (!currentUrl.startsWith("http://") && !currentUrl.startsWith("https://"))) {
			return { ok: false, error: "当前没有可在外部浏览器打开的网页。" };
		}
		await shell.openExternal(currentUrl);
		return { ok: true };
	}

	closeView(): ActionResult {
		this.open = false;
		this.visible = false;
		this.currentBounds = { x: 0, y: 0, width: 0, height: 0 };
		this.url = "";
		this.title = "";
		this.loading = false;
		this.canGoBack = false;
		this.canGoForward = false;
		this.lastError = undefined;
		this.cachedTargetId = undefined;

		const view = this.view;
		this.view = null;
		this.detachFromCurrentWindow();
		if (view && !view.webContents.isDestroyed()) {
			try {
				view.setVisible(false);
				view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
				view.webContents.close();
			} catch {
				// ignore
			}
		}
		this.emitState();
		return { ok: true };
	}

	createWorkerCdpProvider(): BrowserEmbeddedCdpProvider {
		return {
			ensureTarget: async (): Promise<BrowserEmbeddedCdpTarget> => {
				const cdpUrl = this.getCdpUrl();
				if (this.disposed || !cdpUrl) {
					throw new Error("内置浏览器 CDP 端口未启用。");
				}
				const view = this.ensureView();
				this.open = true;
				const targetId = await this.resolveTargetId(view);
				this.emitState({ focusTab: true });
				return {
					cdpUrl,
					targetId,
				};
			},
			onWorkerActivity: () => {
				if (!this.disposed) {
					this.open = true;
					this.emitState({ focusTab: true });
				}
			},
		};
	}

	dispose(): void {
		this.disposed = true;
		const view = this.view;
		this.view = null;
		this.detachFromCurrentWindow();
		this.mainWindow = null;
		if (view && !view.webContents.isDestroyed()) {
			try {
				view.webContents.close();
			} catch {
				// ignore
			}
		}
	}
}
