import { CalendarClock, LayoutGrid, MessageCircle, Settings } from "lucide-react";
import { useState } from "react";
import { BrandMark } from "../../ui/BrandMark.tsx";

export type AppRoute = "chat" | "schedules" | "library" | "settings";

interface NavRailProps {
	route: AppRoute;
	totalPendingCount: number;
	hasRunningTask: boolean;
	onNavigate: (route: AppRoute) => void;
}

export function NavRail({ route, totalPendingCount, hasRunningTask, onNavigate }: NavRailProps) {
	const [pulsing, setPulsing] = useState(false);

	const handleBrandClick = () => {
		onNavigate("chat");
		setPulsing(false);
		window.requestAnimationFrame(() => setPulsing(true));
		window.setTimeout(() => setPulsing(false), 480);
	};

	return (
		<aside className="mb-rail" aria-label="主导航">
			<div className="mb-rail-top">
				<button
					type="button"
					className={`mb-brand-btn${pulsing ? " is-pulsing" : ""}`}
					onClick={handleBrandClick}
					title="Mini Buddy · 回到对话"
					aria-label="Mini Buddy 回到对话"
				>
					<BrandMark size={28} />
				</button>

				<nav className="mb-rail-nav" aria-label="页面切换">
					<button
						type="button"
						data-testid="nav-chat"
						className={`mb-rail-btn${route === "chat" ? " is-active" : ""}`}
						aria-label="对话"
						aria-current={route === "chat" ? "page" : undefined}
						title="对话（Ctrl+1）"
						onClick={() => onNavigate("chat")}
					>
						<MessageCircle size={19} strokeWidth={1.75} />
						{totalPendingCount > 0 ? (
							<span className="mb-rail-dot is-warn" aria-hidden="true" />
						) : hasRunningTask ? (
							<span className="mb-rail-dot is-live" aria-hidden="true" />
						) : null}
					</button>

					<button
						type="button"
						data-testid="nav-schedules"
						className={`mb-rail-btn${route === "schedules" ? " is-active" : ""}`}
						aria-label="日程"
						aria-current={route === "schedules" ? "page" : undefined}
						title="日程（Ctrl+2）"
						onClick={() => onNavigate("schedules")}
					>
						<CalendarClock size={18} strokeWidth={1.75} />
					</button>

					<button
						type="button"
						data-testid="nav-library"
						className={`mb-rail-btn${route === "library" ? " is-active" : ""}`}
						aria-label="成果库"
						aria-current={route === "library" ? "page" : undefined}
						title="成果库（Ctrl+3）"
						onClick={() => onNavigate("library")}
					>
						<LayoutGrid size={18} strokeWidth={1.75} />
					</button>
				</nav>
			</div>

			<div className="mb-rail-bottom">
				<button
					type="button"
					data-testid="nav-settings"
					className={`mb-rail-btn${route === "settings" ? " is-active" : ""}`}
					aria-label="设置"
					aria-current={route === "settings" ? "page" : undefined}
					title="设置（Ctrl+,）"
					onClick={() => onNavigate("settings")}
				>
					<Settings size={18} strokeWidth={1.75} />
				</button>
			</div>
		</aside>
	);
}
