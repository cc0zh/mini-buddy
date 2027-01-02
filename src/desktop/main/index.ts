import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, safeStorage, shell } from "electron";
import { resolveBundledResourcesRoot } from "../../host/resources.ts";
import type {
	ApprovalMode,
	ComposerGhostCompleteRequest,
	EmbeddedBrowserBounds,
	ModelConnectionTestInput,
	RestartConfirmToken,
	SaveDesktopConfigInput,
	ScheduleFormInput,
	ThemeMode,
} from "../shared/contracts.ts";
import { DesktopController } from "./controller.ts";
import { EmbeddedBrowserManager } from "./embedded-browser.ts";
import { TrayAndNotifier } from "./tray-notify.ts";

// Enable local loopback CDP for shared Playwright control of the inline embedded WebContentsView.
// Respect any existing --remote-debugging-port switch (e.g., passed by user or Playwright _electron.launch()).
if (!app.commandLine.hasSwitch("remote-debugging-port")) {
	app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");
	const envPort = Number(process.env.MINI_BUDDY_EMBEDDED_CDP_PORT ?? "");
	const desiredPort = Number.isInteger(envPort) && envPort > 0 && envPort < 65536 ? String(envPort) : "0";
	app.commandLine.appendSwitch("remote-debugging-port", desiredPort);
}

