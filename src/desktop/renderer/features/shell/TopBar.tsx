import {
	Add01Icon,
	Cancel01Icon,
	MaximizeScreenIcon,
	MinusSignIcon,
	PanelRightIcon,
	Search01Icon,
	SidebarLeftIcon,
	SquareIcon,
} from "@hugeicons/core-free-icons";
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
	onJumpPending: () => void;
	onOpenSettings: () => void;
}

const ROUTE_TITLES: Record<AppRoute, string> = {
	chat: "对话",
	schedules: "日程",
	library: "成果库",
	settings: "设置",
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

	return (
		<header className="mb-topbar" data-testid="topbar">
			<div className="mb-topbar-left">
				<button
					type="button"
					className={`mb-icon-btn${sidebarOpen ? " is-active" : ""}`}
					data-testid="btn-toggle-sidebar"
					title={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
					aria-label={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
					onClick={onToggleSidebar}
				>
					<AppIcon icon={SidebarLeftIcon} size={15} />
				</button>
				<span className="mb-topbar-title" title={title}>
					{title}
				</span>
			</div>

			<div className="mb-topbar-center">
				<button
					type="button"
					className={`mb-status-capsule${totalPendingCount > 0 ? " is-pending" : ""}`}
					data-testid="status-capsule"
					title={totalPendingCount > 0 ? "跳转到待确认项" : statusLabel}
					onClick={handleStatusClick}
				>
					<span
						className={`mb-dot ${
							totalPendingCount > 0
								? "is-attention"
								: hasRunning
									? "is-live"
									: snapshot.configured
										? "is-accent"
										: ""
						}`}
						aria-hidden="true"
					/>
					<span>{statusLabel}</span>
				</button>
			</div>

			<div className="mb-topbar-right">
				<button
					type="button"
					className="mb-icon-btn"
					data-testid="btn-new-chat"
					title="新对话 (Ctrl+N)"
					aria-label="新对话"
					onClick={onNewChat}
				>
					<AppIcon icon={Add01Icon} size={15} />
				</button>
				<button
					type="button"
					className="mb-cmd-trigger"
					data-testid="btn-open-palette"
					title="命令与搜索 (Ctrl+K)"
					aria-label="命令与搜索"
					onClick={() => onOpenPalette("sessions")}
				>
					<AppIcon icon={Search01Icon} size={13.5} />
					<span className="mb-cmd-trigger-label">搜索或跳转</span>
					<span className="mb-kbd">⌘K</span>
				</button>
				{sideTabCount > 0 && (
					<button
						type="button"
						className={`mb-icon-btn${sidePanelOpen ? " is-active" : ""}`}
						data-testid="btn-toggle-sidepanel"
						title={sidePanelOpen ? "收起右侧面板" : "展开右侧面板"}
						aria-label={sidePanelOpen ? "收起右侧面板" : "展开右侧面板"}
						onClick={onToggleSidePanel}
					>
						<AppIcon icon={PanelRightIcon} size={15} />
					</button>
				)}
				<div className="mb-win-controls" data-no-drag="true">
					<button
						type="button"
						className="mb-win-btn"
						aria-label="最小化"
						onClick={() => void window.miniBuddy.windowControl("minimize")}
					>
						<AppIcon icon={MinusSignIcon} size={13} />
					</button>
					<button
						type="button"
						className="mb-win-btn"
						aria-label={maximized ? "还原窗口" : "最大化"}
						onClick={() => void window.miniBuddy.windowControl("maximize")}
					>
						<AppIcon icon={maximized ? SquareIcon : MaximizeScreenIcon} size={12.5} />
					</button>
					<button
						type="button"
						className="mb-win-btn is-close"
						aria-label="关闭窗口"
						onClick={() => void window.miniBuddy.windowControl("close")}
					>
						<AppIcon icon={Cancel01Icon} size={13.5} />
					</button>
				</div>
			</div>
		</header>
	);
}
