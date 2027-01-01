import { AlertTriangle, CheckCircle2, History, Maximize2, Minus, Search, Square, SquarePen, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ConversationSummaryView, DesktopSnapshot, WorkerSummaryView } from "../../../shared/contracts.ts";
import { WORKER_STATUS_LABEL } from "../../lib/format.ts";
import { StatusOrb, type StatusOrbTone } from "../../ui/StatusOrb.tsx";

interface TitleBarProps {
	floating: boolean;
	snapshot: DesktopSnapshot | null;
	maximized: boolean;
	onNewChat: () => void;
	onOpenSearch: (mode: "sessions" | "messages") => void;
	onSelectConversation: (sessionId: string) => void;
	onOpenWorker: (workerSessionId: string) => void;
	onJumpPending: () => void;
}

function resolveStatus(snapshot: DesktopSnapshot | null): {
	tone: StatusOrbTone;
	label: string;
} {
	if (!snapshot || !snapshot.configured) {
		return { tone: "offline", label: "Mini Buddy · 待连接" };
	}
	const otherPending = snapshot.conversations
		.filter((c) => c.sessionId !== snapshot.activeSessionId)
		.reduce((acc, c) => acc + c.pendingCount, 0);
	const hasWaiting =
		snapshot.secretary.status === "waiting_approval" ||
		snapshot.secretary.status === "waiting_input" ||
		snapshot.pendingDecisionCount > 0;
	if (hasWaiting) {
		const cnt = snapshot.pendingDecisionCount;
		return {
			tone: "waiting",
			label: cnt > 0 ? `Mini Buddy · ${cnt} 项待确认` : "Mini Buddy · 等你确认",
		};
	}
	if (snapshot.secretary.status === "interrupted") {
		return { tone: "error", label: "Mini Buddy · 任务中断" };
	}
	const runningWorkers = snapshot.workers.filter((w) => w.status === "running" || w.status === "queued").length;
	if (snapshot.secretary.status === "running") {
		return {
			tone: "working",
			label: runningWorkers > 0 ? "Mini Buddy · 协作处理中" : "Mini Buddy · 正在回复",
		};
	}
	if (runningWorkers > 0) {
		return { tone: "working", label: `Mini Buddy · ${runningWorkers} 项后台处理中` };
	}
	if (otherPending > 0) {
		return { tone: "waiting", label: `Mini Buddy · 其他会话有 ${otherPending} 项待办` };
	}
	return { tone: "idle", label: "Mini Buddy · 在线" };
}

