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
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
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
		return (
			<div className="flex-1 px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
				暂无历史对话
			</div>
		);
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 py-2">
			{groups.map((g) => (
				<div key={g.key}>
					<div className="px-2 pt-0.5 pb-1 text-[11px] font-medium tracking-[0.01em] text-muted-foreground">
						{g.label}
					</div>
					<div className="flex flex-col gap-0.5">
						{g.items.map((c) => {
							const active = c.sessionId === activeSessionId;
							return (
								<button
									key={c.sessionId}
									type="button"
									className={cn(
										"flex w-full items-center gap-[7px] rounded-[var(--radius-sm)] px-2 py-[7px] text-left text-foreground transition-colors hover:bg-accent",
										active && "bg-card font-medium text-[var(--text-strong)] shadow-[var(--shadow-sheet)]",
									)}
									title={c.title}
									onClick={() => onSelectConversation(c.sessionId)}
								>
									{c.pendingCount > 0 ? (
										<span
											className="inline-block size-[7px] shrink-0 rounded-full bg-[var(--attention-dot)]"
											title={`${c.pendingCount} 项待确认`}
											aria-hidden="true"
										/>
									) : c.streaming ? (
										<span
											className="inline-block size-1.5 shrink-0 animate-pulse rounded-full bg-control"
											title="正在回复…"
											data-testid="sidebar-streaming-dot"
											aria-hidden="true"
										/>
									) : c.status === "running" ? (
										<span
											className="inline-block size-1.5 shrink-0 rounded-full bg-control"
											aria-hidden="true"
										/>
									) : c.status === "interrupted" ? (
										<span
											className="inline-block size-1.5 shrink-0 rounded-full bg-destructive"
											aria-hidden="true"
										/>
									) : null}
									<span className="min-w-0 flex-1 truncate text-[calc(var(--ui-px)-0.5px)]">{c.title}</span>
									<span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
										{formatRelativeTime(c.updatedAt)}
									</span>
								</button>
							);
						})}
					</div>
				</div>
			))}
		</div>
	);
}

const activityBtnClass = (active = false) =>
	cn(
		"relative inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-[var(--text-strong)]",
		active && "bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.06)]",
	);

const navItemClass = (active = false) =>
	cn(
		"flex h-[30px] w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--ui-px)] font-medium transition-colors",
		active
			? "bg-[var(--bg-active)] text-[var(--text-strong)]"
			: "text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]",
	);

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
			<div className="flex h-full overflow-hidden bg-transparent" data-testid="sidebar" data-sidebar-mode="activity">
				<nav
					className="flex w-[var(--activity-bar-w)] min-w-[var(--activity-bar-w)] shrink-0 flex-col items-center justify-between border-r-[length:var(--border-width)] border-border bg-transparent py-1.5"
					aria-label="活动栏"
				>
					<div className="flex flex-col items-center gap-1">
						{NAV_ITEMS.map((item) => {
							const active = !settingsOpen && route === item.id;
							return (
								<button
									key={item.id}
									type="button"
									data-testid={`nav-${item.id}`}
									className={activityBtnClass(active)}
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
							className={activityBtnClass(settingsOpen)}
							title="设置"
							aria-label="设置"
							aria-haspopup="dialog"
							onClick={onOpenSettings}
						>
							<AppIcon icon={Settings01Icon} size={16} />
						</button>
					</div>
					<div className="flex flex-col items-center gap-1">
						<button
							type="button"
							className={activityBtnClass(explorerOpen)}
							title={explorerOpen ? "收起会话列表" : "展开会话列表"}
							aria-label={explorerOpen ? "收起会话列表" : "展开会话列表"}
							onClick={onToggleExplorer}
						>
							<AppIcon icon={PanelLeftIcon} size={15} />
						</button>
						<button
							type="button"
							className={activityBtnClass()}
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
					<div
						className="flex h-full w-[var(--sidebar-explorer-w)] min-w-0 flex-col"
						data-testid="sidebar-explorer"
					>
						<div className="flex shrink-0 items-center justify-between gap-1.5 py-1.5 pr-2 pl-2.5">
							<span className="text-[calc(var(--ui-px)-0.5px)] font-semibold tracking-[-0.01em] text-[var(--text-strong)]">
								会话
							</span>
							<div className="flex items-center gap-0.5">
								<Button
									variant="ghost"
									size="icon-sm"
									className="size-[26px] rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
									title="新对话"
									aria-label="新对话"
									onClick={onNewChat}
								>
									<AppIcon icon={Add01Icon} size={14} />
								</Button>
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
		<div className="flex h-full overflow-hidden bg-transparent" data-testid="sidebar" data-sidebar-mode="classic">
			<div className="flex h-full w-[var(--sidebar-classic-w)] min-w-0 flex-col">
				<nav
					className="flex shrink-0 flex-col gap-0.5 border-b-[length:var(--border-width)] border-border p-2"
					aria-label="主导航"
				>
					{NAV_ITEMS.map((item) => {
						const active = !settingsOpen && route === item.id;
						return (
							<button
								key={item.id}
								type="button"
								data-testid={`nav-${item.id}`}
								className={navItemClass(active)}
								aria-current={active ? "page" : undefined}
								onClick={() => onNavigate(item.id)}
							>
								<AppIcon icon={item.icon} size={15} strokeWidth={1.55} />
								<span className="min-w-0 flex-1 truncate">{item.label}</span>
							</button>
						);
					})}
				</nav>

				<SessionGroups
					conversations={conversations}
					activeSessionId={activeSessionId}
					onSelectConversation={onSelectConversation}
				/>

				<div className="flex shrink-0 items-center gap-1 border-t-[length:var(--border-width)] border-border p-2">
					<button
						type="button"
						data-testid="nav-settings"
						className={cn(navItemClass(settingsOpen), "min-w-0 flex-1")}
						aria-haspopup="dialog"
						onClick={onOpenSettings}
					>
						<AppIcon icon={Settings01Icon} size={15} strokeWidth={1.55} />
						<span className="min-w-0 flex-1 truncate">设置</span>
					</button>
					<Button
						variant="ghost"
						size="icon-sm"
						className="size-[26px] rounded-[var(--radius-sm)] text-muted-foreground hover:bg-accent hover:text-[var(--text-strong)]"
						data-testid="btn-sidebar-mode"
						title="切换为活动栏模式"
						aria-label="切换为活动栏模式"
						onClick={onToggleMode}
					>
						<AppIcon icon={LayoutLeftIcon} size={14.5} strokeWidth={1.55} />
					</Button>
				</div>
			</div>
		</div>
	);
}
