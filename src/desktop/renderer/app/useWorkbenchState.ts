import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type {
	ActionResult,
	ApprovalMode,
	ArtifactRef,
	DesktopPushEvent,
	DesktopSnapshot,
	DiffLine,
	EmbeddedBrowserStateView,
	RestartConfirmToken,
	SaveDesktopConfigInput,
	ScheduleItemView,
	ThemeMode,
	WorkerDetailView,
} from "../../shared/contracts.ts";
import { clearStreamForRun, setStreamForSession, syncStreamFromSnapshot } from "./streamingStore.ts";

export interface SidePanelState {
	tabs: SidePanelTab[];
	activeTabId: string | null;
}

export type SidePanelAction =
	| { type: "open"; tab: SidePanelTab }
	| { type: "select"; tabId: string | null }
	| { type: "close"; tabId: string }
	| { type: "close_all" }
	| { type: "close_workers" }
	| { type: "restore"; state: SidePanelState }
	| { type: "update_browser_title"; title: string }
	| { type: "update_schedule"; schedule: ScheduleItemView };

export function sidePanelReducer(state: SidePanelState, action: SidePanelAction): SidePanelState {
	switch (action.type) {
		case "open": {
			const idx = state.tabs.findIndex((t) => t.id === action.tab.id);
			const nextTabs =
				idx >= 0 ? state.tabs.map((t, i) => (i === idx ? action.tab : t)) : [...state.tabs, action.tab];
			return { tabs: nextTabs, activeTabId: action.tab.id };
		}
		case "select": {
			if (state.activeTabId === action.tabId) return state;
			return { ...state, activeTabId: action.tabId };
		}
		case "close": {
			const idx = state.tabs.findIndex((t) => t.id === action.tabId);
			if (idx < 0) return state;
			const nextTabs = state.tabs.filter((t) => t.id !== action.tabId);
			const nextActive =
				state.activeTabId !== action.tabId
					? state.activeTabId
					: nextTabs.length === 0
						? null
						: (nextTabs[Math.max(0, idx - 1)]?.id ?? null);
			return { tabs: nextTabs, activeTabId: nextActive };
		}
		case "close_all": {
			if (state.tabs.length === 0 && state.activeTabId === null) return state;
			return { tabs: [], activeTabId: null };
		}
		case "close_workers": {
			const nextTabs = state.tabs.filter((t) => t.kind !== "worker");
			if (nextTabs.length === state.tabs.length) return state;
			const nextActive =
				state.activeTabId && nextTabs.some((t) => t.id === state.activeTabId)
					? state.activeTabId
					: (nextTabs[nextTabs.length - 1]?.id ?? null);
			return { tabs: nextTabs, activeTabId: nextActive };
		}
		case "restore": {
			return action.state;
		}
		case "update_browser_title": {
			const hasBrowser = state.tabs.some((t) => t.id === "browser:inline" && t.title !== action.title);
			if (!hasBrowser) return state;
			return {
				...state,
				tabs: state.tabs.map((t) => (t.id === "browser:inline" ? { ...t, title: action.title } : t)),
			};
		}
		case "update_schedule": {
			const hasMatch = state.tabs.some((t) => t.kind === "schedule" && t.schedule.id === action.schedule.id);
			if (!hasMatch) return state;
			return {
				...state,
				tabs: state.tabs.map((t) =>
					t.kind === "schedule" && t.schedule.id === action.schedule.id
						? { ...t, title: action.schedule.name, schedule: action.schedule }
						: t,
				),
			};
		}
		default:
			return state;
	}
}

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
	const [initError, setInitError] = useState<string | null>(null);
	const [initRetryNonce, setInitRetryNonce] = useState(0);
	const [route, setRoute] = useState<AppRoute>("chat");
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [settingsPage, setSettingsPage] = useState<SettingsPageId>("appearance");
	const [uiScale, setUiScale] = useState<UiScaleId>(readInitialScale);
	const [maximized, setMaximized] = useState(false);

	// Dual-mode sidebar state
	const [sidebarMode, setSidebarMode] = useState<SidebarMode>(readInitialSidebarMode);
	const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
	const [explorerOpen, setExplorerOpen] = useState(true);

	// Unified SidePanelArea state (pure reducer avoids nested sibling setState inside functional updaters)
	const [sidePanel, dispatchSidePanel] = useReducer(sidePanelReducer, { tabs: [], activeTabId: null });
	const sideTabs = sidePanel.tabs;
	const activeSideTabId = sidePanel.activeTabId;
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
	const pendingNavRef = useRef<{ sessionId?: string; workerSessionId?: string; jumpPending?: boolean } | null>(null);
	const workerDetailSeqRef = useRef<Record<string, number>>({});
	const activeSessionIdRef = useRef<string | null>(null);
	const lastSnapshotSeqRef = useRef<number>(0);
	const sidePanelRef = useRef<SidePanelState>(sidePanel);
	sidePanelRef.current = sidePanel;
	const sidePanelBySessionRef = useRef<Record<string, SidePanelState>>({});
	const [navNonce, setNavNonce] = useState(0);

	const retryInit = useCallback(() => {
		setInitError(null);
		setInitRetryNonce((n) => n + 1);
	}, []);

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
			setWorkerDetailsById((prev) => {
				const next: Record<string, WorkerDetailView> = {};
				const keys = Object.keys(prev).filter((k) => k !== workerId);
				const keepKeys = keys.slice(Math.max(0, keys.length - 19));
				for (const k of keepKeys) {
					next[k] = prev[k]!;
				}
				next[workerId] = detail;
				return next;
			});
		}
	}, []);

	const setActiveSideTabId = useCallback((tabId: string | null) => {
		dispatchSidePanel({ type: "select", tabId });
	}, []);

	const openSideTab = useCallback((tab: SidePanelTab) => {
		dispatchSidePanel({ type: "open", tab });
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
		dispatchSidePanel({ type: "close", tabId });
	}, []);

	const closeAllSideTabs = useCallback(() => {
		dispatchSidePanel({ type: "close_all" });
	}, []);

	const closeWorkerTabs = useCallback(() => {
		dispatchSidePanel({ type: "close_workers" });
	}, []);

	useEffect(() => {
		void initRetryNonce;
		let mounted = true;
		const acceptSnapshot = (snap: DesktopSnapshot): boolean => {
			if (typeof snap.snapshotSeq === "number") {
				if (snap.snapshotSeq < lastSnapshotSeqRef.current) return false;
				lastSnapshotSeqRef.current = snap.snapshotSeq;
			}
			const prevSid = activeSessionIdRef.current;
			activeSessionIdRef.current = snap.activeSessionId;
			if (prevSid && prevSid !== snap.activeSessionId) {
				sidePanelBySessionRef.current[prevSid] = sidePanelRef.current;
				const restored = sidePanelBySessionRef.current[snap.activeSessionId] ?? { tabs: [], activeTabId: null };
				dispatchSidePanel({ type: "restore", state: restored });
			}
			setInitError(null);
			setSnapshot(snap);
			syncStreamFromSnapshot(snap.activeSessionId, snap.streaming, snap.secretary.activeRunId);
			return true;
		};
		void window.miniBuddy
			.getSnapshot()
			.then((snap) => {
				if (!mounted) return;
				acceptSnapshot(snap);
			})
			.catch((err: unknown) => {
				if (!mounted) return;
				setInitError(err instanceof Error ? err.message : String(err || "加载运行时状态失败"));
			});
		void window.miniBuddy
			.windowControl("isMaximized")
			.then((st) => {
				if (mounted) setMaximized(Boolean(st?.maximized));
			})
			.catch(() => {});
		void window.miniBuddy
			.browserGetState?.()
			.then((st) => {
				if (mounted && st) setBrowserState(st);
			})
			.catch(() => {});
		const unsub = window.miniBuddy.subscribe((ev: DesktopPushEvent) => {
			if (ev.type === "snapshot") {
				acceptSnapshot(ev.snapshot);
			} else if (ev.type === "stream") {
				if (ev.phase === "clear") {
					clearStreamForRun(ev.sessionId, ev.runId);
				} else {
					setStreamForSession(ev.sessionId, { runId: ev.runId, text: ev.text });
				}
			} else if (ev.type === "file_watch") {
				setSnapshot((prev) =>
					prev ? { ...prev, watcherStatus: ev.status, recentFileChanges: ev.recentChanges } : prev,
				);
			} else if (ev.type === "browser_state") {
				setBrowserState(ev.state);
				const tabTitle = ev.state.title?.trim() ? ev.state.title.trim().slice(0, 24) : "浏览器";
				if (ev.focusTab) {
					dispatchSidePanel({ type: "open", tab: { id: "browser:inline", kind: "browser", title: tabTitle } });
				} else {
					dispatchSidePanel({ type: "update_browser_title", title: tabTitle });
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
	}, [initRetryNonce]);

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
		if (target.jumpPending) {
			const first = snapshot.chat.find((c) => c.kind === "decision");
			if (first && first.kind === "decision") {
				closeWorkerTabs();
				scrollTargetRef.current?.(first.sessionId, first.askId);
			}
			return;
		}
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

	// Keep only open worker tabs refreshed as snapshot updates (avoids IPC churn for closed workers).
	const openWorkerIds = useMemo(
		() =>
			sideTabs
				.filter((t): t is Extract<SidePanelTab, { kind: "worker" }> => t.kind === "worker")
				.map((t) => t.workerSessionId),
		[sideTabs],
	);
	const openWorkerIdsKey = openWorkerIds.join("|");
	const workerRefreshKey = useMemo(() => {
		if (openWorkerIds.length === 0 || !snapshot) return "";
		const openSet = new Set(openWorkerIds);
		return snapshot.workers
			.filter((w) => openSet.has(w.sessionId))
			.map((w) => `${w.sessionId}:${w.updatedAt}:${w.status}`)
			.join("|");
	}, [openWorkerIds, snapshot]);
	useEffect(() => {
		if (!openWorkerIdsKey || !workerRefreshKey) return;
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
				setBannerError(undefined);
			} else if (res.error) {
				setBannerError(res.error);
			}
		},
		[snapshot?.activeSessionId],
	);

	const handleRenameConversation = useCallback(async (sessionId: string, title: string) => {
		const res = await window.miniBuddy.renameConversation?.(sessionId, title);
		if (res && !res.ok && res.error) {
			setBannerError(res.error);
		}
		return res ?? { ok: false, error: "不支持重命名对话。" };
	}, []);

	const handleDeleteConversation = useCallback(async (sessionId: string) => {
		const res = await window.miniBuddy.deleteConversation?.(sessionId);
		if (res?.ok) {
			delete sidePanelBySessionRef.current[sessionId];
			setBannerError(undefined);
		} else if (res?.error) {
			setBannerError(res.error);
		}
		return res ?? { ok: false, error: "不支持删除对话。" };
	}, []);

	const handleSetApprovalMode = useCallback(async (mode: ApprovalMode) => {
		const res = await window.miniBuddy.setApprovalMode?.(mode);
		if (res?.ok) {
			setSnapshot((prev) => (prev ? { ...prev, config: { ...prev.config, approvalMode: mode } } : prev));
		} else if (res?.error) {
			setBannerError(res.error);
		}
		return res ?? { ok: false, error: "不支持切换审批模式。" };
	}, []);

	const handleRevertCheckpoint = useCallback(async (checkpointId?: string, force?: boolean) => {
		const res = await window.miniBuddy.revertCheckpoint?.(checkpointId, force);
		if (res && !res.ok && res.error) {
			setBannerError(res.error);
		}
		return res ?? { ok: false, error: "不支持撤销修改。" };
	}, []);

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
		async (patch: SaveDesktopConfigInput, restartConfirm?: RestartConfirmToken): Promise<ActionResult> => {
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
			return;
		}
		const targetConv = snapshot.conversations.find(
			(c) => c.pendingCount > 0 && c.sessionId !== snapshot.activeSessionId,
		);
		if (targetConv) {
			pendingNavRef.current = { sessionId: targetConv.sessionId, jumpPending: true };
			setRoute("chat");
			void window.miniBuddy.selectConversation(targetConv.sessionId).then((res) => {
				if (res.ok) {
					setNavNonce((n) => n + 1);
				} else if (res.error) {
					pendingNavRef.current = null;
					setBannerError(res.error);
				}
			});
		}
	}, [snapshot, closeWorkerTabs]);

	const triggerScheduleRefresh = useCallback(() => {
		setScheduleRefreshNonce((n) => n + 1);
	}, []);

	const handleClearWorkspaceChanges = useCallback(async () => {
		await window.miniBuddy.clearWorkspaceChanges();
	}, []);

	const updateScheduleTabItem = useCallback((updated: ScheduleItemView) => {
		dispatchSidePanel({ type: "update_schedule", schedule: updated });
	}, []);

	return {
		snapshot,
		initError,
		retryInit,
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
		handleRenameConversation,
		handleDeleteConversation,
		handleSetApprovalMode,
		handleRevertCheckpoint,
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
