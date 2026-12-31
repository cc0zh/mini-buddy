import {
	AlertTriangle,
	ArrowDown,
	ArrowUp,
	Bell,
	Bookmark,
	ChevronRight,
	Clock,
	FileText,
	FolderOpen,
	MessageSquare,
	Monitor,
	Moon,
	PanelLeft,
	PanelRight,
	Plus,
	Power,
	Settings,
	Square,
	Sun,
	X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
	DesktopConfig,
	DesktopPushEvent,
	DesktopSnapshot,
	ThemeMode,
	WorkerBadgeStatus,
	WorkerDetailView,
} from "../shared/contracts.ts";
import { BrandMark } from "./components/BrandMark.tsx";
import { DecisionCard, SettledDecisionRow } from "./components/DecisionCard.tsx";
import { MemoryView } from "./components/MemoryView.tsx";
import { SafeMarkdown } from "./components/SafeMarkdown.tsx";
import { SchedulesView } from "./components/SchedulesView.tsx";
import { SettingsModal, type SettingsTab } from "./components/SettingsModal.tsx";
import { WorkerPanel } from "./components/WorkerPanel.tsx";

const WORKER_STATUS_TEXT: Record<WorkerBadgeStatus, string> = {
	awaiting_approval: "待确认",
	awaiting_input: "待回答",
	running: "处理中",
	queued: "排队中",
	completed: "已完成",
	failed: "未完成",
	cancelled: "已停止",
	interrupted: "已中断",
};

function useAppliedTheme(theme: ThemeMode): void {
	useEffect(() => {
		const mq = window.matchMedia("(prefers-color-scheme: dark)");
		const apply = () => {
			const effective = theme === "system" ? (mq.matches ? "dark" : "light") : theme;
			document.documentElement.dataset.theme = effective;
		};
		apply();
		if (theme === "system") {
			mq.addEventListener("change", apply);
			return () => mq.removeEventListener("change", apply);
		}
		return undefined;
	}, [theme]);
}

