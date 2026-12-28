import { Menu, Notification, nativeImage, Tray } from "electron";
import type { CapturedNotification } from "../shared/contracts.ts";

// 32x32 minimal companion PNG generated offline via raw BMP/SVG? Electron nativeImage supports SVG data URL cleanly on Windows!
const TRAY_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="6.5" fill="#26262a"/><rect x="6.5" y="7.5" width="11" height="8" rx="4" fill="none" stroke="#f8f8fa" stroke-width="1.8"/><circle cx="10.2" cy="11.5" r="1.2" fill="#f8f8fa"/><circle cx="13.8" cy="11.5" r="1.2" fill="#fa6a2c"/><path d="M9.5 18.1c1.3.7 3.7.7 5 0" fill="none" stroke="#f8f8fa" stroke-width="1.7" stroke-linecap="round"/></svg>`;

function buildTrayImage() {
	// Using a 1x1 fallback bitmap if SVG data URL ever returns empty on a headless Windows build.
	const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(TRAY_ICON_SVG)}`;
	const img = nativeImage.createFromDataURL(dataUrl);
	if (!img.isEmpty()) return img.resize({ width: 16, height: 16 });
	// Minimal 16x16 dark slate PNG with amber accent dot (valid solid RGBA bitmap).
	const size = 16;
	const buf = Buffer.alloc(size * size * 4);
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const i = (y * size + x) * 4;
			const isDot = x >= 10 && x <= 12 && y >= 4 && y <= 6;
			// BGRA byte order for Electron createFromBitmap on Windows
			buf[i] = isDot ? 0x2c : 0x2a;
			buf[i + 1] = isDot ? 0x6a : 0x26;
			buf[i + 2] = isDot ? 0xfa : 0x26;
			buf[i + 3] = 0xff;
		}
	}
	return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

export interface DesktopNotificationInput {
	kind: "reminder" | "report" | "waiting_input" | "waiting_approval" | "error";
	sessionId: string;
	workerSessionId?: string;
	title: string;
	body: string;
}

export interface TrayNotifyOptions {
	captureOnly?: boolean;
	isWindowFocusedOn: (sessionId: string) => boolean;
	onShowWindow: (target?: { sessionId?: string; workerSessionId?: string }) => void;
	onQuit: () => void;
}

export class TrayAndNotifier {
	private tray: Tray | null = null;
	private readonly captureOnly: boolean;
	private readonly isWindowFocusedOn: (sessionId: string) => boolean;
	private readonly onShowWindow: (target?: { sessionId?: string; workerSessionId?: string }) => void;
	private readonly onQuit: () => void;
	private readonly captured: CapturedNotification[] = [];
	private lastPendingCount = 0;
	private activeNotifications = new Set<Notification>();

	constructor(opts: TrayNotifyOptions) {
		this.captureOnly = Boolean(opts.captureOnly);
		this.isWindowFocusedOn = opts.isWindowFocusedOn;
		this.onShowWindow = opts.onShowWindow;
		this.onQuit = opts.onQuit;
	}

	initTray(): boolean {
		if (this.tray) return true;
		try {
			const tray = new Tray(buildTrayImage());
			tray.setToolTip("mini-buddy 个人秘书");
			tray.on("click", () => this.onShowWindow());
			tray.on("double-click", () => this.onShowWindow());
			this.tray = tray;
			this.updateMenu(this.lastPendingCount);
			return true;
		} catch {
			this.tray = null;
			return false;
		}
	}

	isTrayAvailable(): boolean {
		return this.tray !== null;
	}

	updateMenu(pendingCount: number): void {
		this.lastPendingCount = pendingCount;
		if (!this.tray) return;
		const statusLabel = pendingCount > 0 ? `有 ${pendingCount} 项待你处理` : "后台正常运行";
		this.tray.setToolTip(pendingCount > 0 ? `mini-buddy · ${pendingCount} 项待处理` : "mini-buddy 个人秘书");
		this.tray.setContextMenu(
			Menu.buildFromTemplate([
				{ label: statusLabel, enabled: false },
				{ type: "separator" },
				{ label: "打开主窗口", click: () => this.onShowWindow() },
				{ type: "separator" },
				{ label: "彻底退出", click: () => this.onQuit() },
			]),
		);
	}

	/**
	 * Restrained privacy-first notification delivery:
	 * - Never double-alerts when the user is already focused on the target conversation.
	 * - Never carries raw file content, diffs, or secrets (caller supplies concise summary only).
	 * - Clicking navigates ONLY; never auto-approves or answers requests.
	 */
	notify(input: DesktopNotificationInput): boolean {
		if (this.isWindowFocusedOn(input.sessionId)) {
			return false;
		}
		const record: CapturedNotification = {
			id: `ntf_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
			kind: input.kind,
			sessionId: input.sessionId,
			...(input.workerSessionId ? { workerSessionId: input.workerSessionId } : {}),
			title: input.title.slice(0, 80),
			body: input.body.slice(0, 140),
			createdAt: Date.now(),
		};
		this.captured.push(record);
		if (this.captured.length > 50) this.captured.splice(0, this.captured.length - 50);

		if (this.captureOnly) {
			return true;
		}
		if (!Notification.isSupported()) {
			return false;
		}
		try {
			const n = new Notification({
				title: record.title,
				body: record.body,
				silent: input.kind === "report",
			});
			this.activeNotifications.add(n);
			n.on("click", () => {
				this.onShowWindow({ sessionId: input.sessionId, workerSessionId: input.workerSessionId });
			});
			n.on("close", () => {
				this.activeNotifications.delete(n);
			});
			n.show();
			return true;
		} catch {
			return false;
		}
	}

	getCaptured(): CapturedNotification[] {
		return [...this.captured];
	}

	simulateNotificationClick(id: string): boolean {
		const found = this.captured.find((c) => c.id === id);
		if (!found) return false;
		this.onShowWindow({ sessionId: found.sessionId, workerSessionId: found.workerSessionId });
		return true;
	}

	destroy(): void {
		for (const n of this.activeNotifications) {
			n.close();
		}
		this.activeNotifications.clear();
		if (this.tray) {
			this.tray.destroy();
			this.tray = null;
		}
	}
}
