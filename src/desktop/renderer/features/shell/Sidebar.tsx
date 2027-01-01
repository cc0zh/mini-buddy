import {
	Add01Icon,
	Calendar03Icon,
	Folder01Icon,
	LayoutLeftIcon,
	Message01Icon,
	PanelLeftIcon,
	Settings01Icon,
} from "@hugeicons/core-free-icons";
import { useMemo } from "react";
import type { ConversationSummaryView } from "../../../shared/contracts.ts";
import type { AppRoute, SidebarMode } from "../../app/useWorkbenchState.ts";
import { formatRelativeTime } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";

interface SidebarProps {
	mode: SidebarMode;
	explorerOpen: boolean;
	route: AppRoute;
	conversations: ConversationSummaryView[];
	activeSessionId: string;
	totalPendingCount: number;
	onNavigate: (route: AppRoute) => void;
	onSelectConversation: (sessionId: string) => void;
	onNewChat: () => void;
	onToggleMode: () => void;
	onToggleExplorer: () => void;
}

const NAV_ITEMS: Array<{ id: AppRoute; label: string; icon: typeof Message01Icon }> = [
	{ id: "chat", label: "对话", icon: Message01Icon },
	{ id: "schedules", label: "日程", icon: Calendar03Icon },
	{ id: "library", label: "成果库", icon: Folder01Icon },
	{ id: "settings", label: "设置", icon: Settings01Icon },
];

function groupConversations(conversations: ConversationSummaryView[]) {
	const now = new Date();
	const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const sevenDaysAgo = startOfToday - 6 * 86_400_000;
	const today: ConversationSummaryView[] = [];
	const recent: ConversationSummaryView[] = [];
	const earlier: ConversationSummaryView[] = [];

	for (const c of conversations) {
		if (c.updatedAt >= startOfToday) today.push(c);
		else if (c.updatedAt >= sevenDaysAgo) recent.push(c);
		else earlier.push(c);
	}
	return [
		{ key: "today", label: "今天", items: today },
		{ key: "recent", label: "近 7 天", items: recent },
		{ key: "earlier", label: "更早", items: earlier },
	].filter((g) => g.items.length > 0);
}

function SessionGroups({
	conversations,
	activeSessionId,
	onSelectConversation,
}: {
	conversations: ConversationSummaryView[];
	activeSessionId: string;
	onSelectConversation: (sessionId: string) => void;
}) {
	const groups = useMemo(() => groupConversations(conversations), [conversations]);

	if (conversations.length === 0) {
		return <div className="mb-empty-inline">暂无历史对话</div>;
	}

	return (
		<div className="mb-sidebar-sessions">
			{groups.map((g) => (
				<div key={g.key}>
					<div className="mb-session-group-label">{g.label}</div>
					<div className="mb-session-list">
						{g.items.map((c) => {
							const active = c.sessionId === activeSessionId;
							return (
								<button
									key={c.sessionId}
									type="button"
									className={`mb-session-row${active ? " is-active" : ""}`}
									title={c.title}
									onClick={() => onSelectConversation(c.sessionId)}
								>
									{c.pendingCount > 0 ? (
										<span
											className="mb-dot is-attention"
											title={`${c.pendingCount} 项待确认`}
											aria-hidden="true"
										/>
									) : c.status === "running" ? (
										<span className="mb-dot is-live" aria-hidden="true" />
									) : c.status === "interrupted" ? (
										<span className="mb-dot is-danger" aria-hidden="true" />
									) : null}
									<span className="mb-session-title">{c.title}</span>
									<span className="mb-session-time">{formatRelativeTime(c.updatedAt)}</span>
								</button>
							);
						})}
					</div>
				</div>
			))}
		</div>
	);
}