function cleanCardSummary(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/^\s{0,3}#{1,6}\s+/gm, "")
		.replace(/^\s*>\s?/gm, "")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/~~([^~]+)~~/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

export function App() {
	const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
	const [streaming, setStreaming] = useState<{ runId: string; text: string } | null>(null);
	// In-memory per-conversation draft map (never persisted to SQLite/IPC logs/model context).
	const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
	// In-memory per-decision approval remark drafts keyed by `${rootSessionId}:${sessionId}:${askId}`.
	const [approvalNotesByKey, setApprovalNotesByKey] = useState<Record<string, string>>({});
	const [sending, setSending] = useState(false);
	const [recoveryBusy, setRecoveryBusy] = useState(false);
	const [bannerError, setBannerError] = useState<string | undefined>();
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [settingsTab, setSettingsTab] = useState<SettingsTab>("model");
	const [activeView, setActiveView] = useState<"chat" | "schedules" | "memory">("chat");
	const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 760);
	const autoCollapsedSidebarRef = useRef(false);
	const sidebarOpenRef = useRef(sidebarOpen);
	sidebarOpenRef.current = sidebarOpen;
	const toggleSidebar = useCallback((open: boolean) => {
		autoCollapsedSidebarRef.current = false;
		setSidebarOpen(open);
	}, []);
	const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
	const [openDocNonce, setOpenDocNonce] = useState(0);
	const [panelExpanded, setPanelExpanded] = useState(false);
	const [workerDetail, setWorkerDetail] = useState<WorkerDetailView | null>(null);
	const [showScrollBottom, setShowScrollBottom] = useState(false);

	const activeSessionId = snapshot?.activeSessionId ?? "";
	const draft = activeSessionId ? (draftsBySession[activeSessionId] ?? "") : "";
	const setCurrentDraft = useCallback(
		(value: string) => {
			if (!activeSessionId) return;
			setDraftsBySession((prev) => {
				if (value.length === 0) {
					if (!(activeSessionId in prev)) return prev;
					const next = { ...prev };
					delete next[activeSessionId];
					return next;
				}
				return prev[activeSessionId] === value ? prev : { ...prev, [activeSessionId]: value };
			});
		},
		[activeSessionId],
	);

	const composerRef = useRef<HTMLTextAreaElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const stickToBottomRef = useRef(true);
	const pendingNavRef = useRef<{ sessionId?: string; workerSessionId?: string } | null>(null);
	const [navNonce, setNavNonce] = useState(0);

	const theme = snapshot?.config.theme ?? "system";
	useAppliedTheme(theme);

	const refreshWorkerDetail = useCallback(async (workerId: string | null) => {
		if (!workerId) {
			setWorkerDetail(null);
			return;
		}
		const detail = await window.miniBuddy.getWorkerDetail(workerId);
		setWorkerDetail(detail);
	}, []);

	useEffect(() => {
		let mounted = true;
		void window.miniBuddy.getSnapshot().then((snap) => {
			if (!mounted) return;
			setSnapshot(snap);
			setStreaming(snap.streaming ?? null);
		});
		const unsub = window.miniBuddy.subscribe((ev: DesktopPushEvent) => {
			if (ev.type === "snapshot") {
				setSnapshot((prev) => {
					if (prev && prev.activeSessionId !== ev.snapshot.activeSessionId) {
						setActiveView("chat");
						setSelectedWorkerId(null);
						setPanelExpanded(false);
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
			} else if (ev.type === "navigate") {
				pendingNavRef.current = { sessionId: ev.sessionId, workerSessionId: ev.workerSessionId };
				setActiveView("chat");
				setNavNonce((n) => n + 1);
			}
		});
		return () => {
			mounted = false;
			unsub();
		};
	}, []);

	const navigateToWorker = useCallback((workerSessionId: string) => {
		pendingNavRef.current = { workerSessionId };
		setActiveView("chat");
		setNavNonce((n) => n + 1);
	}, []);

	// Shared navigation resolver for BOTH sidebar "当前任务" clicks and notification clicks (same- or cross-session).
	useEffect(() => {
		void navNonce;
		const target = pendingNavRef.current;
		if (!target || !snapshot) return;
		// Wait until the matching session snapshot is active AND chat view is mounted before resolving target cards.
		if (target.sessionId && snapshot.activeSessionId !== target.sessionId) return;
		if (activeView !== "chat") {
			setActiveView("chat");
			return;
		}
		if (!scrollRef.current) return;
		pendingNavRef.current = null;

		if (!target.workerSessionId) return;
		const worker = snapshot.workers.find((w) => w.sessionId === target.workerSessionId);
		if (!worker) {
			// Target worker is stale/missing/no longer in this session: stay in the conversation without jumping elsewhere.
			setSelectedWorkerId(null);
			return;
		}
		const hasPending = worker.pendingCount > 0;
		const isNarrow = window.innerWidth <= 1080;
		// Keep narrow-screen overlay panels closed when a pending decision needs immediate visibility/action in the feed.
		if (hasPending && isNarrow) {
			setSelectedWorkerId(null);
			setPanelExpanded(false);
			if (window.innerWidth <= 760 && sidebarOpenRef.current) {
				autoCollapsedSidebarRef.current = true;
				setSidebarOpen(false);
			}
		} else {
			setSelectedWorkerId(worker.sessionId);
		}

		// Scroll the exact target decision card (if pending) or worker card into view after chat mounts.
		window.requestAnimationFrame(() => {
			const container = scrollRef.current;
			if (!container) return;
			const selector = hasPending
				? `.decision-card[data-session-id="${worker.sessionId}"]`
				: `[data-worker-card-id="${worker.sessionId}"]`;
			const el = container.querySelector<HTMLElement>(selector);
			if (!el) return;
			stickToBottomRef.current = false;
			el.scrollIntoView({ block: "center", behavior: "instant" });
			el.classList.remove("card-focus-pulse");
			void el.offsetWidth;
			el.classList.add("card-focus-pulse");
			window.setTimeout(() => el.classList.remove("card-focus-pulse"), 1400);
		});
	}, [navNonce, snapshot, activeView]);

	// Prune stale in-memory approval remark drafts ONLY for the active root session (or zero-pending conversations)
	// so switching conversations never discards another conversation's unsubmitted remark.
	useEffect(() => {
		if (!snapshot) return;
		const rootId = snapshot.activeSessionId;
		const liveKeys = new Set<string>();
		for (const item of snapshot.chat) {
			if (item.kind === "decision" && item.decisionKind === "approval") {
				liveKeys.add(`${rootId}:${item.sessionId}:${item.askId}`);
			}
		}
		const convPendingById = new Map(snapshot.conversations.map((c) => [c.sessionId, c.pendingCount]));
		setApprovalNotesByKey((prev) => {
			let changed = false;
			const next: Record<string, string> = {};
			for (const [k, v] of Object.entries(prev)) {
				const sep = k.indexOf(":");
				const keyRoot = sep >= 0 ? k.slice(0, sep) : "";
				if (keyRoot === rootId) {
					if (liveKeys.has(k)) next[k] = v;
					else changed = true;
				} else if (!convPendingById.has(keyRoot) || (convPendingById.get(keyRoot) ?? 0) === 0) {
					changed = true;
				} else {
					next[k] = v;
				}
			}
			return changed ? next : prev;
		});
	}, [snapshot]);

	const handleJumpToDecision = useCallback((targetSessionId: string, askId: string) => {
		setActiveView("chat");
		// On narrow/overlay widths collapse blocking overlays so the full decision card is completely unobstructed.
		if (window.innerWidth <= 1080) {
			setSelectedWorkerId(null);
			setPanelExpanded(false);
		}
		if (window.innerWidth <= 760 && sidebarOpenRef.current) {
			autoCollapsedSidebarRef.current = true;
			setSidebarOpen(false);
		}
		window.requestAnimationFrame(() => {
			window.requestAnimationFrame(() => {
				const container = scrollRef.current;
				if (!container) return;
				const el = container.querySelector<HTMLElement>(
					`.decision-card[data-session-id="${targetSessionId}"][data-ask-id="${askId}"]`,
				);
				if (!el) return;
				stickToBottomRef.current = false;
				el.scrollIntoView({ block: "center", behavior: "instant" });
				const cRect = container.getBoundingClientRect();
				const eRect = el.getBoundingClientRect();
				// On very short viewports ensure the footer action buttons remain completely visible above the composer.
				if (eRect.bottom > cRect.bottom - 4) {
					const footer = el.querySelector<HTMLElement>(".decision-footer");
					(footer ?? el).scrollIntoView({ block: "end", behavior: "instant" });
				}
				el.classList.remove("card-focus-pulse");
				void el.offsetWidth;
				el.classList.add("card-focus-pulse");
				el.focus({ preventScroll: true });
				window.setTimeout(() => el.classList.remove("card-focus-pulse"), 1400);
			});
		});
	}, []);

	const pendingWorkerRefreshKey = snapshot?.workers.map((w) => `${w.sessionId}:${w.updatedAt}:${w.status}`).join("|");
	useEffect(() => {
		if (selectedWorkerId && pendingWorkerRefreshKey !== undefined) {
			void refreshWorkerDetail(selectedWorkerId);
		}
	}, [selectedWorkerId, pendingWorkerRefreshKey, refreshWorkerDetail]);

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
				e.preventDefault();
				composerRef.current?.focus();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	// Automatically collapse the overlay sidebar when shrinking to <=760px, and restore it when widening back.
	useEffect(() => {
		const onResize = () => {
			if (window.innerWidth <= 760) {
				if (sidebarOpenRef.current) {
					autoCollapsedSidebarRef.current = true;
					setSidebarOpen(false);
				}
			} else if (autoCollapsedSidebarRef.current) {
				autoCollapsedSidebarRef.current = false;
				setSidebarOpen(true);
			}
		};
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	const onFeedScroll = () => {
		const el = scrollRef.current;
		if (!el) return;
		const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
		const nearBottom = dist <= 96;
		stickToBottomRef.current = nearBottom;
		setShowScrollBottom(!nearBottom);
	};

	const scrollToBottom = () => {
		const el = scrollRef.current;
		if (!el) return;
		stickToBottomRef.current = true;
		el.scrollTop = el.scrollHeight;
		setShowScrollBottom(false);
	};

	const chatLength = snapshot?.chat.length ?? 0;
	const streamingLength = streaming?.text.length ?? 0;
	useEffect(() => {
		const el = scrollRef.current;
		if (el && stickToBottomRef.current && (chatLength >= 0 || streamingLength >= 0)) {
			el.scrollTop = el.scrollHeight;
		}
	}, [chatLength, streamingLength]);

	useEffect(() => {
		const el = composerRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, 152)}px`;
		void draft;
	}, [draft]);

	const openSettings = (tab: SettingsTab = "model") => {
		setSettingsTab(tab);
		setSettingsOpen(true);
	};

	const handleSend = async (explicitText?: string) => {
		if (!snapshot?.configured) {
			openSettings("model");
			return;
		}
		const targetSessionId = snapshot.activeSessionId;
		const currentDraft = draftsBySession[targetSessionId] ?? "";
		const text = (explicitText ?? currentDraft).trim();
		if (!text || sending) return;
		setSending(true);
		setBannerError(undefined);
		try {
			const res = await window.miniBuddy.sendMessage(text, targetSessionId);
			if (res.ok) {
				if (explicitText === undefined) {
					// Clear ONLY the originating session's draft, and ONLY if unchanged while send was in flight.
					setDraftsBySession((prev) => {
						const live = prev[targetSessionId] ?? "";
						if (live.trim() !== text) return prev;
						const next = { ...prev };
						delete next[targetSessionId];
						return next;
					});
				}
				stickToBottomRef.current = true;
			} else {
				setBannerError(res.error ?? "发送失败");
			}
		} finally {
			setSending(false);
			composerRef.current?.focus();
		}
	};

	const handleNewConversation = async () => {
		if (!snapshot?.configured) {
			openSettings("model");
			return;
		}
		// Protect any conversation holding an unsent in-memory draft from being cleared or reused as blank.
		const draftProtectedIds = Object.entries(draftsBySession)
			.filter(([, v]) => v.trim().length > 0)
			.map(([k]) => k);
		const res = await window.miniBuddy.createConversation(draftProtectedIds);
		if (res.ok) {
			setActiveView("chat");
			setSelectedWorkerId(null);
			setPanelExpanded(false);
			setBannerError(undefined);
			composerRef.current?.focus();
		} else if (res.error) {
			setBannerError(res.error);
		}
	};

	const handleSelectConversation = async (sessionId: string) => {
		setActiveView("chat");
		if (sessionId === snapshot?.activeSessionId) {
			setSelectedWorkerId(null);
			return;
		}
		const res = await window.miniBuddy.selectConversation(sessionId);
		if (res.ok) {
			setSelectedWorkerId(null);
			setPanelExpanded(false);
			setBannerError(undefined);
		} else if (res.error) {
			setBannerError(res.error);
		}
	};

	const handleStop = async (sessionId: string, runId: string) => {
		const res = await window.miniBuddy.stopRun(sessionId, runId);
		if (!res.ok && res.error) setBannerError(res.error);
	};

	const handleResumeBlocked = async (sessionId: string, runId: string) => {
		if (recoveryBusy) return;
		setRecoveryBusy(true);
		setBannerError(undefined);
		try {
			const res = await window.miniBuddy.resumeInterruptedRun(sessionId, runId);
			if (!res.ok && res.error) setBannerError(res.error);
		} finally {
			setRecoveryBusy(false);
		}
	};

	const handleSkipBlocked = async (sessionId: string, runId: string) => {
		if (recoveryBusy) return;
		setRecoveryBusy(true);
		setBannerError(undefined);
		try {
			const res = await window.miniBuddy.skipInterruptedRun(sessionId, runId);
			if (!res.ok && res.error) setBannerError(res.error);
		} finally {
			setRecoveryBusy(false);
		}
	};

	const handleAnswer = async (sessionId: string, askId: string, text: string) => {
		setBannerError(undefined);
		const res = await window.miniBuddy.answerQuestion(sessionId, askId, text);
		if (!res.ok) setBannerError(res.error ?? "提交回答失败");
	};

	const handleDecide = async (sessionId: string, askId: string, approved: boolean, note?: string) => {
		setBannerError(undefined);
		const rootId = snapshot?.activeSessionId ?? "";
		const res = await window.miniBuddy.decideApproval(sessionId, askId, approved, note);
		if (res.ok) {
			const key = `${rootId}:${sessionId}:${askId}`;
			setApprovalNotesByKey((prev) => {
				if (!(key in prev)) return prev;
				const next = { ...prev };
				delete next[key];
				return next;
			});
		} else {
			setBannerError(res.error ?? "提交确认失败");
		}
	};

	const handleFollowUp = async (
		workerSessionId: string,
		text: string,
		mode: "next_run" | "steer",
		runId?: string,
	): Promise<boolean> => {
		setBannerError(undefined);
		const res = await window.miniBuddy.sendWorkerFollowUp(workerSessionId, text, mode, runId);
		if (!res.ok) {
			setBannerError(res.error ?? "发送修改要求失败");
			return false;
		}
		await refreshWorkerDetail(workerSessionId);
		return true;
	};

	const handleSaveConfig = async (next: Partial<DesktopConfig>) => {
		const res = await window.miniBuddy.saveConfig(next);
		if (res.snapshot) setSnapshot(res.snapshot);
		if (!res.ok) return { ok: false, error: res.error };
		setBannerError(undefined);
		return { ok: true };
	};

	const cycleTheme = () => {
		const order: ThemeMode[] = ["system", "light", "dark"];
		const next = order[(order.indexOf(theme) + 1) % order.length];
		void window.miniBuddy.setTheme(next);
	};

	if (!snapshot) {
		return (
			<div className="empty-state-wrap">
				<div className="empty-desc">正在启动 mini-buddy…</div>
			</div>
		);
	}

	const isRunning = snapshot.secretary.status === "running";
	const blockingRun = snapshot.secretary.blockingRun;
	const hasPanel = Boolean(selectedWorkerId && workerDetail);
	const totalDirs = snapshot.config.readDirs.length + snapshot.config.writeDirs.length;
	const shellClass = [
		"app-shell",
		!sidebarOpen ? "sidebar-hidden" : "",
		hasPanel ? (panelExpanded ? "panel-expanded" : "panel-open") : "",
	]
		.filter(Boolean)
		.join(" ");

	const ThemeIcon = theme === "dark" ? Moon : theme === "light" ? Sun : Monitor;
	const themeLabel = theme === "dark" ? "深色" : theme === "light" ? "浅色" : "跟随系统";

	const activeConv = snapshot.conversations.find((c) => c.sessionId === snapshot.activeSessionId);
	const topTitle =
		activeView === "schedules"
			? "定时委托"
			: activeView === "memory"
				? "记忆"
				: activeConv && activeConv.title !== "新对话"
					? activeConv.title
					: "个人秘书";
	const latestArtifactWorker = snapshot.workers.find((w) => w.artifacts.length > 0);

	const fillDraftFromStarter = (prompt: string) => {
		if (!snapshot?.activeSessionId) return;
		setCurrentDraft(prompt);
		window.requestAnimationFrame(() => {
			const el = composerRef.current;
			if (!el) return;
			el.focus();
			el.setSelectionRange(prompt.length, prompt.length);
		});
	};

	const taskStarters: Array<{ label: string; prompt: string }> =
		snapshot.config.readDirs.length > 0 && snapshot.config.writeDirs.length > 0
			? [
					{
						label: "整理资料目录的重点并起草汇总文档",
						prompt:
							"请查看我授权的资料目录，整理主要结论、待办事项和待确认问题，起草一份 Markdown 汇总并先给我确认。",
					},
					{
						label: "梳理会议纪要的待办、负责人与日期",
						prompt: "请阅读已有会议纪要，核对日期与负责人，按优先级列成行动清单，需要保存时先给我看改动。",
					},
				]
			: snapshot.config.readDirs.length > 0
				? [
						{
							label: "阅读当前资料目录并提炼结论与建议",
							prompt: "请阅读当前资料目录里的文件，帮我提炼核心结论、待确认问题和下一步建议。",
						},
					]
				: [
						{
							label: "给 3 件带截止时间的事排先后顺序",
							prompt:
								"请帮我把下面 3 件事按截止时间和紧急程度排先后顺序，并说明明天先做什么：1）周五 17:00 前提交下周评审大纲（约 2 小时）；2）明天 10:00 和设计确认首页文案（需今晚列 3 个问题）；3）下周二前整理上月报销票据。",
						},
						{
							label: "把零散进度改写成简洁的同步邮件",
							prompt:
								"请把这段进度改写成一封简洁礼貌的同步邮件：已完成初稿整理，周三 16:00 前补充时间核对表，目前等行政确认最终会议室；预计周四上午发正式版。",
						},
					];

	return (
		<div className={shellClass}>
			{/* Left Sidebar (sits directly on calm desk ground) */}
			{sidebarOpen && (
				<aside className="sidebar" aria-label="对话与后台工作">
					<div className="sidebar-top">
						<div className="brand">
							<BrandMark size={20} />
							<span>mini-buddy</span>
						</div>
						<button type="button" className="icon-btn" onClick={() => toggleSidebar(false)} aria-label="收起侧栏">
							<PanelLeft size={15} />
						</button>
					</div>

					<div className="sidebar-scroll">
						{snapshot.configured && (
							<div className="nav-group">
								<button type="button" className="nav-row nav-new" onClick={() => void handleNewConversation()}>
									<Plus size={14} style={{ flexShrink: 0 }} />
									<span className="nav-row-label">新对话</span>
								</button>
								<button
									type="button"
									className={`nav-row${activeView === "schedules" ? " active" : ""}`}
									onClick={() => {
										setActiveView("schedules");
										setSelectedWorkerId(null);
										setPanelExpanded(false);
									}}
								>
									<Clock size={14} style={{ flexShrink: 0, opacity: 0.78 }} />
									<span className="nav-row-label">定时委托</span>
								</button>
								<button
									type="button"
									className={`nav-row${activeView === "memory" ? " active" : ""}`}
									onClick={() => {
										setActiveView("memory");
										setSelectedWorkerId(null);
										setPanelExpanded(false);
									}}
								>
									<Bookmark size={14} style={{ flexShrink: 0, opacity: 0.78 }} />
									<span className="nav-row-label">记忆</span>
								</button>
							</div>
						)}

						{snapshot.conversations.length > 0 && (
							<div className="nav-group">
								<div className="nav-section-title">
									<span>对话</span>
								</div>
								{snapshot.conversations.map((conv) => (
									<button
										key={conv.sessionId}
										type="button"
										className={`nav-row${activeView === "chat" && conv.sessionId === snapshot.activeSessionId && !selectedWorkerId ? " active" : ""}`}
										onClick={() => void handleSelectConversation(conv.sessionId)}
										title={conv.title}
									>
										<MessageSquare size={13.5} style={{ flexShrink: 0, opacity: 0.72 }} />
										<span className="nav-row-label">{conv.title}</span>
										{conv.pendingCount > 0 ? (
											<span className="nav-badge" title={`${conv.pendingCount} 项待确认`}>
												{conv.pendingCount}
											</span>
										) : conv.status === "interrupted" ? (
											<span className="status-dot interrupted" aria-hidden="true" title="有中断待处理" />
										) : conv.status === "running" ? (
											<span className="status-dot running" aria-hidden="true" />
										) : null}
									</button>
								))}
							</div>
						)}

						{snapshot.workers.length > 0 && (
							<div className="nav-group">
								<div className="nav-section-title">
									<span>当前任务</span>
								</div>
								{snapshot.workers.map((w) => (
									<button
										key={w.sessionId}
										type="button"
										className={`nav-row${selectedWorkerId === w.sessionId ? " active" : ""}`}
										onClick={() => navigateToWorker(w.sessionId)}
										title={`${w.title} · ${WORKER_STATUS_TEXT[w.status]}`}
									>
										<span className={`status-dot ${w.status}`} aria-hidden="true" />
										<span className="nav-row-label">{w.title}</span>
									</button>
								))}
							</div>
						)}
					</div>

					<div className="sidebar-footer">
						<button type="button" className="nav-row" onClick={() => openSettings("model")}>
							<Settings size={14} style={{ flexShrink: 0 }} />
							<span className="nav-row-label">{snapshot.configured ? "模型、目录与工具" : "连接与设置"}</span>
						</button>
						<button
							type="button"
							className="nav-row"
							onClick={() => void window.miniBuddy.quitApp()}
							title="停止后台定时并彻底退出"
						>
							<Power size={14} style={{ flexShrink: 0, opacity: 0.72 }} />
							<span className="nav-row-label">彻底退出</span>
						</button>
					</div>
				</aside>
			)}

			{/* Main Conversation Sheet */}
			<main className="sheet main-pane">
				<header className="topbar">
					<div className="topbar-left">
						{!sidebarOpen && (
							<button
								type="button"
								className="icon-btn"
								onClick={() => toggleSidebar(true)}
								aria-label="展开侧栏"
							>
								<PanelLeft size={15} />
							</button>
						)}
						<span className="topbar-title" title={topTitle}>
							{topTitle}
						</span>
						{isRunning ? (
							<output className="topbar-status-pill">
								<span className="status-dot running" aria-hidden="true" />
								思考中
							</output>
						) : blockingRun ? (
							<output className="topbar-status-pill interrupted">
								<span className="status-dot interrupted" aria-hidden="true" />
								待恢复
							</output>
						) : null}
					</div>
					<div className="topbar-right">
						<button
							type="button"
							className="icon-btn"
							onClick={cycleTheme}
							title={`外观：${themeLabel}（点击切换）`}
							aria-label={`切换外观，当前${themeLabel}`}
						>
							<ThemeIcon size={15} />
						</button>
						{snapshot.workers.length > 0 && (
							<button
								type="button"
								className={`icon-btn${hasPanel ? " active" : ""}`}
								onClick={() => {
									if (hasPanel) {
										setSelectedWorkerId(null);
										setPanelExpanded(false);
									} else {
										setSelectedWorkerId(snapshot.workers[0].sessionId);
									}
								}}
								title={hasPanel ? "收起成果预览" : "打开成果预览"}
								aria-label={hasPanel ? "收起成果预览" : "打开成果预览"}
							>
								<PanelRight size={15} />
							</button>
						)}
					</div>
				</header>

				{activeView === "schedules" ? (
					<SchedulesView
						activeSessionId={snapshot.activeSessionId}
						configured={snapshot.configured}
						onJumpToSession={(sid) => void handleSelectConversation(sid)}
						onOpenSettings={() => openSettings("model")}
					/>
				) : activeView === "memory" ? (
					<MemoryView
						onEditInChat={(prompt) => {
							setActiveView("chat");
							setCurrentDraft(prompt);
							setTimeout(() => composerRef.current?.focus(), 0);
						}}
					/>
				) : (
					<>
						<div className="chat-scroll" ref={scrollRef} onScroll={onFeedScroll}>
							{snapshot.chat.length === 0 && !streaming ? (
								<div className="empty-state-wrap">
									<div className="empty-state">
										<div className="empty-brand">
											<BrandMark size={40} />
										</div>
										{!snapshot.configured ? (
											<>
												<h1 className="empty-title">整理资料、核对细节，确认后再保存</h1>
												<p className="empty-desc">
													连接模型即可开始交谈。比如把一份会议记录交给我，我会核对时间与待办、起草简报，经你确认后再写入文件。
												</p>
												<div className="empty-actions">
													<button
														type="button"
														className="btn btn-primary btn-lg"
														onClick={() => openSettings("model")}
													>
														<span>连接模型</span>
													</button>
												</div>
												<section className="empty-prep-list" aria-label="开始前说明">
													<div className="empty-prep-item">
														<span className="empty-prep-label">开始前</span>
														<span>按所用服务要求填写服务地址、模型名称（及所需密钥环境变量名）。</span>
													</div>
													<div className="empty-prep-item">
														<span className="empty-prep-label">权限说明</span>
														<span>
															不选文件夹也能直接交谈；需要整理文件时再按需授权，每次新建或修改前都会请你确认。
														</span>
													</div>
												</section>
												<button
													type="button"
													className="empty-inline-link"
													onClick={() => openSettings("capabilities")}
												>
													<span>查看内置工具与整理方法</span>
													<ChevronRight size={13} />
												</button>
											</>
										) : (
											<>
												<h1 className="empty-title">今天想先处理哪件事？</h1>
												<p className="empty-desc">
													交代目标后会在后台整理并汇报，需要改动文件时会先请你核对并确认。
												</p>
												{totalDirs === 0 ? (
													<>
														<div className="empty-actions" style={{ marginBottom: 18 }}>
															<button
																type="button"
																className="btn btn-primary"
																onClick={() => openSettings("folders")}
															>
																<FolderOpen size={14} />
																<span>选择工作文件夹</span>
															</button>
														</div>
														<div className="starter-grid">
															{taskStarters.map((starter) => (
																<button
																	key={starter.label}
																	type="button"
																	className="starter-btn"
																	title="填入输入框，可修改后再发送"
																	onClick={() => fillDraftFromStarter(starter.prompt)}
																>
																	<span className="starter-content">
																		<span className="starter-label">{starter.label}</span>
																		<span className="starter-preview">{starter.prompt}</span>
																	</span>
																	<span className="starter-action">填入</span>
																</button>
															))}
														</div>
														<div className="empty-context-note">
															暂未授权目录也能直接交谈；点选示例只填入输入框，不会自动发送
														</div>
													</>
												) : (
													<>
														<div className="starter-grid">
															{taskStarters.map((starter) => (
																<button
																	key={starter.label}
																	type="button"
																	className="starter-btn"
																	title="填入输入框，可修改后再发送"
																	onClick={() => fillDraftFromStarter(starter.prompt)}
																>
																	<span className="starter-content">
																		<span className="starter-label">{starter.label}</span>
																		<span className="starter-preview">{starter.prompt}</span>
																	</span>
																	<span className="starter-action">填入</span>
																</button>
															))}
														</div>
														<div className="empty-context-note">
															已授权只读 {snapshot.config.readDirs.length} / 可写{" "}
															{snapshot.config.writeDirs.length} 个目录 ·
															改写文件前均会请你确认；点选示例仅填入输入框
														</div>
													</>
												)}
											</>
										)}
									</div>
								</div>
							) : (
								<div className="chat-column">
									{snapshot.chat.map((item) => {
										if (item.kind === "user") {
											const statusHint =
												item.status === "queued"
													? "排队等待前序完成"
													: item.status === "interrupted"
														? "上次退出时中断"
														: item.status === "cancelled"
															? "已跳过"
															: undefined;
											return (
												<div key={item.id} className="msg-user-wrap">
													<div className="msg-user">{item.text}</div>
													{statusHint && (
														<div className={`msg-user-status ${item.status}`}>{statusHint}</div>
													)}
												</div>
											);
										}
										if (item.kind === "assistant") {
											return (
												<div
													key={item.id}
													className={`msg-assistant${item.status === "failed" ? " failed" : ""}`}
												>
													<SafeMarkdown text={item.text} />
												</div>
											);
										}
										if (item.kind === "notification") {
											return (
												<div
													key={item.id}
													className={`notification-card${item.severity === "error" ? " error" : ""}`}
												>
													<Bell size={14} style={{ flexShrink: 0, marginTop: 3 }} />
													<div style={{ minWidth: 0 }}>
														<div className="notification-title">{item.title}</div>
														<div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
															{item.text}
														</div>
													</div>
												</div>
											);
										}
										if (item.kind === "worker_card") {
											const hasArt = item.artifacts.length > 0;
											return (
												<div
													key={item.id}
													className="card worker-card"
													data-worker-card-id={item.workerSessionId}
												>
													<button
														type="button"
														className="worker-card-btn"
														onClick={() => setSelectedWorkerId(item.workerSessionId)}
													>
														<div className="worker-card-head">
															<span className={`status-dot ${item.status}`} aria-hidden="true" />
															<span className="worker-card-title">{item.title}</span>
															<span
																className={`pill${
																	item.status === "awaiting_approval" ||
																	item.status === "awaiting_input"
																		? " amber"
																		: item.status === "running" || item.status === "queued"
																			? " blue"
																			: item.status === "failed"
																				? " red"
																				: item.status === "completed"
																					? " green"
																					: ""
																}`}
															>
																{WORKER_STATUS_TEXT[item.status]}
															</span>
														</div>
														{item.summary && (
															<div className="worker-card-summary">{cleanCardSummary(item.summary)}</div>
														)}
														<div className="worker-card-meta">
															<span>
																<span className="worker-card-role">后台助手</span>
																{" · "}
																{hasArt
																	? `已生成 ${item.artifacts.length} 份文件`
																	: `共 ${item.toolCount} 步`}
															</span>
															<span className="worker-card-link">
																<span>{hasArt ? "查看成果" : "查看详情"}</span>
																<ChevronRight size={12} />
															</span>
														</div>
													</button>
												</div>
											);
										}
										if (item.kind === "settled_decision") {
											return <SettledDecisionRow key={item.id} item={item} />;
										}
										const noteKey = `${snapshot.activeSessionId}:${item.sessionId}:${item.askId}`;
										return (
											<DecisionCard
												key={item.id}
												card={item}
												noteValue={
													item.decisionKind === "approval"
														? (approvalNotesByKey[noteKey] ?? "")
														: undefined
												}
												onNoteChange={
													item.decisionKind === "approval"
														? (val) =>
																setApprovalNotesByKey((prev) => {
																	if (val.length === 0) {
																		if (!(noteKey in prev)) return prev;
																		const next = { ...prev };
																		delete next[noteKey];
																		return next;
																	}
																	return prev[noteKey] === val ? prev : { ...prev, [noteKey]: val };
																})
														: undefined
												}
												onAnswer={handleAnswer}
												onDecide={handleDecide}
											/>
										);
									})}

									{streaming && (
										<div
											className="msg-assistant msg-streaming"
											data-testid="streaming-preview"
											aria-live="polite"
										>
											<SafeMarkdown text={streaming.text} />
											<div className="streaming-tag">
												<span className="status-dot running" aria-hidden="true" />
												<span>正在生成…</span>
											</div>
										</div>
									)}
								</div>
							)}
						</div>

						{/* Floating Composer */}
						<div className="composer-wrap">
							{showScrollBottom && (
								<div className="scroll-bottom-row">
									<button type="button" className="scroll-bottom-btn" onClick={scrollToBottom}>
										<ArrowDown size={13} />
										<span>回到底部</span>
									</button>
								</div>
							)}
							{blockingRun && (
								<output className="recovery-banner" data-testid="interrupted-recovery-banner">
									<div className="recovery-banner-main">
										<AlertTriangle size={15} className="recovery-banner-icon" aria-hidden="true" />
										<div className="recovery-banner-body">
											<div className="recovery-banner-title">
												{blockingRun.inputKind === "notice"
													? "上次退出时有一条后台通知被中断"
													: "上次退出时有一条消息未处理完"}
											</div>
											<div className="recovery-banner-desc">
												{blockingRun.inputKind === "user" && `「${blockingRun.summary}」`}
												{blockingRun.queuedAfterCount > 0
													? `${blockingRun.inputKind === "user" ? "，" : ""}后续有 ${blockingRun.queuedAfterCount} 项正在排队等待。`
													: ""}
												{!blockingRun.canResume
													? "检测到有操作结果待核实，为避免重复执行，请勿直接继续。"
													: blockingRun.inputKind === "notice"
														? "可继续处理，或跳过它直接接收后续进展。"
														: "可继续处理，或放弃它后继续后续对话。"}
											</div>
										</div>
									</div>
									<div className="recovery-banner-actions">
										{blockingRun.canResume && (
											<button
												type="button"
												className="btn btn-primary"
												data-testid="recovery-resume-btn"
												disabled={recoveryBusy}
												onClick={() =>
													void handleResumeBlocked(snapshot.secretary.sessionId, blockingRun.runId)
												}
											>
												继续处理
											</button>
										)}
										<button
											type="button"
											className="btn"
											data-testid="recovery-skip-btn"
											disabled={recoveryBusy}
											onClick={() => void handleSkipBlocked(snapshot.secretary.sessionId, blockingRun.runId)}
										>
											{blockingRun.inputKind === "notice" ? "跳过并继续" : "放弃并继续"}
										</button>
									</div>
								</output>
							)}
							{bannerError && (
								<div className="error-banner" role="alert">
									<span>{bannerError}</span>
									<button
										type="button"
										className="icon-btn"
										style={{ width: 22, height: 22 }}
										onClick={() => setBannerError(undefined)}
									>
										<X size={13} />
									</button>
								</div>
							)}
							<div className={`composer${!snapshot.configured ? " disabled" : ""}`}>
								<textarea
									ref={composerRef}
									rows={1}
									disabled={!snapshot.configured}
									placeholder={snapshot.configured ? "交代一件任务，或继续聊…" : "完成模型连接后即可开始对话"}
									title={snapshot.configured ? "Enter 发送 · Shift+Enter 换行 · Ctrl+L 聚焦" : undefined}
									value={draft}
									onChange={(e) => setCurrentDraft(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
											e.preventDefault();
											void handleSend();
										}
									}}
								/>
								<div className="composer-bar">
									<div className="composer-meta">
										{snapshot.configured && (
											<>
												<button
													type="button"
													className="composer-chip"
													title={`当前模型：${snapshot.config.modelId}（点击修改连接）`}
													onClick={() => openSettings("model")}
												>
													<span className="composer-chip-text">{snapshot.config.modelId}</span>
												</button>
												<button
													type="button"
													className="composer-chip"
													title={`工作文件夹 · 只读 ${snapshot.config.readDirs.length} / 可写 ${snapshot.config.writeDirs.length}（点击管理）`}
													onClick={() => openSettings("folders")}
												>
													<FolderOpen size={12} style={{ flexShrink: 0 }} />
													<span className="composer-chip-text">
														只读 {snapshot.config.readDirs.length} / 可写{" "}
														{snapshot.config.writeDirs.length}
													</span>
												</button>
												{latestArtifactWorker && !hasPanel && (
													<button
														type="button"
														className="composer-chip artifact-quick-chip"
														title={`直接打开 ${latestArtifactWorker.artifacts[0].path}`}
														onClick={() => {
															setActiveView("chat");
															setSelectedWorkerId(latestArtifactWorker.sessionId);
															setOpenDocNonce((n) => n + 1);
														}}
													>
														<FileText size={12} style={{ flexShrink: 0 }} />
														<span className="composer-chip-text">
															打开 {latestArtifactWorker.artifacts[0].label}
														</span>
													</button>
												)}
											</>
										)}
									</div>
									{isRunning && snapshot.secretary.activeRunId ? (
										<button
											type="button"
											className="send-btn stop"
											title="停止当前回复"
											aria-label="停止当前回复"
											onClick={() =>
												void handleStop(snapshot.secretary.sessionId, snapshot.secretary.activeRunId!)
											}
										>
											<Square size={12} />
										</button>
									) : (
										<button
											type="button"
											className="send-btn"
											title="发送（Enter）"
											aria-label="发送"
											disabled={!snapshot.configured || sending || !draft.trim()}
											onClick={() => void handleSend()}
										>
											<ArrowUp size={15} />
										</button>
									)}
								</div>
							</div>
						</div>
					</>
				)}
			</main>

			{/* Balanced Document-First Preview Sheet */}
			{hasPanel && workerDetail && (
				<WorkerPanel
					key={selectedWorkerId}
					detail={workerDetail}
					expanded={panelExpanded}
					openDocNonce={openDocNonce}
					onToggleExpand={() => setPanelExpanded((v) => !v)}
					onClose={() => {
						setSelectedWorkerId(null);
						setPanelExpanded(false);
					}}
					onStopRun={handleStop}
					onJumpToDecision={handleJumpToDecision}
					onFollowUp={handleFollowUp}
				/>
			)}

			{settingsOpen && (
				<SettingsModal
					config={snapshot.config}
					initialTab={settingsTab}
					onClose={() => setSettingsOpen(false)}
					onSave={handleSaveConfig}
				/>
			)}
		</div>
	);
}