export function TitleBar({
	floating,
	snapshot,
	maximized,
	onNewChat,
	onOpenSearch,
	onSelectConversation,
	onOpenWorker,
	onJumpPending,
}: TitleBarProps) {
	const [popoverOpen, setPopoverOpen] = useState(false);
	const popRef = useRef<HTMLDivElement>(null);
	const status = resolveStatus(snapshot);

	const runningWorkers: WorkerSummaryView[] =
		snapshot?.workers.filter(
			(w) =>
				w.status === "running" ||
				w.status === "queued" ||
				w.status === "awaiting_approval" ||
				w.status === "awaiting_input",
		) ?? [];
	const otherPendingConvs: ConversationSummaryView[] =
		snapshot?.conversations.filter((c) => c.sessionId !== snapshot.activeSessionId && c.pendingCount > 0) ?? [];
	const hasPopoverContent =
		runningWorkers.length > 0 || otherPendingConvs.length > 0 || (snapshot?.pendingDecisionCount ?? 0) > 0;
	const otherPendingCount = otherPendingConvs.reduce((acc, c) => acc + c.pendingCount, 0);

	useEffect(() => {
		if (!popoverOpen) return;
		const onDown = (e: PointerEvent) => {
			if (!popRef.current?.contains(e.target as Node)) setPopoverOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setPopoverOpen(false);
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [popoverOpen]);

	const canNewChat = Boolean(snapshot?.configured);
	const hasMessages = (snapshot?.chat.length ?? 0) > 0;

	return (
		<header className={`mb-titlebar${floating ? " is-floating" : ""}`}>
			<div className="mb-titlebar-drag" aria-hidden="true" />

			{!floating && (
				<div className="mb-capsule-wrap" ref={popRef}>
					<button
						type="button"
						data-testid="status-capsule"
						className={`mb-status-capsule is-${status.tone}`}
						aria-live="polite"
						aria-expanded={popoverOpen}
						onClick={() => {
							if (hasPopoverContent) {
								setPopoverOpen((v) => !v);
							} else if (snapshot?.configured) {
								onOpenSearch("sessions");
							}
						}}
						title={hasPopoverContent ? "查看当前进行中与待处理事项" : "点击切换历史对话"}
					>
						<StatusOrb tone={status.tone} size={18} />
						<span className="mb-status-label">{status.label}</span>
					</button>

					{popoverOpen && (
						<div className="mb-capsule-popover" role="dialog" aria-label="进行中与待处理事项">
							{runningWorkers.length > 0 && (
								<div className="mb-pop-section">
									<div className="mb-pop-title">当前会话任务</div>
									{runningWorkers.map((w) => (
										<button
											key={w.sessionId}
											type="button"
											className="mb-pop-item"
											onClick={() => {
												setPopoverOpen(false);
												if (w.pendingCount > 0) onJumpPending();
												else onOpenWorker(w.sessionId);
											}}
										>
											<span
												className={`mb-dot ${w.pendingCount > 0 ? "is-warn" : "is-live"}`}
												aria-hidden="true"
											/>
											<span className="mb-pop-item-text">{w.title}</span>
											<span className="mb-pop-item-meta">{WORKER_STATUS_LABEL[w.status]}</span>
										</button>
									))}
								</div>
							)}
							{(snapshot?.pendingDecisionCount ?? 0) > 0 &&
								runningWorkers.every((w) => w.pendingCount === 0) && (
									<div className="mb-pop-section">
										<button
											type="button"
											className="mb-pop-item"
											onClick={() => {
												setPopoverOpen(false);
												onJumpPending();
											}}
										>
											<AlertTriangle size={14} className="mb-tone-warn" />
											<span className="mb-pop-item-text">
												当前对话有 {snapshot?.pendingDecisionCount} 项待确认
											</span>
											<span className="mb-pop-item-meta">定位</span>
										</button>
									</div>
								)}
							{otherPendingConvs.length > 0 && (
								<div className="mb-pop-section">
									<div className="mb-pop-title">其他会话待处理</div>
									{otherPendingConvs.map((c) => (
										<button
											key={c.sessionId}
											type="button"
											className="mb-pop-item"
											onClick={() => {
												setPopoverOpen(false);
												onSelectConversation(c.sessionId);
											}}
										>
											<AlertTriangle size={14} className="mb-tone-warn" />
											<span className="mb-pop-item-text">{c.title}</span>
											<span className="mb-pop-item-meta">{c.pendingCount} 项</span>
										</button>
									))}
								</div>
							)}
							{!hasPopoverContent && (
								<div className="mb-pop-empty">
									<CheckCircle2 size={14} className="mb-tone-accent" />
									<span>一切安静，没有待办事项</span>
								</div>
							)}
						</div>
					)}
				</div>
			)}

			<div className="mb-titlebar-right">
				{!floating && (
					<>
						<div className="mb-titlebar-actions">
							<button
								type="button"
								data-testid="btn-new-chat"
								className="mb-header-btn"
								disabled={!canNewChat || !hasMessages}
								title="新对话（Ctrl+N）"
								aria-label="新对话"
								onClick={onNewChat}
							>
								<SquarePen size={15} strokeWidth={1.65} />
							</button>
							<button
								type="button"
								data-testid="btn-history"
								className="mb-header-btn"
								title="历史对话"
								aria-label="历史对话"
								onClick={() => onOpenSearch("sessions")}
							>
								<History size={15} strokeWidth={1.65} />
								{otherPendingCount > 0 && <span className="mb-header-dot" aria-hidden="true" />}
							</button>
							<button
								type="button"
								data-testid="btn-search"
								className="mb-header-btn"
								title="搜索消息（Ctrl+K）"
								aria-label="搜索消息"
								onClick={() => onOpenSearch("messages")}
							>
								<Search size={15} strokeWidth={1.65} />
							</button>
						</div>
						<span className="mb-titlebar-sep" aria-hidden="true" />
					</>
				)}

				<div className={`mb-win-controls${floating ? " is-floating" : ""}`}>
					<button
						type="button"
						className="mb-win-btn"
						aria-label="最小化"
						onClick={() => void window.miniBuddy.windowControl("minimize")}
					>
						<Minus size={14} strokeWidth={1.65} />
					</button>
					<button
						type="button"
						className="mb-win-btn"
						aria-label={maximized ? "还原窗口" : "最大化"}
						onClick={() => void window.miniBuddy.windowControl("maximize")}
					>
						{maximized ? <Square size={11} strokeWidth={1.65} /> : <Maximize2 size={12.5} strokeWidth={1.65} />}
					</button>
					<button
						type="button"
						className="mb-win-btn is-close"
						aria-label="关闭窗口"
						onClick={() => void window.miniBuddy.windowControl("close")}
					>
						<X size={15} strokeWidth={1.65} />
					</button>
				</div>
			</div>
		</header>
	);
}
