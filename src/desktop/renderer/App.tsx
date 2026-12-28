import {
	ArrowDown,
	ArrowUp,
	Bell,
	FolderOpen,
	MessageSquare,
	Monitor,
	Moon,
	PanelLeft,
	PanelRight,
	Settings,
	Sparkles,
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
import { DecisionCard } from "./components/DecisionCard.tsx";
import { SafeMarkdown } from "./components/SafeMarkdown.tsx";
import { SettingsModal } from "./components/SettingsModal.tsx";
import { WorkerPanel } from "./components/WorkerPanel.tsx";

const WORKER_STATUS_TEXT: Record<WorkerBadgeStatus, string> = {
	awaiting_approval: "待审批",
	awaiting_input: "待回答",
	running: "执行中",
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

export function App() {
	const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
	const [streaming, setStreaming] = useState<{ runId: string; text: string } | null>(null);
	const [draft, setDraft] = useState("");
	const [sending, setSending] = useState(false);
	const [bannerError, setBannerError] = useState<string | undefined>();
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth >= 760);
	const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
	const [workerDetail, setWorkerDetail] = useState<WorkerDetailView | null>(null);
	const [showScrollBottom, setShowScrollBottom] = useState(false);

	const composerRef = useRef<HTMLTextAreaElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const stickToBottomRef = useRef(true);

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
				setSnapshot(ev.snapshot);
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
			}
		});
		return () => {
			mounted = false;
			unsub();
		};
	}, []);

	const pendingWorkerRefreshKey = snapshot?.workers.map((w) => `${w.sessionId}:${w.updatedAt}:${w.status}`).join("|");
	useEffect(() => {
		if (selectedWorkerId && pendingWorkerRefreshKey !== undefined) {
			void refreshWorkerDetail(selectedWorkerId);
		}
	}, [selectedWorkerId, pendingWorkerRefreshKey, refreshWorkerDetail]);

	// Ctrl+L focuses main composer without hijacking Tab/Enter on decision cards.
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

	// Smart auto-scroll: never yank scroll position when user is reading history.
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

	// Auto-grow textarea height smoothly.
	useEffect(() => {
		const el = composerRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
		void draft;
	}, [draft]);

	const handleSend = async () => {
		const text = draft.trim();
		if (!text || sending) return;
		if (!snapshot?.configured) {
			setSettingsOpen(true);
			return;
		}
		setSending(true);
		setBannerError(undefined);
		try {
			const res = await window.miniBuddy.sendMessage(text);
			if (res.ok) {
				setDraft("");
				stickToBottomRef.current = true;
			} else {
				setBannerError(res.error ?? "发送失败");
			}
		} finally {
			setSending(false);
			composerRef.current?.focus();
		}
	};

	const handleStop = async (sessionId: string, runId: string) => {
		const res = await window.miniBuddy.stopRun(sessionId, runId);
		if (!res.ok && res.error) setBannerError(res.error);
	};

	const handleAnswer = async (sessionId: string, askId: string, text: string) => {
		setBannerError(undefined);
		const res = await window.miniBuddy.answerQuestion(sessionId, askId, text);
		if (!res.ok) setBannerError(res.error ?? "提交回答失败");
	};

	const handleDecide = async (sessionId: string, askId: string, approved: boolean, note?: string) => {
		setBannerError(undefined);
		const res = await window.miniBuddy.decideApproval(sessionId, askId, approved, note);
		if (!res.ok) setBannerError(res.error ?? "提交审批失败");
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
			<div className="empty-state" style={{ marginTop: "20vh" }}>
				<div className="empty-desc">正在启动 mini-buddy…</div>
			</div>
		);
	}

	const isRunning = snapshot.secretary.status === "running";
	const totalDirs = snapshot.config.readDirs.length + snapshot.config.writeDirs.length;
	const shellClass = [
		"app-shell",
		!sidebarOpen ? "sidebar-hidden" : "",
		selectedWorkerId && workerDetail ? "panel-open" : "",
	]
		.filter(Boolean)
		.join(" ");

	const ThemeIcon = theme === "dark" ? Moon : theme === "light" ? Sun : Monitor;
	const themeLabel = theme === "dark" ? "深色" : theme === "light" ? "浅色" : "跟随系统";

	return (
		<div className={shellClass}>
			{/* Left Sidebar */}
			{sidebarOpen && (
				<aside className="sidebar" aria-label="导航与后台工作">
					<div className="sidebar-top">
						<div className="brand">
							<span className="brand-mark">m</span>
							<span>mini-buddy</span>
						</div>
						<button
							type="button"
							className="icon-btn"
							onClick={() => setSidebarOpen(false)}
							aria-label="收起侧栏"
						>
							<PanelLeft size={15} />
						</button>
					</div>

					<div className="sidebar-scroll">
						<div className="nav-group">
							<button
								type="button"
								className={`nav-row${!selectedWorkerId ? " active" : ""}`}
								onClick={() => {
									setSelectedWorkerId(null);
									composerRef.current?.focus();
								}}
							>
								<MessageSquare size={14} style={{ flexShrink: 0 }} />
								<span className="nav-row-label">主对话</span>
								{snapshot.pendingDecisionCount > 0 && (
									<span className="nav-badge" title={`${snapshot.pendingDecisionCount} 项待处理`}>
										{snapshot.pendingDecisionCount}
									</span>
								)}
							</button>
						</div>

						<div className="nav-group">
							<div className="nav-section-title">
								<span>后台工作</span>
								<span>{snapshot.workers.length > 0 ? snapshot.workers.length : ""}</span>
							</div>
							{snapshot.workers.length === 0 ? (
								<div className="sidebar-empty">暂无后台委托</div>
							) : (
								snapshot.workers.map((w) => (
									<button
										key={w.sessionId}
										type="button"
										className={`nav-row${selectedWorkerId === w.sessionId ? " active" : ""}`}
										onClick={() => setSelectedWorkerId(w.sessionId)}
										title={`${w.title} · ${WORKER_STATUS_TEXT[w.status]}`}
									>
										<span className={`status-dot ${w.status}`} aria-hidden="true" />
										<span className="nav-row-label">{w.title}</span>
										{w.pendingCount > 0 && <span className="nav-badge">{w.pendingCount}</span>}
									</button>
								))
							)}
						</div>
					</div>

					<div className="sidebar-footer">
						<button type="button" className="nav-row" onClick={() => setSettingsOpen(true)}>
							<Settings size={14} style={{ flexShrink: 0 }} />
							<span className="nav-row-label">{snapshot.configured ? "连接与目录设置" : "配置模型连接"}</span>
						</button>
					</div>
				</aside>
			)}

			{/* Main Conversation Pane */}
			<main className="main-pane">
				<header className="topbar">
					<div className="topbar-left">
						{!sidebarOpen && (
							<button
								type="button"
								className="icon-btn"
								onClick={() => setSidebarOpen(true)}
								aria-label="展开侧栏"
							>
								<PanelLeft size={15} />
							</button>
						)}
						<span className="topbar-title">个人秘书</span>
						{isRunning && (
							<span className="topbar-status-pill">
								<span className="status-dot running" aria-hidden="true" />
								正在处理
							</span>
						)}
						{snapshot.pendingDecisionCount > 0 && (
							<span className="topbar-status-pill amber">{snapshot.pendingDecisionCount} 项待你决定</span>
						)}
					</div>
					<div className="topbar-right">
						<button
							type="button"
							className="icon-btn"
							onClick={cycleTheme}
							title={`主题：${themeLabel}（点击切换）`}
							aria-label={`切换主题，当前${themeLabel}`}
						>
							<ThemeIcon size={15} />
						</button>
						<button
							type="button"
							className="icon-btn"
							onClick={() => setSettingsOpen(true)}
							title="连接与工作目录"
							aria-label="连接与工作目录"
						>
							<Settings size={15} />
						</button>
						{snapshot.workers.length > 0 && (
							<button
								type="button"
								className={`icon-btn${selectedWorkerId ? " active" : ""}`}
								onClick={() => {
									if (selectedWorkerId) {
										setSelectedWorkerId(null);
									} else {
										setSelectedWorkerId(snapshot.workers[0].sessionId);
									}
								}}
								title="切换成果预览面板"
								aria-label="切换成果预览面板"
							>
								<PanelRight size={15} />
							</button>
						)}
					</div>
				</header>

				<div className="chat-scroll" ref={scrollRef} onScroll={onFeedScroll}>
					{snapshot.chat.length === 0 && !streaming ? (
						<div className="empty-state">
							<div className="empty-icon">
								<Sparkles size={18} />
							</div>
							<h1 className="empty-title">把一件真实的事情交给我</h1>
							<p className="empty-desc">
								{snapshot.configured
									? "我会帮你拆解并交给后台执行；过程中你可以继续聊天，涉及文件新建或修改前会先请你确认。"
									: "先连接你的模型服务（支持本机回环免密钥）并选择需要协作的工作目录。"}
							</p>
							{!snapshot.configured && (
								<div className="empty-actions">
									<button type="button" className="btn btn-primary" onClick={() => setSettingsOpen(true)}>
										<Settings size={14} />
										<span>设置模型与目录</span>
									</button>
								</div>
							)}
							{snapshot.configured && totalDirs === 0 && (
								<div className="empty-actions">
									<button type="button" className="btn" onClick={() => setSettingsOpen(true)}>
										<FolderOpen size={14} />
										<span>授权工作目录</span>
									</button>
								</div>
							)}
							<div className="empty-meta">
								{snapshot.configured
									? `已连接 ${snapshot.config.modelId} · 已授权 ${snapshot.config.readDirs.length} 个只读 / ${snapshot.config.writeDirs.length} 个可写目录`
									: "Ctrl+L 随时回到输入框"}
							</div>
						</div>
					) : (
						<div className="chat-column">
							{snapshot.chat.map((item) => {
								if (item.kind === "user") {
									return (
										<div key={item.id} className="msg-user">
											{item.text}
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
												<div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.text}</div>
											</div>
										</div>
									);
								}
								if (item.kind === "worker_card") {
									return (
										<div key={item.id} className="card">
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
															item.status === "awaiting_approval" || item.status === "awaiting_input"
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
													<div className="worker-card-summary">
														{item.summary
															.replace(/[#*`>_~]+/g, "")
															.replace(/\s+/g, " ")
															.trim()}
													</div>
												)}
												<div className="worker-card-meta">
													<span>{item.toolCount} 步工具调用</span>
													{item.artifacts.length > 0 && <span>· {item.artifacts.length} 份产出文件</span>}
													<span>· 点击查看详情与续改</span>
												</div>
											</button>
										</div>
									);
								}
								return (
									<DecisionCard key={item.id} card={item} onAnswer={handleAnswer} onDecide={handleDecide} />
								);
							})}

							{streaming && (
								<div className="msg-assistant msg-streaming" data-testid="streaming-preview">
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
						<button type="button" className="scroll-bottom-btn" onClick={scrollToBottom}>
							<ArrowDown size={13} />
							<span>回到底部</span>
						</button>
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
					<div className="composer">
						<textarea
							ref={composerRef}
							rows={1}
							placeholder={
								snapshot.configured
									? "交代一件任务，或继续聊（Enter 发送，Shift+Enter 换行，Ctrl+L 聚焦）"
									: "先点击右下角或上方设置连接模型服务"
							}
							value={draft}
							onChange={(e) => setDraft(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
									e.preventDefault();
									void handleSend();
								}
							}}
						/>
						<div className="composer-bar">
							<div className="composer-meta">
								<button type="button" className="composer-chip" onClick={() => setSettingsOpen(true)}>
									{snapshot.configured ? snapshot.config.modelId : "未配置模型"}
								</button>
								<button type="button" className="composer-chip" onClick={() => setSettingsOpen(true)}>
									<FolderOpen size={12} style={{ flexShrink: 0 }} />
									<span>
										{snapshot.config.readDirs.length} 读 / {snapshot.config.writeDirs.length} 写
									</span>
								</button>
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
									title="发送"
									aria-label="发送"
									disabled={sending || !draft.trim()}
									onClick={() => void handleSend()}
								>
									<ArrowUp size={15} />
								</button>
							)}
						</div>
					</div>
				</div>
			</main>

			{/* Right Preview Panel */}
			{selectedWorkerId && workerDetail && (
				<WorkerPanel
					key={selectedWorkerId}
					detail={workerDetail}
					onClose={() => setSelectedWorkerId(null)}
					onStopRun={handleStop}
					onFollowUp={handleFollowUp}
				/>
			)}

			{settingsOpen && (
				<SettingsModal config={snapshot.config} onClose={() => setSettingsOpen(false)} onSave={handleSaveConfig} />
			)}
		</div>
	);
}
