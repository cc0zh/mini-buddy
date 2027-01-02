import { useCallback, useEffect, useRef, useState } from "react";
import type {
	ActionResult,
	ArtifactRef,
	DesktopConfig,
	DesktopPushEvent,
	DesktopSnapshot,
	DiffLine,
	EmbeddedBrowserStateView,
	RestartConfirmToken,
	ScheduleItemView,
	ThemeMode,
	WorkerDetailView,
} from "../../shared/contracts.ts";

export type AppRoute = "chat" | "schedules" | "library";
export type SidebarMode = "classic" | "activity";
export type UiScaleId = "small" | "default" | "large" | "xlarge";
export type SettingsPageId =
	| "appearance"
	| "tray"
	| "model"
	| "folders"
	| "web"
	| "execution"
	| "memory"
	| "tools"
	| "telegram"
	| "about";

export type SidePanelTab =
	| { id: string; kind: "worker"; title: string; workerSessionId: string }
	| { id: string; kind: "artifact"; title: string; artifact: ArtifactRef }
	| { id: string; kind: "diff"; title: string; targetPath?: string; diffLines: DiffLine[] }
	| { id: string; kind: "schedule"; title: string; schedule: ScheduleItemView }
	| { id: string; kind: "activity"; title: string }
	| { id: string; kind: "browser"; title: string };

const INITIAL_BROWSER_STATE: EmbeddedBrowserStateView = {
	available: false,
	open: false,
	url: "",
	title: "",
	loading: false,
	canGoBack: false,
	canGoForward: false,
};

const UI_SCALE_STORAGE_KEY = "mb_ui_scale";
const SIDEBAR_MODE_KEY = "mb_sidebar_mode";
const SIDE_PANEL_WIDTH_KEY = "mb_side_panel_width";

function readInitialScale(): UiScaleId {
	try {
		const v = window.localStorage.getItem(UI_SCALE_STORAGE_KEY);
		if (v === "small" || v === "default" || v === "large" || v === "xlarge") return v;
	} catch {
		// ignore
	}
	return "default";
}

function readInitialSidebarMode(): SidebarMode {
	try {
		const v = window.localStorage.getItem(SIDEBAR_MODE_KEY);
		if (v === "classic" || v === "activity") return v;
	} catch {
		// ignore
	}
	return "classic";
}

function readInitialSidePanelWidth(): number {
	try {
		const raw = Number(window.localStorage.getItem(SIDE_PANEL_WIDTH_KEY));
		if (Number.isFinite(raw) && raw >= 300 && raw <= 760) return raw;
	} catch {
		// ignore
	}
	return 380;
}

function useAppliedTheme(theme: ThemeMode): void {
	useEffect(() => {
		const mq = window.matchMedia("(prefers-color-scheme: dark)");
		const apply = () => {
			document.documentElement.dataset.theme = theme === "system" ? (mq.matches ? "dark" : "light") : theme;
		};
		apply();
		if (theme === "system") {
			mq.addEventListener("change", apply);
			return () => mq.removeEventListener("change", apply);
		}
		return undefined;
	}, [theme]);
}