export function Sidebar({
	mode,
	explorerOpen,
	route,
	conversations,
	activeSessionId,
	totalPendingCount,
	onNavigate,
	onSelectConversation,
	onNewChat,
	onToggleMode,
	onToggleExplorer,
}: SidebarProps) {
	if (mode === "activity") {
		return (
			<div className="mb-sidebar-sheet" data-testid="sidebar" data-sidebar-mode="activity">
				<nav className="mb-activity-bar" aria-label="活动栏">
					<div className="mb-activity-group">
						{NAV_ITEMS.map((item) => {
							const active = route === item.id;
							return (
								<button
									key={item.id}
									type="button"
									data-testid={`nav-${item.id}`}
									className={`mb-activity-btn${active ? " is-active" : ""}`}
									title={item.label}
									aria-label={item.label}
									aria-current={active ? "page" : undefined}
									onClick={() => onNavigate(item.id)}
								>
									<AppIcon icon={item.icon} size={16} />
									{item.id === "chat" && totalPendingCount > 0 && (
										<span className="mb-activity-dot" aria-hidden="true" />
									)}
								</button>
							);
						})}
					</div>
					<div className="mb-activity-group">
						<button
							type="button"
							className={`mb-activity-btn${explorerOpen ? " is-active" : ""}`}
							title={explorerOpen ? "收起会话列表" : "展开会话列表"}
							aria-label={explorerOpen ? "收起会话列表" : "展开会话列表"}
							onClick={onToggleExplorer}
						>
							<AppIcon icon={PanelLeftIcon} size={15} />
						</button>
						<button
							type="button"
							className="mb-activity-btn"
							data-testid="btn-sidebar-mode"
							title="切换为经典侧边栏"
							aria-label="切换为经典侧边栏"
							onClick={onToggleMode}
						>
							<AppIcon icon={LayoutLeftIcon} size={15} />
						</button>
					</div>
				</nav>

				{explorerOpen && (
					<div className="mb-explorer-pane" data-testid="sidebar-explorer">
						<div className="mb-sidebar-head">
							<span className="mb-sidebar-brand">会话</span>
							<div className="mb-sidebar-head-actions">
								<button
									type="button"
									className="mb-icon-btn"
									title="新对话"
									aria-label="新对话"
									onClick={onNewChat}
								>
									<AppIcon icon={Add01Icon} size={14} />
								</button>
							</div>
						</div>
						<SessionGroups
							conversations={conversations}
							activeSessionId={activeSessionId}
							onSelectConversation={onSelectConversation}
						/>
					</div>
				)}
			</div>
		);
	}

	return (
		<div className="mb-sidebar-sheet" data-testid="sidebar" data-sidebar-mode="classic">
			<div className="mb-sidebar-classic">
				<div className="mb-sidebar-head">
					<span className="mb-sidebar-brand">Mini Buddy</span>
					<div className="mb-sidebar-head-actions">
						<button
							type="button"
							className="mb-icon-btn"
							data-testid="btn-sidebar-mode"
							title="切换为活动栏模式"
							aria-label="切换为活动栏模式"
							onClick={onToggleMode}
						>
							<AppIcon icon={LayoutLeftIcon} size={14.5} />
						</button>
						<button type="button" className="mb-icon-btn" title="新对话" aria-label="新对话" onClick={onNewChat}>
							<AppIcon icon={Add01Icon} size={14.5} />
						</button>
					</div>
				</div>

				<nav className="mb-sidebar-nav" aria-label="主导航">
					{NAV_ITEMS.map((item) => {
						const active = route === item.id;
						return (
							<button
								key={item.id}
								type="button"
								data-testid={`nav-${item.id}`}
								className={`mb-nav-item${active ? " is-active" : ""}`}
								aria-current={active ? "page" : undefined}
								onClick={() => onNavigate(item.id)}
							>
								<AppIcon icon={item.icon} size={15} />
								<span className="mb-nav-item-label">{item.label}</span>
								{item.id === "chat" && totalPendingCount > 0 && (
									<span
										className="mb-dot is-attention"
										title={`${totalPendingCount} 项待确认`}
										aria-hidden="true"
									/>
								)}
							</button>
						);
					})}
				</nav>

				<SessionGroups
					conversations={conversations}
					activeSessionId={activeSessionId}
					onSelectConversation={onSelectConversation}
				/>
			</div>
		</div>
	);
}