function resolveElectronLoopbackCdpUrl(userDataDir: string): string | undefined {
	const rawSwitch = app.commandLine.getSwitchValue("remote-debugging-port")?.trim();
	const switchPort = Number(rawSwitch);
	if (Number.isInteger(switchPort) && switchPort > 0 && switchPort < 65536) {
		return `http://127.0.0.1:${switchPort}`;
	}
	try {
		const activePortPath = path.join(userDataDir, "DevToolsActivePort");
		if (fs.existsSync(activePortPath)) {
			const firstLine = fs.readFileSync(activePortPath, "utf8").split(/\r?\n/)[0]?.trim() ?? "";
			const filePort = Number(firstLine);
			if (Number.isInteger(filePort) && filePort > 0 && filePort < 65536) {
				return `http://127.0.0.1:${filePort}`;
			}
		}
	} catch {
		// ignore read races during startup
	}
	return undefined;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RENDERER_INDEX = path.join(__dirname, "renderer", "index.html");
const PRELOAD_PATH = path.join(__dirname, "preload.cjs");

let mainWindow: BrowserWindow | null = null;
let controller: DesktopController | null = null;
let embeddedBrowser: EmbeddedBrowserManager | null = null;
let trayNotifier: TrayAndNotifier | null = null;
let isQuitting = false;
let quitFinalized = false;

function getWindowBackground(theme: ThemeMode): string {
	const isDark = theme === "dark" || (theme === "system" && nativeTheme.shouldUseDarkColors);
	return isDark ? "#141416" : "#f4f4f5";
}

function showAndFocusWindow(target?: { sessionId?: string; workerSessionId?: string }): void {
	let targetSessionId = target?.sessionId;
	if (targetSessionId && controller) {
		const res = controller.selectConversation(targetSessionId);
		if (!res.ok) targetSessionId = undefined;
	}
	if (!mainWindow && controller) {
		mainWindow = createWindow(controller);
	}
	if (!mainWindow) return;
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.show();
	mainWindow.focus();
	if (target && (targetSessionId || target.workerSessionId)) {
		const payload = {
			type: "navigate" as const,
			...(targetSessionId ? { sessionId: targetSessionId } : {}),
			...(target.workerSessionId ? { workerSessionId: target.workerSessionId } : {}),
		};
		const win = mainWindow;
		if (win.webContents.isLoading()) {
			win.webContents.once("did-finish-load", () => {
				if (!win.isDestroyed()) win.webContents.send("mb:event", payload);
			});
		} else {
			win.webContents.send("mb:event", payload);
		}
	}
}

function requestFullQuit(): void {
	isQuitting = true;
	app.quit();
}

function createWindow(ctrl: DesktopController): BrowserWindow {
	const iconPath = path.join(resolveBundledResourcesRoot(), "icon.png");
	const win = new BrowserWindow({
		width: 1260,
		height: 800,
		minWidth: 720,
		minHeight: 520,
		frame: false,
		thickFrame: true,
		title: "mini-buddy",
		icon: iconPath,
		backgroundColor: getWindowBackground(ctrl.getTheme()),
		autoHideMenuBar: true,
		webPreferences: {
			preload: PRELOAD_PATH,
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			spellcheck: false,
			webviewTag: false,
		},
	});

	win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	win.webContents.on("will-navigate", (event, url) => {
		const isLocalFile = url.startsWith("file://") && url.includes("renderer");
		if (!isLocalFile) {
			event.preventDefault();
		}
	});

	win.webContents.session.webRequest.onHeadersReceived((details, callback) => {
		callback({
			responseHeaders: {
				...details.responseHeaders,
				"Content-Security-Policy": [
					"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';",
				],
			},
		});
	});

	void win.loadFile(RENDERER_INDEX);

	// Close-to-tray when tray is available (explains once); otherwise cleanly exit so no unreachable process remains.
	win.on("close", (event) => {
		if (isQuitting) return;
		if (trayNotifier?.isTrayAvailable()) {
			event.preventDefault();
			win.hide();
			if (!ctrl.isHideHintShown()) {
				ctrl.markHideHintShown();
				trayNotifier.notify({
					kind: "report",
					sessionId: "__tray_hint__",
					title: "mini-buddy 仍在后台运行",
					body: "定时提醒与后台任务会继续工作，可在托盘重新打开或彻底退出。",
				});
			}
		}
	});

	const pushMaxState = () => {
		if (!win.isDestroyed()) {
			win.webContents.send("mb:event", { type: "window_state", maximized: win.isMaximized() });
		}
	};
	win.on("maximize", pushMaxState);
	win.on("unmaximize", pushMaxState);

	win.on("closed", () => {
		if (mainWindow === win) {
			mainWindow = null;
			embeddedBrowser?.attachWindow(null);
		}
	});
	embeddedBrowser?.attachWindow(win);
	return win;
}

function registerIpc(ctrl: DesktopController): void {
	ipcMain.handle("mb:getSnapshot", () => ctrl.getSnapshot());
	ipcMain.handle("mb:loadOlderChat", () => ctrl.loadOlderChat());
	ipcMain.handle("mb:getHostRestartImpact", () => ctrl.getHostRestartImpact());
	ipcMain.handle("mb:saveConfig", (_e, input: SaveDesktopConfigInput, restartConfirm?: RestartConfirmToken) =>
		ctrl.saveConfig(input ?? {}, restartConfirm),
	);
	ipcMain.handle("mb:testModelConnection", (_e, input: ModelConnectionTestInput) => ctrl.testModelConnection(input));
	ipcMain.handle("mb:pickDirectory", async (_e, kind: "read" | "write") => {
		const target = mainWindow;
		if (!target) return { ok: false, paths: [] };
		const title = kind === "write" ? "选择可写工作目录（改动需经你确认）" : "选择只读资料目录";
		const res = await dialog.showOpenDialog(target, {
			title,
			properties: ["openDirectory", "multiSelections", "createDirectory"],
		});
		return { ok: !res.canceled, paths: res.canceled ? [] : res.filePaths };
	});
	ipcMain.handle("mb:sendMessage", (_e, text: string, targetSessionId?: string) =>
		ctrl.sendMessage(
			typeof text === "string" ? text : "",
			typeof targetSessionId === "string" ? targetSessionId : undefined,
		),
	);
	ipcMain.handle("mb:stopRun", (_e, sessionId: string, runId: string) =>
		ctrl.stopRun(String(sessionId ?? ""), String(runId ?? "")),
	);
	ipcMain.handle("mb:resumeInterruptedRun", (_e, sessionId: string, runId: string) =>
		ctrl.resumeInterruptedRun(String(sessionId ?? ""), String(runId ?? "")),
	);
	ipcMain.handle("mb:skipInterruptedRun", (_e, sessionId: string, runId: string) =>
		ctrl.skipInterruptedRun(String(sessionId ?? ""), String(runId ?? "")),
	);
	ipcMain.handle("mb:answerQuestion", (_e, sessionId: string, askId: string, text: string) =>
		ctrl.answerQuestion(String(sessionId ?? ""), String(askId ?? ""), String(text ?? "")),
	);
	ipcMain.handle(
		"mb:decideApproval",
		(_e, sessionId: string, askId: string, approved: boolean, note?: string, allowForSession?: boolean) =>
			ctrl.decideApproval(
				String(sessionId ?? ""),
				String(askId ?? ""),
				Boolean(approved),
				typeof note === "string" ? note : undefined,
				Boolean(allowForSession),
			),
	);
	ipcMain.handle(
		"mb:sendWorkerFollowUp",
		(_e, workerSessionId: string, text: string, mode?: "next_run" | "steer", runId?: string) =>
			ctrl.sendWorkerFollowUp(
				String(workerSessionId ?? ""),
				String(text ?? ""),
				mode === "steer" ? "steer" : "next_run",
				typeof runId === "string" ? runId : undefined,
			),
	);
	ipcMain.handle("mb:getWorkerDetail", (_e, workerSessionId: string) =>
		ctrl.getWorkerDetail(String(workerSessionId ?? "")),
	);
	ipcMain.handle(
		"mb:previewArtifact",
		(_e, targetPath: string, diffText?: string, rootHint?: { rootLabel?: string; rootPath?: string }) =>
			ctrl.previewArtifact(String(targetPath ?? ""), typeof diffText === "string" ? diffText : undefined, rootHint),
	);
	ipcMain.handle(
		"mb:revealArtifactInFolder",
		async (_e, targetPath: string, rootHint?: { rootLabel?: string; rootPath?: string }) => {
			const res = await ctrl.resolveAuthorizedFileForReveal(String(targetPath ?? ""), rootHint);
			if (!res.ok) return { ok: false, error: res.error };
			shell.showItemInFolder(res.realPath);
			return { ok: true };
		},
	);
	ipcMain.handle("mb:listLibraryArtifacts", (_e, query?: string) =>
		ctrl.listLibraryArtifacts(typeof query === "string" ? query : undefined),
	);
	ipcMain.handle("mb:listWorkspacePaths", (_e, limit?: number) =>
		ctrl.listWorkspacePaths(typeof limit === "number" ? limit : undefined),
	);
	ipcMain.handle("mb:completeComposerGhostText", (_e, req: ComposerGhostCompleteRequest) =>
		ctrl.completeComposerGhostText(req),
	);
	ipcMain.handle("mb:cancelComposerGhostText", (_e, requestId?: string) => {
		ctrl.cancelComposerGhostText(typeof requestId === "string" ? requestId : undefined);
	});
	ipcMain.handle("mb:searchMessages", (_e, query: string, opts?: { sessionId?: string; limit?: number }) =>
		ctrl.searchMessages(String(query ?? ""), opts),
	);
	ipcMain.handle("mb:pickReferenceFiles", async () => {
		const target = mainWindow;
		if (!target) return { ok: false, files: [], rejectedCount: 0, error: "主窗口不可用。" };
		const res = await dialog.showOpenDialog(target, {
			title: "选择已授权目录中的参考文件",
			properties: ["openFile", "multiSelections"],
		});
		if (res.canceled || res.filePaths.length === 0) {
			return { ok: false, files: [], rejectedCount: 0 };
		}
		const checked = await ctrl.authorizeSelectedFiles(res.filePaths);
		if (checked.files.length === 0 && checked.rejectedCount > 0) {
			return {
				ok: false,
				files: [],
				rejectedCount: checked.rejectedCount,
				error: "所选文件不在已授权目录内（或属于敏感文件）。请先在设置 → 文件权限中添加目录。",
			};
		}
		return { ok: true, files: checked.files, rejectedCount: checked.rejectedCount };
	});
	ipcMain.handle("mb:windowControl", (_e, action: "minimize" | "maximize" | "close" | "isMaximized") => {
		const win = mainWindow;
		if (!win || win.isDestroyed()) return { maximized: false };
		if (action === "minimize") {
			win.minimize();
		} else if (action === "maximize") {
			if (win.isMaximized()) win.unmaximize();
			else win.maximize();
		} else if (action === "close") {
			win.close();
		}
		return { maximized: win.isMaximized() };
	});
	ipcMain.handle("mb:setTheme", (_e, theme: ThemeMode) => {
		const res = ctrl.setTheme(theme);
		if (res.ok && mainWindow) {
			mainWindow.setBackgroundColor(getWindowBackground(ctrl.getTheme()));
		}
		return res;
	});
	ipcMain.handle("mb:createConversation", (_e, excludeSessionIds?: string[]) =>
		ctrl.createConversation(
			Array.isArray(excludeSessionIds)
				? excludeSessionIds.filter((s): s is string => typeof s === "string").slice(0, 200)
				: undefined,
		),
	);
	ipcMain.handle("mb:selectConversation", (_e, sessionId: string) => ctrl.selectConversation(String(sessionId ?? "")));
	ipcMain.handle("mb:renameConversation", (_e, sessionId: string, title: string) =>
		ctrl.renameConversation(String(sessionId ?? ""), String(title ?? "")),
	);
	ipcMain.handle("mb:deleteConversation", (_e, sessionId: string) => ctrl.deleteConversation(String(sessionId ?? "")));
	ipcMain.handle("mb:revertCheckpoint", (_e, checkpointId?: string, force?: boolean) =>
		ctrl.revertCheckpoint(typeof checkpointId === "string" ? checkpointId : undefined, Boolean(force)),
	);
	ipcMain.handle("mb:setApprovalMode", (_e, mode: ApprovalMode) => ctrl.setApprovalMode(mode));
	ipcMain.handle("mb:compactSession", (_e, sessionId?: string) =>
		ctrl.compactSession(typeof sessionId === "string" ? sessionId : undefined),
	);
	ipcMain.handle("mb:listSchedules", () => ctrl.listSchedules());
	ipcMain.handle("mb:createSchedule", (_e, form: ScheduleFormInput, ownerSessionId?: string) =>
		ctrl.createSchedule(form, typeof ownerSessionId === "string" ? ownerSessionId : undefined),
	);
	ipcMain.handle(
		"mb:updateSchedule",
		(
			_e,
			ownerSessionId: string,
			scheduleId: string,
			expectedRevision: number,
			patch: Partial<ScheduleFormInput> & { enabled?: boolean },
		) =>
			ctrl.updateSchedule(
				String(ownerSessionId ?? ""),
				String(scheduleId ?? ""),
				Number(expectedRevision),
				patch ?? {},
			),
	);
	ipcMain.handle("mb:cancelSchedule", (_e, ownerSessionId: string, scheduleId: string) =>
		ctrl.cancelSchedule(String(ownerSessionId ?? ""), String(scheduleId ?? "")),
	);
	ipcMain.handle("mb:listMemories", (_e, query?: string) =>
		ctrl.listMemories(typeof query === "string" ? query : undefined),
	);
	ipcMain.handle("mb:deleteMemory", (_e, key: string) => ctrl.deleteMemory(String(key ?? "")));
	ipcMain.handle("mb:setMemoryEnabled", (_e, enabled: boolean, restartConfirm?: RestartConfirmToken) =>
		ctrl.setMemoryEnabled(Boolean(enabled), restartConfirm),
	);
	ipcMain.handle("mb:setShellEnabled", (_e, enabled: boolean, restartConfirm?: RestartConfirmToken) =>
		ctrl.setShellEnabled(Boolean(enabled), restartConfirm),
	);
	ipcMain.handle("mb:setCodeExecutionEnabled", (_e, enabled: boolean, restartConfirm?: RestartConfirmToken) =>
		ctrl.setCodeExecutionEnabled(Boolean(enabled), restartConfirm),
	);
	ipcMain.handle("mb:setBrowserEnabled", (_e, enabled: boolean, restartConfirm?: RestartConfirmToken) =>
		ctrl.setBrowserEnabled(Boolean(enabled), restartConfirm),
	);
	ipcMain.handle(
		"mb:browserGetState",
		() =>
			embeddedBrowser?.getState() ?? {
				available: false,
				open: false,
				url: "",
				title: "",
				loading: false,
				canGoBack: false,
				canGoForward: false,
			},
	);
	ipcMain.handle("mb:browserNavigate", (_e, url: string) =>
		embeddedBrowser ? embeddedBrowser.navigate(String(url ?? "")) : { ok: false, error: "内置浏览器不可用。" },
	);
	ipcMain.handle("mb:browserGoBack", () =>
		embeddedBrowser ? embeddedBrowser.goBack() : { ok: false, error: "内置浏览器不可用。" },
	);
	ipcMain.handle("mb:browserGoForward", () =>
		embeddedBrowser ? embeddedBrowser.goForward() : { ok: false, error: "内置浏览器不可用。" },
	);
	ipcMain.handle("mb:browserReload", () =>
		embeddedBrowser ? embeddedBrowser.reload() : { ok: false, error: "内置浏览器不可用。" },
	);
	ipcMain.handle("mb:browserOpenExternal", () =>
		embeddedBrowser ? embeddedBrowser.openExternal() : { ok: false, error: "内置浏览器不可用。" },
	);
	ipcMain.handle("mb:openExternalUrl", async (_e, rawUrl: string) => {
		const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
		if (!trimmed) return { ok: false, error: "无效链接。" };
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			return { ok: false, error: "链接格式无效。" };
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return { ok: false, error: `不支持打开 ${parsed.protocol} 协议链接。` };
		}
		try {
			await shell.openExternal(parsed.toString());
			return { ok: true };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	});
	ipcMain.handle("mb:browserSetBounds", (_e, bounds: EmbeddedBrowserBounds) => {
		if (embeddedBrowser && bounds && typeof bounds === "object") {
			embeddedBrowser.setBounds(bounds);
		}
	});
	ipcMain.handle("mb:browserClose", () => (embeddedBrowser ? embeddedBrowser.closeView() : { ok: true }));
	ipcMain.handle("mb:setFileWatcherEnabled", (_e, enabled: boolean) => ctrl.setFileWatcherEnabled(Boolean(enabled)));
	ipcMain.handle("mb:clearWorkspaceChanges", () => ctrl.clearWorkspaceChanges());
	ipcMain.handle("mb:getCapabilities", () => ctrl.getCapabilities());
	ipcMain.handle(
		"mb:setMcpServerEnabled",
		(_e, serverId: string, enabled: boolean, restartConfirm?: RestartConfirmToken) =>
			ctrl.setMcpServerEnabled(String(serverId ?? ""), Boolean(enabled), restartConfirm),
	);
	ipcMain.handle("mb:restartMcpServer", (_e, serverId: string) => ctrl.restartMcpServer(String(serverId ?? "")));
	ipcMain.handle("mb:getTrayStatus", () => ({
		trayAvailable: trayNotifier?.isTrayAvailable() ?? false,
		hideHintShown: ctrl.isHideHintShown(),
	}));
	ipcMain.handle("mb:testTelegramConnection", (_e, tokenEnv?: string) =>
		ctrl.testTelegramConnection(typeof tokenEnv === "string" ? tokenEnv : undefined),
	);
	ipcMain.handle("mb:quitApp", () => {
		requestFullQuit();
	});
}

async function main(): Promise<void> {
	const gotLock = app.requestSingleInstanceLock();
	if (!gotLock) {
		app.quit();
		return;
	}
	app.on("second-instance", () => {
		showAndFocusWindow();
	});

	await app.whenReady();

	const captureOnly = process.env.MINI_BUDDY_E2E_CAPTURE_NOTIFY === "1";
	trayNotifier = new TrayAndNotifier({
		captureOnly,
		isWindowFocusedOn: (sessionId) => {
			if (!mainWindow || mainWindow.isDestroyed()) return false;
			if (!mainWindow.isVisible() || !mainWindow.isFocused()) return false;
			return controller?.getActiveSessionId() === sessionId;
		},
		onShowWindow: (target) => showAndFocusWindow(target),
		onQuit: () => requestFullQuit(),
	});
	trayNotifier.initTray();
	if (captureOnly) {
		const originalShowOpen = dialog.showOpenDialog.bind(dialog);
		let nextOpenDialogResult: { canceled: boolean; filePaths: string[] } | null = null;
		(dialog as { showOpenDialog: typeof dialog.showOpenDialog }).showOpenDialog = (async (
			...args: Parameters<typeof dialog.showOpenDialog>
		) => {
			if (nextOpenDialogResult) {
				const r = nextOpenDialogResult;
				nextOpenDialogResult = null;
				return r;
			}
			return originalShowOpen(...args);
		}) as typeof dialog.showOpenDialog;
		(globalThis as Record<string, unknown>).__mbE2E = {
			getNotifications: () => trayNotifier?.getCaptured() ?? [],
			clickNotification: (id: string) => trayNotifier?.simulateNotificationClick(id) ?? false,
			isTrayAvailable: () => trayNotifier?.isTrayAvailable() ?? false,
			isWindowVisible: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
			setNextOpenDialogResult: (res: { canceled: boolean; filePaths: string[] } | null) => {
				nextOpenDialogResult = res;
			},
			closeWindow: () => {
				if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
			},
			quitApp: () => {
				setTimeout(() => requestFullQuit(), 0);
				return true;
			},
			getActiveSessionId: () => controller?.getActiveSessionId() ?? "",
			getEmbeddedBrowserDebug: () => embeddedBrowser?.getDebugInfo() ?? null,
			ensureEmbeddedBrowserWorkerTarget: async () => {
				if (!embeddedBrowser) return null;
				return embeddedBrowser.createWorkerCdpProvider().ensureTarget();
			},
			captureWindowPngBase64: async () => {
				if (!mainWindow || mainWindow.isDestroyed()) return null;
				const img = await mainWindow.capturePage();
				return img.isEmpty() ? null : img.toPNG().toString("base64");
			},
			captureEmbeddedViewPngBase64: async () => embeddedBrowser?.captureViewPngBase64() ?? null,
		};
	}

	const userDataDir = app.getPath("userData");
	embeddedBrowser = new EmbeddedBrowserManager({
		resolveCdpUrl: () => resolveElectronLoopbackCdpUrl(userDataDir),
		onStateChange: (state, opts) => {
			if (mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send("mb:event", {
					type: "browser_state",
					state,
					...(opts?.focusTab ? { focusTab: true } : {}),
				});
			}
		},
	});
	const testTelegramApiBase = captureOnly ? process.env.MINI_BUDDY_TELEGRAM_API_BASE?.trim() : undefined;
	controller = new DesktopController({
		userDataDir,
		secretStorage: safeStorage,
		browserEmbeddedCdpProvider: embeddedBrowser.createWorkerCdpProvider(),
		...(testTelegramApiBase ? { telegramApiBaseUrl: testTelegramApiBase } : {}),
		onPush: (event) => {
			if (mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send("mb:event", event);
			}
		},
		onNotify: (input) => {
			trayNotifier?.notify(input);
		},
		onPendingCountChange: (total) => {
			trayNotifier?.updateMenu(total);
		},
	});
	await controller.init();
	registerIpc(controller);
	mainWindow = createWindow(controller);

	app.on("activate", () => {
		showAndFocusWindow();
	});
}

app.on("window-all-closed", () => {
	// If tray is active we keep running in background; if tray creation failed we exit cleanly.
	if (isQuitting || !trayNotifier?.isTrayAvailable()) {
		app.quit();
	}
});

app.on("before-quit", (event) => {
	isQuitting = true;
	if (quitFinalized) return;
	event.preventDefault();
	quitFinalized = true;
	trayNotifier?.destroy();
	trayNotifier = null;
	embeddedBrowser?.dispose();
	embeddedBrowser = null;
	const ctrl = controller;
	controller = null;
	if (!ctrl) {
		app.exit(0);
		return;
	}
	const forceExit = setTimeout(() => app.exit(0), 10_000);
	forceExit.unref?.();
	void ctrl.dispose().finally(() => {
		clearTimeout(forceExit);
		app.exit(0);
	});
});

void main().catch((error) => {
	console.error("[mini-buddy desktop] failed to start:", error);
	app.exit(1);
});
