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
	settingsOpen: boolean;
	conversations: ConversationSummaryView[];
	activeSessionId: string;
	onNavigate: (route: AppRoute) => void;
	onOpenSettings: () => void;
	onSelectConversation: (sessionId: string) => void;
	onNewChat: () => void;
	onToggleMode: () => void;
	onToggleExplorer: () => void;
}

const NAV_ITEMS: Array<{ id: AppRoute; label: string; icon: typeof Message01Icon }> = [
	{ id: "chat", label: "对话", icon: Message01Icon },
	{ id: "schedules", label: "日程", icon: Calendar03Icon },
	{ id: "library", label: "成果库", icon: Folder01Icon },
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
		return <div className="k-empty-inline">暂无历史对话</div>;
	}

	return (
		<div className="k-sidebar-sessions">
			{groups.map((g) => (
				<div key={g.key}>
					<div className="k-session-group-label">{g.label}</div>
					<div className="k-session-list">
						{g.items.map((c) => {
							const active = c.sessionId === activeSessionId;
							return (
								<button
									key={c.sessionId}
									type="button"
									className={`k-session-row${active ? " is-active" : ""}`}
									title={c.title}
									onClick={() => onSelectConversation(c.sessionId)}
								>
									{c.pendingCount > 0 ? (
										<span
											className="k-dot is-attention"
											title={`${c.pendingCount} 项待确认`}
											aria-hidden="true"
										/>
									) : c.status === "running" ? (
										<span className="k-dot is-live" aria-hidden="true" />
									) : c.status === "interrupted" ? (
										<span className="k-dot is-danger" aria-hidden="true" />
									) : null}
									<span className="k-session-title">{c.title}</span>
									<span className="k-session-time">{formatRelativeTime(c.updatedAt)}</span>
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
	settingsOpen,
	conversations,
	activeSessionId,
	onNavigate,
	onOpenSettings,
	onSelectConversation,
	onNewChat,
	onToggleMode,
	onToggleExplorer,
}: SidebarProps) {
	if (mode === "activity") {
		return (
			<div className="k-sidebar-sheet" data-testid="sidebar" data-sidebar-mode="activity">
				<nav className="k-activity-bar" aria-label="活动栏">
					<div className="k-activity-group">
						{NAV_ITEMS.map((item) => {
							const active = !settingsOpen && route === item.id;
							return (
								<button
									key={item.id}
									type="button"
									data-testid={`nav-${item.id}`}
									className={`k-activity-btn${active ? " is-active" : ""}`}
									title={item.label}
									aria-label={item.label}
									aria-current={active ? "page" : undefined}
									onClick={() => onNavigate(item.id)}
								>
									<AppIcon icon={item.icon} size={16} />
								</button>
							);
						})}
						<button
							type="button"
							data-testid="nav-settings"
							className={`k-activity-btn${settingsOpen ? " is-active" : ""}`}
							title="设置"
							aria-label="设置"
							aria-haspopup="dialog"
							onClick={onOpenSettings}
						>
							<AppIcon icon={Settings01Icon} size={16} />
						</button>
					</div>
					<div className="k-activity-group">
						<button
							type="button"
							className={`k-activity-btn${explorerOpen ? " is-active" : ""}`}
							title={explorerOpen ? "收起会话列表" : "展开会话列表"}
							aria-label={explorerOpen ? "收起会话列表" : "展开会话列表"}
							onClick={onToggleExplorer}
						>
							<AppIcon icon={PanelLeftIcon} size={15} />
						</button>
						<button
							type="button"
							className="k-activity-btn"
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
					<div className="k-explorer-pane" data-testid="sidebar-explorer">
						<div className="k-sidebar-head">
							<span className="k-sidebar-brand">会话</span>
							<div className="k-sidebar-head-actions">
								<button
									type="button"
									className="k-icon-btn"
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
		<div className="k-sidebar-sheet" data-testid="sidebar" data-sidebar-mode="classic">
			<div className="k-sidebar-classic">
				<nav className="k-sidebar-nav" aria-label="主导航">
					{NAV_ITEMS.map((item) => {
						const active = !settingsOpen && route === item.id;
						return (
							<button
								key={item.id}
								type="button"
								data-testid={`nav-${item.id}`}
								className={`k-nav-item${active ? " is-active" : ""}`}
								aria-current={active ? "page" : undefined}
								onClick={() => onNavigate(item.id)}
							>
								<AppIcon icon={item.icon} size={15} />
								<span className="k-nav-item-label">{item.label}</span>
							</button>
						);
					})}
				</nav>

				<SessionGroups
					conversations={conversations}
					activeSessionId={activeSessionId}
					onSelectConversation={onSelectConversation}
				/>

				<div className="k-sidebar-foot">
					<button
						type="button"
						data-testid="nav-settings"
						className={`k-nav-item${settingsOpen ? " is-active" : ""}`}
						aria-haspopup="dialog"
						onClick={onOpenSettings}
					>
						<AppIcon icon={Settings01Icon} size={15} />
						<span className="k-nav-item-label">设置</span>
					</button>
					<button
						type="button"
						className="k-icon-btn"
						data-testid="btn-sidebar-mode"
						title="切换为活动栏模式"
						aria-label="切换为活动栏模式"
						onClick={onToggleMode}
					>
						<AppIcon icon={LayoutLeftIcon} size={14.5} />
					</button>
				</div>
			</div>
		</div>
	);
}
