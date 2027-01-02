import {
	Add01Icon,
	Cancel01Icon,
	FolderSearchIcon,
	Globe02Icon,
	MaximizeScreenIcon,
	MinusSignIcon,
	PanelRightIcon,
	Search01Icon,
	SidebarLeftIcon,
	SquareIcon,
} from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
import type { DesktopSnapshot } from "../../../shared/contracts.ts";
import type { AppRoute } from "../../app/useWorkbenchState.ts";
import { AppIcon } from "../../ui/Icon.tsx";

interface TopBarProps {
	route: AppRoute;
	snapshot: DesktopSnapshot;
	maximized: boolean;
	sidebarOpen: boolean;
	sidePanelOpen: boolean;
	sideTabCount: number;
	onToggleSidebar: () => void;
	onToggleSidePanel: () => void;
	onNewChat: () => void;
	onOpenPalette: (mode: "sessions" | "messages") => void;
	onOpenActivity: () => void;
	onOpenBrowser: () => void;
	browserActive: boolean;
	onJumpPending: () => void;
	onOpenSettings: () => void;
}

const ROUTE_TITLES: Record<AppRoute, string> = {
	chat: "对话",
	schedules: "日程",
	library: "成果库",
};

export function TopBar({
	route,
	snapshot,
	maximized,
	sidebarOpen,
	sidePanelOpen,
	sideTabCount,
	onToggleSidebar,
	onToggleSidePanel,
	onNewChat,
	onOpenPalette,
	onOpenActivity,
	onOpenBrowser,
	browserActive,
	onJumpPending,
	onOpenSettings,
}: TopBarProps) {
	const activeConv = snapshot.conversations.find((c) => c.sessionId === snapshot.activeSessionId);
	const title = route === "chat" ? activeConv?.title || "新对话" : ROUTE_TITLES[route];

	const totalPendingCount =
		snapshot.conversations.reduce((acc, c) => acc + c.pendingCount, 0) || snapshot.pendingDecisionCount;
	const hasRunning =
		snapshot.secretary.status === "running" ||
		snapshot.workers.some((w) => w.status === "running" || w.status === "queued");

	const statusLabel = !snapshot.configured
		? "待配置"
		: totalPendingCount > 0
			? `${totalPendingCount} 项待确认`
			: hasRunning
				? "处理中"
				: "在线";

	const handleStatusClick = () => {
		if (!snapshot.configured) {
			onOpenSettings();
		} else if (totalPendingCount > 0) {
			onJumpPending();
		}
	};

	const dotTone =
		totalPendingCount > 0
			? "bg-warning"
			: hasRunning
				? "bg-control"
				: snapshot.configured
					? "bg-success"
					: "bg-muted-foreground";

	const topBarIconClass = (active = false) =>
		cn(
			"app-no-drag relative size-[27px] rounded-[var(--radius-sm)] text-muted-foreground hover:bg-accent hover:text-[var(--text-strong)]",
			active && "bg-[var(--bg-active)] text-[var(--text-strong)]",
		);

	return (
		<header
			className="app-drag flex h-[var(--topbar-h)] min-h-[var(--topbar-h)] shrink-0 select-none items-center justify-between gap-2 bg-background pr-3 pl-3.5"
			data-testid="topbar"
		>
			<div className="flex min-w-0 flex-1 items-center gap-2">
				<Button
					variant="ghost"
					size="icon-sm"
					className={topBarIconClass(sidebarOpen)}
					data-testid="btn-toggle-sidebar"
					title={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
					aria-label={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
					onClick={onToggleSidebar}
				>
					<AppIcon icon={SidebarLeftIcon} size={15} strokeWidth={1.5} />
				</Button>
				<span
					className="max-w-[150px] truncate text-[var(--ui-px)] font-semibold tracking-[-0.01em] text-[var(--text-strong)] min-[761px]:max-w-[280px]"
					title={title}
				>
					{title}
				</span>
			</div>

			<div className="flex shrink-0 items-center justify-center gap-1.5">
				<button
					type="button"
					className={cn(
						"app-no-drag inline-flex h-[25px] items-center gap-1.5 whitespace-nowrap rounded-full border-[length:var(--border-width)] bg-card px-2.5 text-[calc(var(--ui-px)-1px)] font-medium tabular-nums shadow-[var(--shadow-sheet)] transition-colors hover:bg-accent hover:text-[var(--text-strong)]",
						totalPendingCount > 0
							? "border-border-strong text-[var(--text-strong)]"
							: "border-border text-[var(--text-secondary)]",
					)}
					data-testid="status-capsule"
					title={totalPendingCount > 0 ? "跳转到待确认项" : statusLabel}
					onClick={handleStatusClick}
				>
					<span className={cn("inline-block size-1.5 shrink-0 rounded-full", dotTone)} aria-hidden="true" />
					<span>{statusLabel}</span>
				</button>
			</div>

			<div className="flex shrink-0 items-center justify-end gap-1.5">
				<Button
					variant="ghost"
					size="icon-sm"
					className={topBarIconClass()}
					data-testid="btn-new-chat"
					title="新对话 (Ctrl+N)"
					aria-label="新对话"
					onClick={onNewChat}
				>
					<AppIcon icon={Add01Icon} size={15} strokeWidth={1.5} />
				</Button>
				<Button
					variant="ghost"
					size="icon-sm"
					className={topBarIconClass()}
					data-testid="btn-open-palette"
					title="搜索或跳转 (Ctrl+K)"
					aria-label="命令与搜索"
					onClick={() => onOpenPalette("sessions")}
				>
					<AppIcon icon={Search01Icon} size={14.5} strokeWidth={1.5} />
				</Button>
				<Button
					variant="ghost"
					size="icon-sm"
					className={topBarIconClass(browserActive)}
					data-testid="btn-open-browser"
					title="内置浏览器"
					aria-label="内置浏览器"
					onClick={onOpenBrowser}
				>
					<AppIcon icon={Globe02Icon} size={14.5} strokeWidth={1.5} />
				</Button>
				<Button
					variant="ghost"
					size="icon-sm"
					className={topBarIconClass()}
					data-testid="btn-workspace-activity"
					title={
						snapshot.recentFileChanges?.length
							? `目录动态（${snapshot.recentFileChanges.length} 条变更）`
							: "目录动态"
					}
					aria-label="目录动态"
					onClick={onOpenActivity}
				>
					<AppIcon icon={FolderSearchIcon} size={14.5} strokeWidth={1.5} />
					{(snapshot.recentFileChanges?.length ?? 0) > 0 && (
						<span className="absolute top-1 right-1 size-1.5 rounded-full bg-control" aria-hidden="true" />
					)}
				</Button>
				{sideTabCount > 0 && (
					<Button
						variant="ghost"
						size="icon-sm"
						className={topBarIconClass(sidePanelOpen)}
						data-testid="btn-toggle-sidepanel"
						title={sidePanelOpen ? "收起右侧面板" : "展开右侧面板"}
						aria-label={sidePanelOpen ? "收起右侧面板" : "展开右侧面板"}
						onClick={onToggleSidePanel}
					>
						<AppIcon icon={PanelRightIcon} size={15} strokeWidth={1.5} />
					</Button>
				)}
				<div
					className="app-no-drag ml-1.5 inline-flex items-center gap-0.5 border-l-[length:var(--border-width)] border-border pl-2"
					data-no-drag="true"
				>
					<button
						type="button"
						className="inline-flex h-6 w-7 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-accent hover:text-[var(--text-strong)]"
						aria-label="最小化"
						onClick={() => void window.miniBuddy.windowControl("minimize")}
					>
						<AppIcon icon={MinusSignIcon} size={13} strokeWidth={1.5} />
					</button>
					<button
						type="button"
						className="inline-flex h-6 w-7 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-accent hover:text-[var(--text-strong)]"
						aria-label={maximized ? "还原窗口" : "最大化"}
						onClick={() => void window.miniBuddy.windowControl("maximize")}
					>
						<AppIcon icon={maximized ? SquareIcon : MaximizeScreenIcon} size={12.5} strokeWidth={1.5} />
					</button>
					<button
						type="button"
						className="inline-flex h-6 w-7 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-destructive hover:text-white"
						aria-label="关闭窗口"
						onClick={() => void window.miniBuddy.windowControl("close")}
					>
						<AppIcon icon={Cancel01Icon} size={13.5} strokeWidth={1.5} />
					</button>
				</div>
			</div>
		</header>
	);
}