export function useWorkbenchState() {
	const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
	const [streaming, setStreaming] = useState<{ runId: string; text: string } | null>(null);
	const [route, setRoute] = useState<AppRoute>("chat");
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [settingsPage, setSettingsPage] = useState<SettingsPageId>("appearance");
	const [uiScale, setUiScale] = useState<UiScaleId>(readInitialScale);
	const [maximized, setMaximized] = useState(false);

	// Dual-mode sidebar state
	const [sidebarMode, setSidebarMode] = useState<SidebarMode>(readInitialSidebarMode);
	const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
	const [explorerOpen, setExplorerOpen] = useState(true);

	// Unified SidePanelArea state
	const [sideTabs, setSideTabs] = useState<SidePanelTab[]>([]);
	const [activeSideTabId, setActiveSideTabId] = useState<string | null>(null);
	const [sidePanelWidth, setSidePanelWidth] = useState<number>(readInitialSidePanelWidth);
	const [workerDetailsById, setWorkerDetailsById] = useState<Record<string, WorkerDetailView>>({});
	const [browserState, setBrowserState] = useState<EmbeddedBrowserStateView>(INITIAL_BROWSER_STATE);

	// Command palette & schedule refresh
	const [paletteState, setPaletteState] = useState<{ open: boolean; mode: "sessions" | "messages" }>({
		open: false,
		mode: "sessions",
	});
	const [locateTarget, setLocateTarget] = useState<{ sessionId: string; messageId: string; nonce: number } | null>(
		null,
	);
	const [bannerError, setBannerError] = useState<string | undefined>();
	const [scheduleRefreshNonce, setScheduleRefreshNonce] = useState(0);
	const [editingScheduleRequest, setEditingScheduleRequest] = useState<ScheduleItemView | null>(null);

	const scrollRef = useRef<HTMLDivElement>(null);
	const composerRef = useRef<HTMLTextAreaElement>(null);
	const stickToBottomRef = useRef(true);
	const scrollTargetRef = useRef<((sessionId: string, askId: string) => void) | null>(null);
	const pendingNavRef = useRef<{ sessionId?: string; workerSessionId?: string } | null>(null);
	const workerDetailSeqRef = useRef<Record<string, number>>({});
	const [navNonce, setNavNonce] = useState(0);

	const theme = snapshot?.config.theme ?? "system";
	useAppliedTheme(theme);

	useEffect(() => {
		document.documentElement.dataset.scale = uiScale;
		try {
			window.localStorage.setItem(UI_SCALE_STORAGE_KEY, uiScale);
		} catch {
			// ignore
		}
	}, [uiScale]);

	useEffect(() => {
		try {
			window.localStorage.setItem(SIDEBAR_MODE_KEY, sidebarMode);
		} catch {
			// ignore
		}
	}, [sidebarMode]);

	useEffect(() => {
		try {
			window.localStorage.setItem(SIDE_PANEL_WIDTH_KEY, String(Math.round(sidePanelWidth)));
		} catch {
			// ignore
		}
	}, [sidePanelWidth]);

	const refreshWorkerDetail = useCallback(async (workerId: string) => {
		const seq = (workerDetailSeqRef.current[workerId] ?? 0) + 1;
		workerDetailSeqRef.current[workerId] = seq;
		const detail = await window.miniBuddy.getWorkerDetail(workerId);
		if (workerDetailSeqRef.current[workerId] !== seq) return;
		if (detail) {
			setWorkerDetailsById((prev) => ({ ...prev, [workerId]: detail }));
		}
	}, []);

	const openSideTab = useCallback((tab: SidePanelTab) => {
		setSideTabs((prev) => {
			const idx = prev.findIndex((t) => t.id === tab.id);
			if (idx >= 0) {
				const next = [...prev];
				next[idx] = tab;
				return next;
			}
			return [...prev, tab];
		});
		setActiveSideTabId(tab.id);
	}, []);

	const openWorkerTab = useCallback(
		(workerSessionId: string, titleHint?: string) => {
			const id = `worker:${workerSessionId}`;
			const existingTitle =
				titleHint ??
				snapshot?.workers.find((w) => w.sessionId === workerSessionId)?.title ??
				workerDetailsById[workerSessionId]?.title ??
				"任务详情";
			openSideTab({ id, kind: "worker", title: existingTitle, workerSessionId });
			void refreshWorkerDetail(workerSessionId);
		},
		[openSideTab, refreshWorkerDetail, snapshot?.workers, workerDetailsById],
	);

	const openArtifactTab = useCallback(
		(artifact: ArtifactRef) => {
			const id = `artifact:${artifact.fullPath ?? artifact.path}`;
			openSideTab({ id, kind: "artifact", title: artifact.label, artifact });
		},
		[openSideTab],
	);

	const openDiffTab = useCallback(
		(title: string, diffLines: DiffLine[], targetPath?: string) => {
			const id = `diff:${targetPath ?? title}`;
			openSideTab({ id, kind: "diff", title, targetPath, diffLines });
		},
		[openSideTab],
	);

	const openScheduleTab = useCallback(
		(schedule: ScheduleItemView) => {
			const id = `schedule:${schedule.id}`;
			openSideTab({ id, kind: "schedule", title: schedule.name, schedule });
		},
		[openSideTab],
	);

	const openActivityTab = useCallback(() => {
		openSideTab({ id: "activity:workspace", kind: "activity", title: "目录动态" });
	}, [openSideTab]);

	const openBrowserTab = useCallback(
		(titleHint?: string) => {
			const cleanTitle = titleHint?.trim() ? titleHint.trim().slice(0, 24) : "浏览器";
			openSideTab({ id: "browser:inline", kind: "browser", title: cleanTitle });
		},
		[openSideTab],
	);

	const closeSideTab = useCallback((tabId: string) => {
		setSideTabs((prev) => {
			const idx = prev.findIndex((t) => t.id === tabId);
			if (idx < 0) return prev;
			const next = prev.filter((t) => t.id !== tabId);
			setActiveSideTabId((cur) => {
				if (cur !== tabId) return cur;
				if (next.length === 0) return null;
				return next[Math.max(0, idx - 1)]?.id ?? null;
			});
			return next;
		});
	}, []);

	const closeAllSideTabs = useCallback(() => {
		setSideTabs([]);
		setActiveSideTabId(null);
	}, []);

	const closeWorkerTabs = useCallback(() => {
		setSideTabs((prev) => {
			const next = prev.filter((t) => t.kind !== "worker");
			setActiveSideTabId((cur) => {
				if (!cur) return null;
				if (next.some((t) => t.id === cur)) return cur;
				return next[next.length - 1]?.id ?? null;
			});
			return next;
		});
	}, []);

	useEffect(() => {
		let mounted = true;
		void window.miniBuddy.getSnapshot().then((snap) => {
			if (!mounted) return;
			setSnapshot(snap);
			setStreaming(snap.streaming ?? null);
		});
		void window.miniBuddy.windowControl("isMaximized").then((st) => {
			if (mounted) setMaximized(Boolean(st?.maximized));
		});
		void window.miniBuddy.browserGetState?.().then((st) => {
			if (mounted && st) setBrowserState(st);
		});
		const unsub = window.miniBuddy.subscribe((ev: DesktopPushEvent) => {
			if (ev.type === "snapshot") {
				setSnapshot((prev) => {
					if (prev && prev.activeSessionId !== ev.snapshot.activeSessionId) {
						closeWorkerTabs();
					}
					return ev.snapshot;
				});
				if (!ev.snapshot.streaming) {
					setStreaming((cur) => (cur && ev.snapshot.secretary.activeRunId === cur.runId ? cur : null));
				} else {
					setStreaming(ev.snapshot.streaming);
				}
			} else if (ev.type === "stream") {
				if (ev.phase === "clear") {
					setStreaming((cur) => (cur?.runId === ev.runId ? null : cur));
				} else {
					setStreaming({ runId: ev.runId, text: ev.text });
				}
			} else if (ev.type === "file_watch") {
				setSnapshot((prev) =>
					prev ? { ...prev, watcherStatus: ev.status, recentFileChanges: ev.recentChanges } : prev,
				);
			} else if (ev.type === "browser_state") {
				setBrowserState(ev.state);
				const tabTitle = ev.state.title?.trim() ? ev.state.title.trim().slice(0, 24) : "浏览器";
				if (ev.focusTab) {
					openSideTab({ id: "browser:inline", kind: "browser", title: tabTitle });
				} else {
					setSideTabs((prev) => prev.map((t) => (t.id === "browser:inline" ? { ...t, title: tabTitle } : t)));
				}
			} else if (ev.type === "navigate") {
				pendingNavRef.current = { sessionId: ev.sessionId, workerSessionId: ev.workerSessionId };
				setSettingsOpen(false);
				setRoute("chat");
				setNavNonce((n) => n + 1);
			} else if (ev.type === "window_state") {
				setMaximized(ev.maximized);
			}
		});
		return () => {
			mounted = false;
			unsub();
		};
	}, [closeWorkerTabs, openSideTab]);

	// Resolve cross-session or notification navigation cleanly after matching snapshot mounts.
	useEffect(() => {
		void navNonce;
		const target = pendingNavRef.current;
		if (!target || !snapshot) return;
		if (target.sessionId && snapshot.activeSessionId !== target.sessionId) return;
		if (route !== "chat") {
			setRoute("chat");
			return;
		}
		pendingNavRef.current = null;
		if (!target.workerSessionId) return;
		const worker = snapshot.workers.find((w) => w.sessionId === target.workerSessionId);
		if (!worker) return;
		if (worker.pendingCount > 0) {
			const pending = snapshot.chat.find((c) => c.kind === "decision" && c.sessionId === worker.sessionId);
			if (pending && pending.kind === "decision") {
				closeWorkerTabs();
				scrollTargetRef.current?.(pending.sessionId, pending.askId);
			}
		} else {
			openWorkerTab(worker.sessionId, worker.title);
		}
	}, [navNonce, snapshot, route, closeWorkerTabs, openWorkerTab]);

	// Keep open worker tabs refreshed as snapshot updates.
	const workerRefreshKey = snapshot?.workers.map((w) => `${w.sessionId}:${w.updatedAt}:${w.status}`).join("|");
	const openWorkerIdsKey = sideTabs
		.filter((t): t is Extract<SidePanelTab, { kind: "worker" }> => t.kind === "worker")
		.map((t) => t.workerSessionId)
		.join("|");
	useEffect(() => {
		if (!openWorkerIdsKey || workerRefreshKey === undefined) return;
		for (const wid of openWorkerIdsKey.split("|")) {
			if (wid) void refreshWorkerDetail(wid);
		}
	}, [openWorkerIdsKey, workerRefreshKey, refreshWorkerDetail]);

	useEffect(() => {
		if (!locateTarget) return undefined;
		const timer = window.setTimeout(() => setLocateTarget(null), 900);
		return () => window.clearTimeout(timer);
	}, [locateTarget]);

	const openSettings = useCallback((page: SettingsPageId = "appearance") => {
		setSettingsPage(page);
		setSettingsOpen(true);
	}, []);

	const closeSettings = useCallback(() => {
		setSettingsOpen(false);
	}, []);

	const handleSelectConversation = useCallback(
		async (sessionId: string) => {
			setRoute("chat");
			if (sessionId === snapshot?.activeSessionId) return;
			const res = await window.miniBuddy.selectConversation(sessionId);
			if (res.ok) {
				closeWorkerTabs();
				setBannerError(undefined);
			} else if (res.error) {
				setBannerError(res.error);
			}
		},
		[snapshot?.activeSessionId, closeWorkerTabs],
	);

	const handleRevealArtifact = useCallback(async (art: ArtifactRef) => {
		const target = art.fullPath ?? art.path;
		const res = await window.miniBuddy.revealArtifactInFolder(target, {
			rootLabel: art.rootLabel,
			rootPath: art.rootPath,
		});
		if (!res.ok && res.error) {
			setBannerError(res.error);
		}
	}, []);

	const handleLocateMessage = useCallback(
		async (targetSid: string, messageId: string) => {
			if (targetSid !== snapshot?.activeSessionId) {
				await window.miniBuddy.selectConversation(targetSid);
			}
			setRoute("chat");
			setLocateTarget({ sessionId: targetSid, messageId, nonce: Date.now() });
		},
		[snapshot?.activeSessionId],
	);

	const handleSaveConfig = useCallback(
		async (patch: Partial<DesktopConfig>, restartConfirm?: RestartConfirmToken): Promise<ActionResult> => {
			const res = await window.miniBuddy.saveConfig(patch, restartConfirm);
			if (res.snapshot) setSnapshot(res.snapshot);
			return {
				ok: res.ok,
				error: res.error,
				needsRestartConfirm: res.needsRestartConfirm,
				impact: res.impact,
			};
		},
		[],
	);

	const handleSetTheme = useCallback(async (nextTheme: ThemeMode) => {
		const res = await window.miniBuddy.setTheme(nextTheme);
		if (res.ok) {
			setSnapshot((prev) => (prev ? { ...prev, config: { ...prev.config, theme: nextTheme } } : prev));
		}
	}, []);

	const handleJumpPending = useCallback(() => {
		if (!snapshot) return;
		const first = snapshot.chat.find((c) => c.kind === "decision");
		if (first && first.kind === "decision") {
			setRoute("chat");
			closeWorkerTabs();
			scrollTargetRef.current?.(first.sessionId, first.askId);
		}
	}, [snapshot, closeWorkerTabs]);

	const triggerScheduleRefresh = useCallback(() => {
		setScheduleRefreshNonce((n) => n + 1);
	}, []);

	const handleClearWorkspaceChanges = useCallback(async () => {
		await window.miniBuddy.clearWorkspaceChanges();
	}, []);

	const updateScheduleTabItem = useCallback((updated: ScheduleItemView) => {
		setSideTabs((prev) =>
			prev.map((t) =>
				t.kind === "schedule" && t.schedule.id === updated.id
					? { ...t, title: updated.name, schedule: updated }
					: t,
			),
		);
	}, []);

	return {
		snapshot,
		streaming,
		route,
		setRoute,
		settingsOpen,
		setSettingsOpen,
		settingsPage,
		setSettingsPage,
		openSettings,
		closeSettings,
		uiScale,
		setUiScale,
		maximized,
		sidebarMode,
		setSidebarMode,
		sidebarCollapsed,
		setSidebarCollapsed,
		explorerOpen,
		setExplorerOpen,
		sideTabs,
		activeSideTabId,
		setActiveSideTabId,
		sidePanelWidth,
		setSidePanelWidth,
		workerDetailsById,
		refreshWorkerDetail,
		openWorkerTab,
		openArtifactTab,
		openDiffTab,
		openScheduleTab,
		openActivityTab,
		openBrowserTab,
		browserState,
		closeSideTab,
		closeAllSideTabs,
		closeWorkerTabs,
		paletteState,
		setPaletteState,
		locateTarget,
		bannerError,
		setBannerError,
		scrollRef,
		composerRef,
		stickToBottomRef,
		scrollTargetRef,
		handleSelectConversation,
		handleRevealArtifact,
		handleLocateMessage,
		handleSaveConfig,
		handleSetTheme,
		handleJumpPending,
		handleClearWorkspaceChanges,
		scheduleRefreshNonce,
		triggerScheduleRefresh,
		updateScheduleTabItem,
		editingScheduleRequest,
		setEditingScheduleRequest,
	};
}
